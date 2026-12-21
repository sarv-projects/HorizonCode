/**
 * vertex.ts — native Google Vertex AI auth + provider adapter (Track B).
 *
 * Authentication:
 *  - Explicit bearer token (`accessToken` / `GOOGLE_VERTEX_ACCESS_TOKEN`), OR
 *  - Service-account JSON (`serviceAccount` / `GOOGLE_APPLICATION_CREDENTIALS`)
 *    exchanged via RS256 JWT assertion using `node:crypto` (zero external deps).
 *
 * Routing:
 *  - Google Gemini publisher (default):
 *    `https://${location}-aiplatform.googleapis.com/v1/projects/${project}/locations/${location}/publishers/google/models/${model}:streamGenerateContent?alt=sse`
 *  - Anthropic-on-Vertex publisher (when model starts with `claude`):
 *    `https://${location}-aiplatform.googleapis.com/v1/projects/${project}/locations/${location}/publishers/anthropic/models/${model}:streamRawPredict`
 *  - When `location === "global"`, uses `https://aiplatform.googleapis.com`.
 */

import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Provider, ProviderEvent, ProviderRequest } from "../../contracts";
import { maskSecrets } from "../compaction";
import { toAnthropicMessages, toAnthropicTools } from "./anthropic";
import { classifyProviderFailure } from "./failure-codes";
import { toGoogleContents, toGoogleTools, type FetchLike } from "./google";
import { isVertexRegional404, resolveVertexGlobalFallbackUrl } from "./provider-hardening";
import { toWellFormedDeep } from "./wire-sanitize";
import { fetchWithRetry, type RetryPolicy } from "./retry";
import { errorText, isAbortError, readSse, truncate } from "./sse";
import {
  isProviderTimeoutError,
  providerTimeoutEvent,
  resolveProviderTimeouts,
  withProviderDeadline,
  type ProviderTimeoutOptions,
} from "./timeout";

export const VERTEX_OAUTH_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
export const DEFAULT_VERTEX_TOKEN_URI = "https://oauth2.googleapis.com/token";
export const VERTEX_ANTHROPIC_VERSION = "vertex-2023-10-16";

export interface VertexServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
  project_id?: string;
}

export interface VertexProviderOptions {
  name?: string;
  project: string;
  location?: string;
  /** Explicit OAuth2 bearer token (`GOOGLE_VERTEX_ACCESS_TOKEN`). */
  accessToken?: string;
  /** Parsed service-account JSON object. */
  serviceAccount?: VertexServiceAccount;
  /** Path to service-account JSON file (`GOOGLE_APPLICATION_CREDENTIALS`). */
  credentialsPath?: string;
  /** Optional base endpoint override (e.g. for tests/proxies). */
  endpoint?: string;
  maxTokens?: number;
  fetch?: FetchLike;
  retry?: Omit<RetryPolicy, "onRetry" | "timeouts" | "fetch">;
  timeouts?: ProviderTimeoutOptions;
  headers?: Record<string, string>;
  now?: () => number;
}

function base64UrlEncode(input: string | Buffer): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/** True when the requested Vertex model routes to the Anthropic publisher. */
export function isVertexAnthropicModel(model: string): boolean {
  const clean = model
    .trim()
    .replace(/^publishers\/[^/]+\/models\//i, "")
    .replace(/^models\//i, "")
    .toLowerCase();
  return clean.startsWith("claude");
}

/** Resolve the Vertex AI streaming or unary endpoint URL for Google or Anthropic publishers. */
export function resolveVertexUrl(opts: {
  project: string;
  location?: string;
  model: string;
  stream?: boolean;
  endpoint?: string;
}): string {
  const project = opts.project.trim();
  const location = (opts.location?.trim() || "us-central1").toLowerCase();
  const stream = opts.stream ?? true;
  const host = opts.endpoint
    ? opts.endpoint.replace(/\/+$/, "")
    : location === "global"
      ? "https://aiplatform.googleapis.com"
      : `https://${location}-aiplatform.googleapis.com`;

  const cleanModel = opts.model
    .trim()
    .replace(/^publishers\/[^/]+\/models\//i, "")
    .replace(/^models\//i, "");

  if (isVertexAnthropicModel(cleanModel)) {
    const method = stream ? "streamRawPredict" : "rawPredict";
    return (
      `${host}/v1/projects/${encodeURIComponent(project)}` +
      `/locations/${encodeURIComponent(location)}` +
      `/publishers/anthropic/models/${encodeURIComponent(cleanModel)}:${method}`
    );
  }

  const method = stream ? "streamGenerateContent?alt=sse" : "generateContent";
  return (
    `${host}/v1/projects/${encodeURIComponent(project)}` +
    `/locations/${encodeURIComponent(location)}` +
    `/publishers/google/models/${encodeURIComponent(cleanModel)}:${method}`
  );
}

/** Load and validate a Google service-account JSON file from disk. */
export function loadVertexServiceAccount(filePath: string): VertexServiceAccount {
  const raw = readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw) as Partial<VertexServiceAccount>;
  if (typeof parsed.client_email !== "string" || parsed.client_email.trim() === "") {
    throw new Error("Vertex service account JSON missing client_email");
  }
  if (typeof parsed.private_key !== "string" || parsed.private_key.trim() === "") {
    throw new Error("Vertex service account JSON missing private_key");
  }
  return {
    client_email: parsed.client_email.trim(),
    private_key: parsed.private_key,
    token_uri:
      typeof parsed.token_uri === "string" && parsed.token_uri.trim() !== ""
        ? parsed.token_uri.trim()
        : DEFAULT_VERTEX_TOKEN_URI,
    project_id: typeof parsed.project_id === "string" ? parsed.project_id.trim() : undefined,
  };
}

/** Build an RS256-signed JWT assertion for Google OAuth2 service-account token exchange. */
export function buildVertexJwtAssertion(
  sa: VertexServiceAccount,
  nowSec: number = Math.floor(Date.now() / 1000),
): string {
  const tokenUri = sa.token_uri?.trim() || DEFAULT_VERTEX_TOKEN_URI;
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iss: sa.client_email,
      scope: VERTEX_OAUTH_SCOPE,
      aud: tokenUri,
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  );
  const signingInput = `${header}.${payload}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = base64UrlEncode(signer.sign(sa.private_key));
  return `${signingInput}.${signature}`;
}

/** Exchange a service-account RS256 JWT assertion for a Vertex OAuth2 access token. */
export async function exchangeVertexServiceAccountToken(
  sa: VertexServiceAccount,
  opts: { fetch?: FetchLike; nowSec?: number; signal?: AbortSignal } = {},
): Promise<{ accessToken: string; expiresAtMs: number }> {
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const assertion = buildVertexJwtAssertion(sa, nowSec);
  const tokenUri = sa.token_uri?.trim() || DEFAULT_VERTEX_TOKEN_URI;
  const transport = opts.fetch ?? globalThis.fetch;
  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
  }).toString();

  const res = await transport(tokenUri, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
    signal: opts.signal,
  });
  if (!res.ok) {
    const detail = maskSecrets(await res.text().catch(() => ""));
    throw new Error(`Vertex OAuth token exchange HTTP ${res.status}: ${truncate(detail, 240)}`);
  }
  const data = (await res.json()) as { access_token?: unknown; expires_in?: unknown };
  if (typeof data.access_token !== "string" || data.access_token.trim() === "") {
    throw new Error("Vertex OAuth token exchange returned no access_token");
  }
  const expiresIn = typeof data.expires_in === "number" && Number.isFinite(data.expires_in) ? data.expires_in : 3600;
  return {
    accessToken: data.access_token,
    expiresAtMs: (nowSec + Math.max(60, Math.floor(expiresIn))) * 1000,
  };
}

/** Native Google Vertex AI provider supporting Gemini and Anthropic-on-Vertex publishers. */
export function createVertexProvider(opts: VertexProviderOptions): Provider {
  const name = opts.name !== undefined && opts.name !== "" ? opts.name : "google-vertex";
  const location = opts.location?.trim() || "us-central1";
  const nowMs = opts.now ?? (() => Date.now());
  let cachedToken: { accessToken: string; expiresAtMs: number } | undefined;

  async function resolveBearerToken(signal?: AbortSignal): Promise<string> {
    if (opts.accessToken && opts.accessToken.trim() !== "") {
      return opts.accessToken.trim();
    }
    if (cachedToken && cachedToken.expiresAtMs - 60_000 > nowMs()) {
      return cachedToken.accessToken;
    }
    const sa =
      opts.serviceAccount ??
      (opts.credentialsPath ? loadVertexServiceAccount(opts.credentialsPath) : undefined);
    if (!sa) {
      throw new Error("No Vertex AI credentials: set GOOGLE_VERTEX_ACCESS_TOKEN or GOOGLE_APPLICATION_CREDENTIALS");
    }
    cachedToken = await exchangeVertexServiceAccountToken(sa, {
      fetch: opts.fetch,
      nowSec: Math.floor(nowMs() / 1000),
      signal,
    });
    return cachedToken.accessToken;
  }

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
          let token: string;
          try {
            token = await resolveBearerToken(deadline.signal);
          } catch (err) {
            const timeout = deadline.timedOut() ?? (isProviderTimeoutError(err) ? err : undefined);
            if (timeout) {
              yield providerTimeoutEvent(name, timeout, "request");
              return;
            }
            if (req.signal?.aborted || isAbortError(err)) {
              yield { type: "done", stopReason: "abort" };
              return;
            }
            yield {
              type: "error",
              message: `${name} auth failed: ${maskSecrets(errorText(err))}`,
              code: "AUTH",
            };
            return;
          }

          const isAnthropic = isVertexAnthropicModel(req.model);
          const url = resolveVertexUrl({
            project: opts.project,
            location,
            model: req.model,
            stream: true,
            endpoint: opts.endpoint,
          });

          let body: Record<string, unknown>;
          if (isAnthropic) {
            const messages = toAnthropicMessages(req.messages ?? []);
            if (messages.length === 0) {
              yield { type: "error", message: `${name}: nothing to send (no messages)`, code: "UNKNOWN" };
              return;
            }
            body = {
              anthropic_version: VERTEX_ANTHROPIC_VERSION,
              max_tokens: req.maxTokens ?? opts.maxTokens ?? 4096,
              stream: true,
              messages,
            };
            if (typeof req.system === "string" && req.system !== "") {
              body.system = req.system;
            }
            const tools = toAnthropicTools(req.tools ?? []);
            if (tools.length > 0) body.tools = tools;
          } else {
            const contents = toGoogleContents(req.messages ?? []);
            if (contents.length === 0) {
              yield { type: "error", message: `${name}: nothing to send (no messages)`, code: "UNKNOWN" };
              return;
            }
            body = { contents };
            if (typeof req.system === "string" && req.system !== "") {
              body.systemInstruction = { parts: [{ text: req.system }] };
            }
            const tools = toGoogleTools(req.tools ?? []);
            if (tools.length > 0) {
              body.tools = tools;
              if (req.toolChoice === "none") body.toolConfig = { functionCallingConfig: { mode: "NONE" } };
              else if (req.toolChoice === "auto") body.toolConfig = { functionCallingConfig: { mode: "AUTO" } };
              else if (req.toolChoice === "required") body.toolConfig = { functionCallingConfig: { mode: "ANY" } };
            }
            const maxTokens = req.maxTokens ?? opts.maxTokens;
            if (maxTokens !== undefined && maxTokens > 0) {
              body.generationConfig = { maxOutputTokens: maxTokens };
            }
          }

          let response: Response;
          try {
            response = await fetchWithRetry(
              url,
              {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  authorization: `Bearer ${token}`,
                  ...(opts.headers ?? {}),
                },
                body: JSON.stringify(toWellFormedDeep(body)),
                signal: deadline.signal,
              },
              {
                ...opts.retry,
                fetch: opts.fetch,
                timeouts: { requestMs: timeouts.requestMs, totalMs: timeouts.totalMs },
                breakerRoute: `${name}@${location}`,
              },
            );
            deadline.headersReceived();
          } catch (err) {
            const timeout = deadline.timedOut() ?? (isProviderTimeoutError(err) ? err : undefined);
            if (timeout) {
              yield providerTimeoutEvent(name, timeout, "request");
              return;
            }
            if (req.signal?.aborted || isAbortError(err)) {
              yield { type: "done", stopReason: "abort" };
              return;
            }
            yield {
              type: "error",
              message: `${name} request failed: ${maskSecrets(errorText(err))}`,
              code: "TRANSIENT",
            };
            return;
          }

          if (!response.ok) {
            let detail = maskSecrets(await response.text().catch(() => ""));
            const globalUrl = isVertexRegional404(response.status, detail, url)
              ? resolveVertexGlobalFallbackUrl(url)
              : null;
            if (globalUrl) {
              try {
                response = await fetchWithRetry(
                  globalUrl,
                  {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${token}`,
                      ...(opts.headers ?? {}),
                    },
                    body: JSON.stringify(toWellFormedDeep(body)),
                    signal: deadline.signal,
                  },
                  {
                    ...opts.retry,
                    fetch: opts.fetch,
                    timeouts: { requestMs: timeouts.requestMs, totalMs: timeouts.totalMs },
                    breakerRoute: `${name}@global`,
                  },
                );
                if (!response.ok) {
                  detail = maskSecrets(await response.text().catch(() => ""));
                }
              } catch (err) {
                const timeout = deadline.timedOut() ?? (isProviderTimeoutError(err) ? err : undefined);
                if (timeout) {
                  yield providerTimeoutEvent(name, timeout, "request");
                  return;
                }
                if (req.signal?.aborted || isAbortError(err)) {
                  yield { type: "done", stopReason: "abort" };
                  return;
                }
                // Keep original regional 404 detail when global fallback also throws.
              }
            }
            if (!response.ok) {
              yield {
                type: "error",
                message: `${name} HTTP ${response.status}: ${truncate(detail, 240)}`,
                code: classifyProviderFailure(response.status, detail),
              };
              return;
            }
          }
          if (!response.body) {
            yield { type: "error", message: `${name}: empty response body`, code: "TRANSIENT" };
            return;
          }

          try {
            if (isAnthropic) {
              const openTools = new Map<number, { id: string; name: string; input: string; inlineInput?: unknown }>();
              let stopReason: "end" | "tool_use" | "max_tokens" = "end";
              const usage: { inputTokens?: number; outputTokens?: number } = {};

              const assembleToolArgs = (open: { input: string; inlineInput?: unknown }): string => {
                if (open.input.trim() !== "") return open.input;
                if (open.inlineInput !== undefined) {
                  try {
                    return JSON.stringify(open.inlineInput);
                  } catch {
                    return "{}";
                  }
                }
                return "{}";
              };

              for await (const frame of readSse(response.body, { idleTimeoutMs: timeouts.idleMs, signal: deadline.signal })) {
                if (!frame.data || frame.data === "[DONE]") continue;
                let ev: Record<string, unknown>;
                try {
                  ev = JSON.parse(frame.data) as Record<string, unknown>;
                } catch {
                  continue;
                }
                if (ev.type === "error") {
                  const errObj = ev.error as { message?: string } | undefined;
                  const text = maskSecrets(
                    typeof errObj?.message === "string" ? errObj.message : `${name} stream error`,
                  );
                  yield { type: "error", message: text, code: classifyProviderFailure(0, text) };
                  return;
                } else if (ev.type === "message_start") {
                  const msg = ev.message as { usage?: { input_tokens?: number } } | undefined;
                  if (typeof msg?.usage?.input_tokens === "number") usage.inputTokens = msg.usage.input_tokens;
                } else if (ev.type === "content_block_start") {
                  const idx = typeof ev.index === "number" ? ev.index : 0;
                  const block = ev.content_block as
                    | { type?: string; id?: string; name?: string; input?: unknown }
                    | undefined;
                  if (block?.type === "tool_use" && block.id && block.name) {
                    const hasInlineInput =
                      block.input !== undefined &&
                      (typeof block.input !== "object" ||
                        block.input === null ||
                        Object.keys(block.input as Record<string, unknown>).length > 0);
                    openTools.set(idx, {
                      id: block.id,
                      name: block.name,
                      input: "",
                      ...(hasInlineInput ? { inlineInput: block.input } : {}),
                    });
                  }
                } else if (ev.type === "content_block_delta") {
                  const idx = typeof ev.index === "number" ? ev.index : 0;
                  const delta = ev.delta as
                    | { type?: string; text?: string; thinking?: string; partial_json?: string }
                    | undefined;
                  if (delta?.type === "text_delta" && typeof delta.text === "string" && delta.text !== "") {
                    yield { type: "text", text: delta.text };
                  } else if (
                    delta?.type === "thinking_delta" &&
                    typeof delta.thinking === "string" &&
                    delta.thinking !== ""
                  ) {
                    yield { type: "thinking", text: delta.thinking };
                  } else if (delta?.type === "input_json_delta" && typeof delta.partial_json === "string") {
                    const open = openTools.get(idx);
                    if (open) open.input += delta.partial_json;
                  }
                } else if (ev.type === "content_block_stop") {
                  const idx = typeof ev.index === "number" ? ev.index : 0;
                  const open = openTools.get(idx);
                  if (open) {
                    openTools.delete(idx);
                    yield { type: "tool_call", id: open.id, name: open.name, arguments: assembleToolArgs(open) };
                  }
                } else if (ev.type === "message_delta") {
                  const delta = ev.delta as { stop_reason?: string } | undefined;
                  if (delta?.stop_reason === "tool_use") stopReason = "tool_use";
                  else if (delta?.stop_reason === "max_tokens") stopReason = "max_tokens";
                  const u = ev.usage as { output_tokens?: number } | undefined;
                  if (typeof u?.output_tokens === "number") usage.outputTokens = u.output_tokens;
                }
              }

              // Flush any unclosed tool_use blocks at EOF
              for (const idx of [...openTools.keys()].sort((a, b) => a - b)) {
                const open = openTools.get(idx);
                if (!open) continue;
                openTools.delete(idx);
                yield { type: "tool_call", id: open.id, name: open.name, arguments: assembleToolArgs(open) };
                if (stopReason === "end") stopReason = "tool_use";
              }

              yield {
                type: "done",
                stopReason,
                ...(usage.inputTokens !== undefined || usage.outputTokens !== undefined ? { usage } : {}),
              };
            } else {
              let callSeq = 0;
              let sawToolCall = false;
              let finishReason: "end" | "max_tokens" = "end";
              let usage: { inputTokens?: number; outputTokens?: number } | undefined;

              for await (const frame of readSse(response.body, { idleTimeoutMs: timeouts.idleMs, signal: deadline.signal })) {
                if (!frame.data || frame.data === "[DONE]") continue;
                let chunk: Record<string, unknown>;
                try {
                  chunk = JSON.parse(frame.data) as Record<string, unknown>;
                } catch {
                  continue;
                }
                if (chunk.error && typeof chunk.error === "object") {
                  const errObj = chunk.error as { message?: string; code?: number };
                  const text = maskSecrets(
                    typeof errObj.message === "string" ? errObj.message : `${name} stream error`,
                  );
                  const status = typeof errObj.code === "number" ? errObj.code : 0;
                  yield { type: "error", message: text, code: classifyProviderFailure(status, text) };
                  return;
                }
                const promptFeedback = chunk.promptFeedback as { blockReason?: string } | undefined;
                if (typeof promptFeedback?.blockReason === "string" && promptFeedback.blockReason !== "") {
                  yield {
                    type: "error",
                    message: `${name} blocked the prompt (${promptFeedback.blockReason})`,
                    code: "UNKNOWN",
                  };
                  return;
                }
                const um = chunk.usageMetadata as { promptTokenCount?: number; candidatesTokenCount?: number } | undefined;
                if (um) {
                  usage = {
                    ...(typeof um.promptTokenCount === "number" ? { inputTokens: um.promptTokenCount } : {}),
                    ...(typeof um.candidatesTokenCount === "number" ? { outputTokens: um.candidatesTokenCount } : {}),
                  };
                }
                const candidates = Array.isArray(chunk.candidates) ? chunk.candidates : [];
                const cand = candidates[0] as
                  | { content?: { parts?: Array<Record<string, unknown>> }; finishReason?: string }
                  | undefined;
                if (cand?.finishReason === "MAX_TOKENS") finishReason = "max_tokens";
                for (const part of cand?.content?.parts ?? []) {
                  if (part.thought === true) continue;
                  if (typeof part.text === "string" && part.text !== "") {
                    yield { type: "text", text: part.text };
                  }
                  const fc = part.functionCall as { id?: string; name?: string; args?: unknown } | undefined;
                  if (fc && typeof fc.name === "string") {
                    callSeq += 1;
                    sawToolCall = true;
                    yield {
                      type: "tool_call",
                      id: typeof fc.id === "string" && fc.id !== "" ? fc.id : `call_${callSeq}`,
                      name: fc.name,
                      arguments: JSON.stringify(fc.args ?? {}),
                    };
                  }
                }
              }

              yield {
                type: "done",
                stopReason: sawToolCall ? "tool_use" : finishReason,
                ...(usage ? { usage } : {}),
              };
            }
          } catch (err) {
            const timeout = deadline.timedOut() ?? (isProviderTimeoutError(err) ? err : undefined);
            if (timeout) {
              yield providerTimeoutEvent(name, timeout, "stream");
              return;
            }
            if (req.signal?.aborted || isAbortError(err)) {
              yield { type: "done", stopReason: "abort" };
              return;
            }
            yield {
              type: "error",
              message: `${name} stream failed: ${maskSecrets(errorText(err))}`,
              code: "TRANSIENT",
            };
          }
        },
      );
    },
  };
}
