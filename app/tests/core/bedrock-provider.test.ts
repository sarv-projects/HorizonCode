/**
 * bedrock-provider.test.ts — native Amazon Bedrock Converse adapter
 * (ruling **1291**): SigV4 signing, binary event-stream decoding, tool
 * assembly. Env credentials only; no writes anywhere.
 */
import { describe, expect, test } from "bun:test";
import type { ProviderRequest } from "../../src/contracts";
import { loadConfig, missingKey } from "../../src/core/config";
import {
  bedrockConverseUrl,
  createBedrockProvider,
  decodeBedrockEventStreamFrame,
  signBedrockRequest,
  toBedrockMessages,
  type BedrockCredentials,
} from "../../src/core/providers/bedrock";
import { makeProvider } from "../../src/core/providers/index";

const encoder = new TextEncoder();
const FIXED_NOW = new Date("2026-01-02T03:04:05Z");
const CREDS: BedrockCredentials = {
  accessKeyId: "AKIAEXAMPLE",
  secretAccessKey: "secretExampleKey1234567890",
};

function req(over: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
    system: "SYS",
    messages: [{ role: "user", content: "hello" }],
    tools: [],
    signal: new AbortController().signal,
    ...over,
  };
}

/** Build one AWS event-stream frame with a single string header. */
function frame(eventType: string, payload: unknown): Uint8Array {
  const headerName = encoder.encode(":event-type");
  const headerValue = encoder.encode(eventType);
  const body = encoder.encode(JSON.stringify(payload));
  const headersLen = 1 + headerName.length + 1 + 2 + headerValue.length;
  const totalLen = 12 + headersLen + body.length + 4;
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);
  view.setUint32(0, totalLen);
  view.setUint32(4, headersLen);
  let o = 12;
  out[o] = headerName.length;
  out.set(headerName, o + 1);
  o += 1 + headerName.length;
  out[o] = 7; // string
  view.setUint16(o + 1, headerValue.length);
  out.set(headerValue, o + 3);
  o += 3 + headerValue.length;
  out.set(body, o);
  return out;
}

function eventStreamBytes(frames: Uint8Array[]): Uint8Array {
  const total = frames.reduce((n, f) => n + f.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const f of frames) {
    out.set(f, o);
    o += f.length;
  }
  return out;
}

describe("bedrock SigV4 (1291)", () => {
  test("signs deterministically with scoped credential + payload hash", () => {
    const url = bedrockConverseUrl("https://bedrock-runtime.us-east-1.amazonaws.com", "us.anthropic.claude-sonnet-4-5-20250929-v1:0");
    expect(url).toBe(
      "https://bedrock-runtime.us-east-1.amazonaws.com/model/us.anthropic.claude-sonnet-4-5-20250929-v1%3A0/converse-stream",
    );
    const body = JSON.stringify({ messages: [] });
    const headers = signBedrockRequest({
      url,
      body,
      credentials: CREDS,
      region: "us-east-1",
      now: FIXED_NOW,
    });
    expect(headers["authorization"]).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/20260102\/us-east-1\/bedrock\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
    expect(headers["x-amz-date"]).toBe("20260102T030405Z");
    expect(headers["x-amz-content-sha256"]).toMatch(/^[0-9a-f]{64}$/);
    // deterministic for fixed inputs
    const again = signBedrockRequest({ url, body, credentials: CREDS, region: "us-east-1", now: FIXED_NOW });
    expect(again["authorization"]).toBe(headers["authorization"]);
    // session token rides along when present
    const withToken = signBedrockRequest({
      url,
      body,
      credentials: { ...CREDS, sessionToken: "tok123" },
      region: "us-east-1",
      now: FIXED_NOW,
    });
    expect(withToken["x-amz-security-token"]).toBe("tok123");
    expect(withToken["authorization"]).toContain("x-amz-security-token");
  });

  test("signs canonical paths containing reserved, spaced, and Unicode model ids", () => {
    for (const modelId of ["org/model:variant", "model with space", "模型:版本"]) {
      const url = bedrockConverseUrl("https://bedrock-runtime.us-east-1.amazonaws.com", modelId);
      const headers = signBedrockRequest({
        url,
        body: "{}",
        credentials: CREDS,
        region: "us-east-1",
        now: FIXED_NOW,
      });
      expect(headers.authorization).toMatch(/Signature=[0-9a-f]{64}$/);
    }
  });
});

describe("bedrock event-stream decode (1291)", () => {
  test("decodes a frame's event-type header and JSON payload", () => {
    const f = frame("contentBlockDelta", { delta: { text: "hi" }, contentBlockIndex: 0 });
    const decoded = decodeBedrockEventStreamFrame(f);
    expect(decoded?.eventType).toBe("contentBlockDelta");
    expect(decoded?.payload).toEqual({ delta: { text: "hi" }, contentBlockIndex: 0 });
    expect(decodeBedrockEventStreamFrame(new Uint8Array([1, 2, 3]))).toBeUndefined();
  });

  test("decodes AWS binary header type 6 (BYTE_ARRAY) and type 8 (TIMESTAMP)", () => {
    const encoder = new TextEncoder();
    const h1Name = encoder.encode("bin");
    const h1Val = new Uint8Array([1, 2, 3, 4]);
    const h2Name = encoder.encode("ts");
    const h3Name = encoder.encode(":event-type");
    const h3Val = encoder.encode("messageStop");
    const body = encoder.encode(JSON.stringify({ stopReason: "end_turn" }));
    const headersLen =
      (1 + h1Name.length + 1 + 2 + h1Val.length) +
      (1 + h2Name.length + 1 + 8) +
      (1 + h3Name.length + 1 + 2 + h3Val.length);
    const totalLen = 12 + headersLen + body.length + 4;
    const out = new Uint8Array(totalLen);
    const view = new DataView(out.buffer);
    view.setUint32(0, totalLen);
    view.setUint32(4, headersLen);
    let o = 12;
    out[o++] = h1Name.length;
    out.set(h1Name, o);
    o += h1Name.length;
    out[o++] = 6;
    view.setUint16(o, h1Val.length);
    o += 2;
    out.set(h1Val, o);
    o += h1Val.length;
    out[o++] = h2Name.length;
    out.set(h2Name, o);
    o += h2Name.length;
    out[o++] = 8;
    o += 8;
    out[o++] = h3Name.length;
    out.set(h3Name, o);
    o += h3Name.length;
    out[o++] = 7;
    view.setUint16(o, h3Val.length);
    o += 2;
    out.set(h3Val, o);
    o += h3Val.length;
    out.set(body, o);

    const decoded = decodeBedrockEventStreamFrame(out);
    expect(decoded).toEqual({
      eventType: "messageStop",
      payload: { stopReason: "end_turn" },
    });
  });
});

describe("bedrock message lowering (1291)", () => {
  test("user/assistant/tool shapes map to Converse blocks", () => {
    const messages = toBedrockMessages([
      { role: "user", content: "do it" },
      {
        role: "assistant",
        content: "working",
        toolCalls: [{ id: "tu1", name: "read", arguments: JSON.stringify({ path: "a.ts" }) }],
      },
      { role: "tool", toolCallId: "tu1", content: "file body" },
    ]);
    expect(messages).toEqual([
      { role: "user", content: [{ text: "do it" }] },
      {
        role: "assistant",
        content: [
          { text: "working" },
          { toolUse: { toolUseId: "tu1", name: "read", input: { path: "a.ts" } } },
        ],
      },
      { role: "user", content: [{ toolResult: { toolUseId: "tu1", content: [{ text: "file body" }] } }] },
    ]);
  });
});

describe("bedrock provider wire (1291)", () => {
  test("streams text + tool call + usage; signs the request", async () => {
    const bytes = eventStreamBytes([
      frame("messageStart", { role: "assistant" }),
      frame("contentBlockDelta", { delta: { text: "Hel" }, contentBlockIndex: 0 }),
      frame("contentBlockDelta", { delta: { text: "lo" }, contentBlockIndex: 0 }),
      frame("contentBlockStop", { contentBlockIndex: 0 }),
      frame("contentBlockStart", {
        contentBlockIndex: 1,
        start: { toolUse: { toolUseId: "tu9", name: "read" } },
      }),
      frame("contentBlockDelta", { delta: { toolUse: { input: "{\"path\":" } }, contentBlockIndex: 1 }),
      frame("contentBlockDelta", { delta: { toolUse: { input: "\"a.ts\"}" } }, contentBlockIndex: 1 }),
      frame("contentBlockStop", { contentBlockIndex: 1 }),
      frame("messageStop", { stopReason: "tool_use" }),
      frame("metadata", { usage: { inputTokens: 11, outputTokens: 7 }, metrics: {} }),
    ]);
    const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries((init?.headers as Record<string, string> | undefined) ?? {})) {
        headers[k.toLowerCase()] = String(v);
      }
      calls.push({ url, headers, body: JSON.parse(String(init?.body ?? "{}")) });
      // Split mid-frame to prove incremental decoding.
      const cut = Math.floor(bytes.length / 2);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.slice(0, cut));
          controller.enqueue(bytes.slice(cut));
          controller.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    };
    const provider = createBedrockProvider({
      credentials: CREDS,
      region: "us-east-1",
      now: () => FIXED_NOW,
      fetch: fetchImpl,
    });
    const events: unknown[] = [];
    for await (const e of provider.stream(
      req({
        tools: [{ name: "read", description: "read a file", parameters: { type: "object" } }],
        toolChoice: "required",
      }),
    )) {
      events.push(e);
    }
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(
      "https://bedrock-runtime.us-east-1.amazonaws.com/model/us.anthropic.claude-sonnet-4-5-20250929-v1%3A0/converse-stream",
    );
    expect(calls[0]!.headers["authorization"]).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/20260102\/us-east-1\/bedrock/);
    expect(calls[0]!.body["system"]).toEqual([{ text: "SYS" }]);
    expect(calls[0]!.body["toolConfig"]).toEqual({
      tools: [{ toolSpec: { name: "read", description: "read a file", inputSchema: { json: { type: "object" } } } }],
      toolChoice: { any: {} },
    });
    expect(events).toEqual([
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
      { type: "tool_call", id: "tu9", name: "read", arguments: "{\"path\":\"a.ts\"}" },
      { type: "done", stopReason: "tool_use", usage: { inputTokens: 11, outputTokens: 7 } },
    ]);
  });

  test("config: HZ_PROVIDER=bedrock resolves env presence; makeProvider without creds explains AWS vars", async () => {
    const missingPath = `${process.cwd()}/.hz-bedrock-test-missing-config.json`;
    const cfg = loadConfig(
      { HZ_PROVIDER: "bedrock", AWS_ACCESS_KEY_ID: "AKIAEXAMPLE", AWS_REGION: "eu-west-1" },
      missingPath,
    );
    expect(cfg.provider).toBe("bedrock");
    expect(cfg.baseUrl).toContain("bedrock-runtime.eu-west-1.amazonaws.com");
    expect(missingKey(cfg)).toBeNull();

    const noCreds = loadConfig({ HZ_PROVIDER: "bedrock" }, missingPath);
    const provider = makeProvider(noCreds);
    const events: unknown[] = [];
    for await (const e of provider.stream(req())) events.push(e);
    expect(events[0]).toMatchObject({ type: "error" });
    expect(JSON.stringify(events[0])).toContain("AWS_ACCESS_KEY_ID");
  });
});
