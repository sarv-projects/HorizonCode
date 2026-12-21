/**
 * bedrock.ts — native Amazon Bedrock Converse adapter (ruling **1291**).
 *
 * Wire: `POST {endpoint}/model/{modelId}/converse-stream`, SigV4-signed
 * (service `bedrock`), AWS binary event-stream responses. Env credentials
 * only (`AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` [+ session token]);
 * this adapter writes nothing anywhere. Event shapes follow HorizonCode's
 * `bedrock_converse.rs` (messageStart / contentBlock* / messageStop /
 * metadata); the signing + framing here are hand-rolled on node:crypto
 * (zero runtime dependencies, house rule).
 */

import { createHash, createHmac } from "node:crypto";
import type { ChatMsg, Provider, ProviderEvent, ProviderRequest, ToolSpec } from "../../contracts";
import { textFromChatContent } from "../chat-content";
import { maskSecrets } from "../compaction";
import { classifyProviderFailure } from "./failure-codes";
import { fetchWithRetry, type RetryPolicy } from "./retry";
import {
  isProviderTimeoutError,
  providerTimeoutEvent,
  readWithIdleTimeout,
  resolveProviderTimeouts,
  withProviderDeadline,
  type ProviderTimeoutOptions,
} from "./timeout";
import { toolResultContent } from "./tool-result-content";

export const BEDROCK_STREAM_EXCEPTION_STATUS: Readonly<Record<string, number>> = {
  throttlingException: 429,
  serviceUnavailableException: 503,
  internalServerException: 500,
  modelStreamErrorException: 500,
  modelTimeoutException: 408,
  validationException: 400,
  accessDeniedException: 403,
  resourceNotFoundException: 404,
};

export interface BedrockCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface BedrockProviderOptions {
  name?: string;
  credentials: BedrockCredentials;
  region?: string;
  /** Endpoint root override; default `https://bedrock-runtime.{region}.amazonaws.com` (or Mantle when enabled). */
  endpoint?: string;
  /** Enable Amazon Bedrock Mantle endpoint routing (`HZ_BEDROCK_MANTLE=1` or `bedrock-mantle` endpoint prefix). */
  mantle?: boolean;
  maxTokens?: number;
  /** Clock seam for SigV4 tests. */
  now?: () => Date;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  retry?: Omit<RetryPolicy, "onRetry" | "timeouts" | "fetch">;
  timeouts?: ProviderTimeoutOptions;
}

/** True when Amazon Bedrock Mantle routing is enabled via option, env (`HZ_BEDROCK_MANTLE=1`), or endpoint prefix. */
export function isBedrockMantleEnabled(opts: {
  mantle?: boolean;
  endpoint?: string;
  env?: Record<string, string | undefined>;
} = {}): boolean {
  if (opts.mantle === true) return true;
  if (opts.endpoint && /(?:^https?:\/\/)?bedrock-mantle[./]/i.test(opts.endpoint.trim())) return true;
  const envVal = (opts.env ?? process.env).HZ_BEDROCK_MANTLE?.trim().toLowerCase();
  return envVal === "1" || envVal === "true" || envVal === "yes";
}

/** Resolve the Bedrock endpoint root for a region (standard runtime or Mantle). */
export function bedrockEndpointForRegion(
  region: string,
  opts: { mantle?: boolean; env?: Record<string, string | undefined> } = {},
): string {
  const cleanRegion = region.trim() || "us-east-1";
  if (isBedrockMantleEnabled(opts)) {
    return `https://bedrock-mantle.${cleanRegion}.api.aws`;
  }
  return `https://bedrock-runtime.${cleanRegion}.amazonaws.com`;
}

export function bedrockConverseUrl(endpoint: string, modelId: string): string {
  const clean = endpoint.replace(/\/+$/, "");
  if (clean.startsWith("bedrock-mantle")) {
    return `https://${clean}/model/${encodeURIComponent(modelId)}/converse-stream`;
  }
  return `${clean}/model/${encodeURIComponent(modelId)}/converse-stream`;
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmac(key: Uint8Array | string, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

function amzDate(d: Date): { dateStamp: string; amzDate: string } {
  const pad = (n: number): string => String(n).padStart(2, "0");
  const dateStamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
  return {
    dateStamp,
    amzDate: `${dateStamp}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`,
  };
}

/**
 * SigV4-sign one Bedrock request. Returns the auth headers (authorization,
 * x-amz-date, x-amz-content-sha256, optional x-amz-security-token); the
 * caller adds content-type. Deterministic for a fixed `now`.
 */
export function signBedrockRequest(args: {
  url: string;
  body: string;
  credentials: BedrockCredentials;
  region: string;
  now: Date;
}): Record<string, string> {
  const url = new URL(args.url);
  const { dateStamp, amzDate: amz } = amzDate(args.now);
  const payloadHash = sha256Hex(args.body);
  const headers: Array<[string, string]> = [
    ["content-type", "application/json"],
    ["host", url.host],
    ["x-amz-content-sha256", payloadHash],
    ["x-amz-date", amz],
  ];
  if (args.credentials.sessionToken) {
    headers.push(["x-amz-security-token", args.credentials.sessionToken]);
  }
  headers.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const canonicalHeaders = headers.map(([k, v]) => `${k}:${v.trim()}\n`).join("");
  const signedHeaders = headers.map(([k]) => k).join(";");
  const rfc3986 = (s: string): string =>
    encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const canonicalQuery = [...url.searchParams.entries()]
    .map(([k, v]): [string, string] => [rfc3986(k), rfc3986(v)])
    .sort(([ak, av], [bk, bv]) => (ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const canonicalRequest = ["POST", url.pathname, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${dateStamp}/${args.region}/bedrock/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amz, scope, sha256Hex(canonicalRequest)].join("\n");
  const kDate = hmac(`AWS4${args.credentials.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, args.region);
  const kService = hmac(kRegion, "bedrock");
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");
  const out: Record<string, string> = {
    authorization:
      `AWS4-HMAC-SHA256 Credential=${args.credentials.accessKeyId}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
    "x-amz-date": amz,
    "x-amz-content-sha256": payloadHash,
  };
  if (args.credentials.sessionToken) out["x-amz-security-token"] = args.credentials.sessionToken;
  return out;
}

/* --------------------------- event-stream decode --------------------------- */

export interface BedrockDecodedFrame {
  eventType: string;
  exceptionType?: string;
  payload: Record<string, unknown>;
}

function readHeaderValue(buf: Uint8Array, type: number, pos: number): { text?: string; next: number } {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  switch (type) {
    case 0:
    case 1: // bool: no payload bytes
      return { next: pos };
    case 2: // byte
      return { next: pos + 1 };
    case 3: // short
      return { next: pos + 2 };
    case 4: // int
      return { next: pos + 4 };
    case 5: // long
    case 8: // timestamp (8 bytes, int64 ms since epoch)
      return { next: pos + 8 };
    case 6: { // byte_array (2-byte length + bytes)
      const len = view.getUint16(pos);
      return { next: pos + 2 + len };
    }
    case 7: { // string (2-byte length + UTF-8 bytes)
      const len = view.getUint16(pos);
      const text = new TextDecoder().decode(buf.subarray(pos + 2, pos + 2 + len));
      return { text, next: pos + 2 + len };
    }
    case 9: // uuid (16 bytes)
      return { next: pos + 16 };
    default:
      throw new Error(`unknown event-stream header type ${type}`);
  }
}

/**
 * Decode ONE complete AWS event-stream frame. CRCs are not verified (the
 * framing lengths are); returns undefined for incomplete/garbage input.
 */
export function decodeBedrockEventStreamFrame(frame: Uint8Array): BedrockDecodedFrame | undefined {
  if (frame.length < 16) return undefined;
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const totalLen = view.getUint32(0);
  const headersLen = view.getUint32(4);
  if (totalLen !== frame.length || 12 + headersLen + 4 > totalLen) return undefined;
  let pos = 12;
  const headers = new Map<string, string>();
  const headersEnd = 12 + headersLen;
  try {
    while (pos < headersEnd) {
      const nameLen = frame[pos] as number;
      pos += 1;
      const name = new TextDecoder().decode(frame.subarray(pos, pos + nameLen));
      pos += nameLen;
      const type = frame[pos] as number;
      pos += 1;
      const value = readHeaderValue(frame, type, pos);
      pos = value.next;
      if (value.text !== undefined) headers.set(name, value.text);
    }
  } catch {
    return undefined;
  }
  const payloadBytes = frame.subarray(headersEnd, totalLen - 4);
  let payload: Record<string, unknown> = {};
  if (payloadBytes.length > 0) {
    try {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(payloadBytes));
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
  }
  return {
    eventType: headers.get(":event-type") ?? "",
    exceptionType: headers.get(":exception-type"),
    payload,
  };
}

/* ------------------------------ lowering ------------------------------ */

type BedrockBlock = Record<string, unknown>;

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* fall through to {} */
  }
  return {};
}

/** ChatMsg[] -> Converse messages (system excluded; consecutive same-role merged). */
export function toBedrockMessages(messages: readonly ChatMsg[]): Array<{ role: string; content: BedrockBlock[] }> {
  const out: Array<{ role: string; content: BedrockBlock[] }> = [];
  const push = (role: string, blocks: BedrockBlock[]): void => {
    if (blocks.length === 0) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const msg of messages) {
    if (!msg) continue;
    if (msg.role === "system") continue; // top-level system field
    if (msg.role === "user") {
      const text = typeof msg.content === "string" ? msg.content : textFromChatContent(msg.content);
      push("user", [{ text }]);
      continue;
    }
    if (msg.role === "assistant") {
      const blocks: BedrockBlock[] = [];
      if (typeof msg.content === "string" && msg.content.trim() !== "") blocks.push({ text: msg.content });
      else if (Array.isArray(msg.content)) {
        const t = textFromChatContent(msg.content);
        if (t.trim() !== "") blocks.push({ text: t });
      }
      for (const call of msg.toolCalls ?? []) {
        blocks.push({
          toolUse: { toolUseId: call.id, name: call.name, input: parseJsonObject(call.arguments || "{}") },
        });
      }
      push("assistant", blocks);
      continue;
    }
    if (!msg.toolCallId) continue;
    push("user", [
      { toolResult: { toolUseId: msg.toolCallId, content: [{ text: toolResultContent(msg.content) }] } },
    ]);
  }
  return out;
}

function toBedrockToolConfig(
  tools: readonly ToolSpec[],
  toolChoice: ProviderRequest["toolChoice"],
): Record<string, unknown> | undefined {
  if (tools.length === 0) return undefined;
  const cfg: Record<string, unknown> = {
    tools: tools.map((t) => ({
      toolSpec: { name: t.name, description: t.description, inputSchema: { json: t.parameters ?? { type: "object" } } },
    })),
  };
  if (toolChoice === "required") cfg["toolChoice"] = { any: {} };
  else if (toolChoice === "none") cfg["toolChoice"] = { none: {} };
  else if (toolChoice === "auto") cfg["toolChoice"] = { auto: {} };
  return cfg;
}

function mapStopReason(reason: unknown): "end" | "tool_use" | "max_tokens" {
  if (reason === "tool_use") return "tool_use";
  if (reason === "max_tokens") return "max_tokens";
  return "end";
}

interface OpenToolBlock {
  id: string;
  name: string;
  input: string;
}

/** The Bedrock Converse provider (env credentials; SigV4; event-stream). */
export function createBedrockProvider(opts: BedrockProviderOptions): Provider {
  const name = opts.name !== undefined && opts.name !== "" ? opts.name : "bedrock";
  const region = opts.region ?? "us-east-1";
  const rawEndpoint = opts.endpoint ?? bedrockEndpointForRegion(region, { mantle: opts.mantle });
  const endpoint = rawEndpoint.startsWith("bedrock-mantle")
    ? `https://${rawEndpoint.replace(/\/+$/, "")}`
    : rawEndpoint.replace(/\/+$/, "");
  return {
    name,
    stream(req: ProviderRequest): AsyncIterable<ProviderEvent> {
      return withProviderDeadline(
        req.signal,
        { ...(opts.timeouts ?? {}), modelFamily: req.model },
        async function* (deadline): AsyncIterable<ProviderEvent> {
          if (req.signal?.aborted === true) {
            yield { type: "done", stopReason: "abort" };
            return;
          }
          const timeouts = resolveProviderTimeouts({ ...(opts.timeouts ?? {}), modelFamily: req.model });
          const body: Record<string, unknown> = {
            modelId: req.model,
            messages: toBedrockMessages(req.messages ?? []),
          };
          if (req.system !== "") body["system"] = [{ text: req.system }];
          const maxTokens = req.maxTokens ?? opts.maxTokens;
          if (maxTokens !== undefined && maxTokens > 0) body["inferenceConfig"] = { maxTokens };
          const toolConfig = toBedrockToolConfig(req.tools ?? [], req.toolChoice);
          if (toolConfig !== undefined) body["toolConfig"] = toolConfig;

          const bodyText = JSON.stringify(body);
          const url = bedrockConverseUrl(endpoint, req.model);
          const authHeaders = signBedrockRequest({
            url,
            body: bodyText,
            credentials: opts.credentials,
            region,
            now: (opts.now ?? (() => new Date()))(),
          });
          let response: Response;
          try {
            response = await fetchWithRetry(
              url,
              {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  accept: "application/vnd.amazon.eventstream",
                  ...authHeaders,
                },
                body: bodyText,
                signal: deadline.signal,
              },
              {
                ...opts.retry,
                fetch: opts.fetch,
                timeouts: { requestMs: timeouts.requestMs, totalMs: timeouts.totalMs },
                breakerRoute: `${name}@${region}`,
              },
            );
            deadline.headersReceived();
          } catch (err) {
            const timeout = deadline.timedOut() ?? (isProviderTimeoutError(err) ? err : undefined);
            if (timeout) {
              yield providerTimeoutEvent(name, timeout, "request");
              return;
            }
            if (req.signal?.aborted) {
              yield { type: "done", stopReason: "abort" };
              return;
            }
            yield {
              type: "error",
              message: `${name} request failed: ${maskSecrets(err instanceof Error ? err.message : String(err))}`,
              code: "TRANSIENT",
            };
            return;
          }
          if (!response.ok) {
            const detail = maskSecrets(await response.text().catch(() => ""));
            yield {
              type: "error",
              message: `${name} HTTP ${response.status}: ${detail.slice(0, 300)}`,
              code: classifyProviderFailure(response.status, detail),
            };
            return;
          }
          if (response.body === null) {
            yield { type: "error", message: `${name}: empty event-stream body`, code: "TRANSIENT" };
            return;
          }

          const tools = new Map<number, OpenToolBlock>();
          let stopReason: "end" | "tool_use" | "max_tokens" = "end";
          let sawMessageStop = false;
          let usage: { inputTokens?: number; outputTokens?: number } = {};
          const reader = response.body.getReader();
          let buffer = new Uint8Array(0);
          let streamCompleted = false;
          const MAX_BEDROCK_EVENT_STREAM_FRAME_BYTES = 16 * 1024 * 1024;
          try {
            for (;;) {
              const { done, value } = await readWithIdleTimeout(reader, timeouts.idleMs, deadline.signal);
              if (done) {
                streamCompleted = true;
                break;
              }
              const merged = new Uint8Array(buffer.length + value.length);
              merged.set(buffer);
              merged.set(value, buffer.length);
              buffer = merged;
              for (;;) {
                if (buffer.length < 12) break;
                const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
                const totalLen = view.getUint32(0);
                if (totalLen < 16 || totalLen > MAX_BEDROCK_EVENT_STREAM_FRAME_BYTES) {
                  yield { type: "error", message: `${name}: malformed event-stream frame length`, code: "UNKNOWN" };
                  return;
                }
                if (buffer.length < totalLen) break;
                const frameBytes = buffer.subarray(0, totalLen);
                buffer = buffer.slice(totalLen);
                const decoded = decodeBedrockEventStreamFrame(frameBytes);
                if (decoded === undefined) continue;
                if (decoded.exceptionType !== undefined) {
                  const message =
                    typeof decoded.payload["message"] === "string"
                      ? (decoded.payload["message"] as string)
                      : `Bedrock exception ${decoded.exceptionType}`;
                  const combined = `${decoded.exceptionType}: ${message}`;
                  const streamStatus =
                    BEDROCK_STREAM_EXCEPTION_STATUS[decoded.exceptionType] ?? 0;
                  yield {
                    type: "error",
                    message: `${name}: ${maskSecrets(message)}`,
                    code: classifyProviderFailure(streamStatus, combined),
                  };
                  return;
                }
            switch (decoded.eventType) {
              case "contentBlockStart": {
                const start = decoded.payload["start"] as { toolUse?: { toolUseId?: unknown; name?: unknown } } | undefined;
                const tu = start?.toolUse;
                if (tu && typeof tu.toolUseId === "string" && typeof tu.name === "string") {
                  const idx = typeof decoded.payload["contentBlockIndex"] === "number" ? decoded.payload["contentBlockIndex"] : 0;
                  tools.set(idx, { id: tu.toolUseId, name: tu.name, input: "" });
                }
                break;
              }
              case "contentBlockDelta": {
                const delta = decoded.payload["delta"] as
                  | { text?: unknown; toolUse?: { input?: unknown } }
                  | undefined;
                if (typeof delta?.text === "string" && delta.text !== "") {
                  yield { type: "text", text: delta.text };
                }
                const input = delta?.toolUse?.input;
                if (typeof input === "string") {
                  const idx = typeof decoded.payload["contentBlockIndex"] === "number" ? decoded.payload["contentBlockIndex"] : 0;
                  const open = tools.get(idx);
                  if (open) open.input += input;
                }
                break;
              }
              case "contentBlockStop": {
                const idx = typeof decoded.payload["contentBlockIndex"] === "number" ? decoded.payload["contentBlockIndex"] : 0;
                const open = tools.get(idx);
                if (open) {
                  tools.delete(idx);
                  yield {
                    type: "tool_call",
                    id: open.id,
                    name: open.name,
                    arguments: open.input.trim() === "" ? "{}" : open.input,
                  };
                }
                break;
              }
              case "messageStop": {
                sawMessageStop = true;
                stopReason = mapStopReason(decoded.payload["stopReason"]);
                break;
              }
              case "metadata": {
                const u = decoded.payload["usage"] as { inputTokens?: unknown; outputTokens?: unknown } | undefined;
                usage = {
                  ...(typeof u?.inputTokens === "number" ? { inputTokens: u.inputTokens } : {}),
                  ...(typeof u?.outputTokens === "number" ? { outputTokens: u.outputTokens } : {}),
                };
                break;
              }
              default:
                break;
            }
          }
        }
      } catch (err) {
        const timeout = deadline.timedOut() ?? (isProviderTimeoutError(err) ? err : undefined);
        if (timeout) {
          yield providerTimeoutEvent(name, timeout, "stream");
          return;
        }
        if (req.signal?.aborted) {
          yield { type: "done", stopReason: "abort" };
          return;
        }
        yield {
          type: "error",
          message: `${name} stream failed: ${maskSecrets(err instanceof Error ? err.message : String(err))}`,
          code: "TRANSIENT",
        };
        return;
      } finally {
        if (!streamCompleted) {
          try {
            await reader.cancel();
          } catch {
            /* ignore */
          }
        }
        try {
          reader.releaseLock();
        } catch {
          /* ignore */
        }
      }
      if (!sawMessageStop) {
        yield { type: "error", message: `${name}: Bedrock Converse stream ended without messageStop`, code: "UNKNOWN" };
        return;
      }
      yield {
        type: "done",
        stopReason,
        ...(usage.inputTokens !== undefined || usage.outputTokens !== undefined ? { usage } : {}),
      };
        },
      );
    },
  };
}
