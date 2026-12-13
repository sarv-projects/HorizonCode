/**
 * azure-provider.test.ts — native Azure OpenAI adapter (ruling **1290**):
 * deployment-scoped URL, api-version query, `api-key` header (never Bearer),
 * over the shared OpenAI-compatible wire core. Env credentials only.
 */
import { describe, expect, test } from "bun:test";
import type { ProviderEvent, ProviderRequest } from "../../src/contracts";
import { loadConfig, missingKey } from "../../src/core/config";
import { azureChatCompletionsUrl, createAzureOpenAiProvider } from "../../src/core/providers/azure";
import { makeProvider } from "../../src/core/providers/index";

const encoder = new TextEncoder();

function sseFrames(payloads: unknown[]): string[] {
  return [...payloads.map((p) => `data: ${JSON.stringify(p)}\n\n`), "data: [DONE]\n\n"];
}

interface StubCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function stubFetch(frames: string[]): { fetch: (url: string, init?: RequestInit) => Promise<Response>; calls: StubCall[] } {
  const calls: StubCall[] = [];
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers as Record<string, string> | undefined) ?? {})) {
      headers[k.toLowerCase()] = String(v);
    }
    calls.push({
      url,
      method: init?.method ?? "GET",
      headers,
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const f of frames) controller.enqueue(encoder.encode(f));
        controller.close();
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  };
  return { fetch: fetchImpl, calls };
}

function req(over: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: "my-deployment",
    system: "SYS",
    messages: [{ role: "user", content: "hello" }],
    tools: [],
    signal: new AbortController().signal,
    ...over,
  };
}

async function collect(p: { stream(r: ProviderRequest): AsyncIterable<ProviderEvent> }, r: ProviderRequest) {
  const out: ProviderEvent[] = [];
  for await (const e of p.stream(r)) out.push(e);
  return out;
}

describe("azure URL builder (1290)", () => {
  test("deployment path + api-version, endpoint trailing slash tolerated", () => {
    expect(azureChatCompletionsUrl("https://res.openai.azure.com", "my-deployment", "2024-10-21")).toBe(
      "https://res.openai.azure.com/openai/deployments/my-deployment/chat/completions?api-version=2024-10-21",
    );
    expect(azureChatCompletionsUrl("https://res.openai.azure.com/", "dep loy", "2025-01-01")).toBe(
      "https://res.openai.azure.com/openai/deployments/dep%20loy/chat/completions?api-version=2025-01-01",
    );
  });
});

describe("azure provider wire (1290)", () => {
  test("POSTs deployment URL with api-key header (never Bearer) and streams text", async () => {
    const frames = sseFrames([
      { choices: [{ delta: { content: "Hello " }, finish_reason: null }] },
      { choices: [{ delta: { content: "from Azure" }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } },
    ]);
    const { fetch: stub, calls } = stubFetch(frames);
    const provider = createAzureOpenAiProvider({
      endpoint: "https://res.openai.azure.com",
      apiKey: "azure-key-123",
      fetch: stub,
    });
    expect(provider.name).toBe("azure");
    const events = await collect(provider, req());
    expect(events.filter((e) => e.type === "text").map((e) => (e as { text: string }).text).join("")).toBe(
      "Hello from Azure",
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(
      "https://res.openai.azure.com/openai/deployments/my-deployment/chat/completions?api-version=2024-10-21",
    );
    expect(calls[0]!.headers["api-key"]).toBe("azure-key-123");
    expect(calls[0]!.headers["authorization"]).toBeUndefined();
  });

  test("config: HZ_PROVIDER=azure resolves env key; makeProvider without key explains AZURE_OPENAI_API_KEY", async () => {
    const missingPath = `${process.cwd()}/.hz-azure-test-missing-config.json`;
    const cfg = loadConfig(
      { HZ_PROVIDER: "azure", HZ_MODEL: "my-deployment", HZ_BASE_URL: "https://res.openai.azure.com", AZURE_OPENAI_API_KEY: "k-1" },
      missingPath,
    );
    expect(cfg.provider).toBe("azure");
    expect(cfg.apiKey).toBe("k-1");
    expect(missingKey(cfg)).toBeNull();

    const noKey = loadConfig(
      { HZ_PROVIDER: "azure", HZ_MODEL: "my-deployment", HZ_BASE_URL: "https://res.openai.azure.com" },
      missingPath,
    );
    const provider = makeProvider(noKey);
    const events = await collect(provider, req());
    expect(events[0]).toMatchObject({ type: "error" });
    expect(JSON.stringify(events[0])).toContain("AZURE_OPENAI_API_KEY");
  });
});
