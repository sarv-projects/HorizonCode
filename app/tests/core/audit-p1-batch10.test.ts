import { describe, expect, test } from "bun:test";
import { clearMcpTools, mcpToolSpecsForProvider, registerMcpTools } from "../../src/core/mcp/registry";
import { createAnthropicProvider } from "../../src/core/providers/anthropic";
import { extractRetryHintMs } from "../../src/core/providers/retry";
import type { ProviderEvent } from "../../src/contracts";

function anthropicSse(text: string): Response {
  const encoder = new TextEncoder();
  const payload = [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 5 } } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ].join("");
  return new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode(payload));
        c.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

describe("Audit P1 Batch 10: MCP provider schema quarantine, Anthropic rejected-beta retry, and Google RPC retry hint", () => {
  test("mcpToolSpecsForProvider sanitizes schemas for google/vertex and preserves untrusted fencing", () => {
    clearMcpTools("demo-srv");
    try {
      registerMcpTools("demo-srv", [
        {
          name: "search_docs",
          description: "Search docs",
          inputSchema: {
            $schema: "draft-2020-12",
            type: "object",
            additionalProperties: false,
            properties: {
              mode: { const: "fast", description: "Search mode" },
            },
          },
        },
      ]);
      const res = mcpToolSpecsForProvider("google");
      const spec = res.accepted.find((s) => s.name === "mcp__demo-srv__search_docs");
      expect(spec).toBeDefined();
      const params = spec!.parameters as Record<string, unknown>;
      expect(params.$schema).toBeUndefined();
      expect(params.additionalProperties).toBeUndefined();
      const modeProp = (params.properties as Record<string, Record<string, unknown>>).mode!;
      expect(modeProp.enum).toEqual(["fast"]);
      expect(String(modeProp.description)).toContain("[untrusted-mcp-schema]");
    } finally {
      clearMcpTools("demo-srv");
    }
  });

  test("Anthropic provider strips rejected anthropic-beta flag on 400 and caches it for subsequent requests", async () => {
    const origFetch = globalThis.fetch;
    const seenBetaHeaders: Array<string | undefined> = [];
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const beta = headers["anthropic-beta"];
      seenBetaHeaders.push(beta);
      if (beta && beta.includes("bad-beta-2099-01-01")) {
        return new Response(
          JSON.stringify({ error: { type: "invalid_request_error", message: "Unexpected anthropic-beta flag: bad-beta-2099-01-01" } }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      return anthropicSse("recovered without bad beta");
    }) as unknown as typeof fetch;

    try {
      const provider = createAnthropicProvider({
        apiKey: "test-key",
        baseUrl: ["https", "api.anthropic.invalid"].join("://"),
        headers: { "anthropic-beta": "bad-beta-2099-01-01,good-beta-2025-01-01" },
        retry: { maxAttempts: 1 },
      });

      const events1: ProviderEvent[] = [];
      for await (const ev of provider.stream({
        model: "claude-sonnet-4-5",
        messages: [{ role: "user", content: "hi" }],
        signal: new AbortController().signal,
      })) {
        events1.push(ev);
      }
      expect(events1.some((e) => e.type === "text" && e.text === "recovered without bad beta")).toBe(true);
      expect(seenBetaHeaders).toEqual(["bad-beta-2099-01-01,good-beta-2025-01-01", "good-beta-2025-01-01"]);

      // Second request should immediately omit the cached rejected beta without hitting 400
      const events2: ProviderEvent[] = [];
      for await (const ev of provider.stream({
        model: "claude-sonnet-4-5",
        messages: [{ role: "user", content: "again" }],
        signal: new AbortController().signal,
      })) {
        events2.push(ev);
      }
      expect(events2.some((e) => e.type === "text" && e.text === "recovered without bad beta")).toBe(true);
      expect(seenBetaHeaders).toHaveLength(3);
      expect(seenBetaHeaders[2]).toBe("good-beta-2025-01-01");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("extractRetryHintMs parses structured google.rpc.RetryInfo payloads", () => {
    const body = JSON.stringify({
      error: {
        code: 429,
        details: [{ "@type": "google.rpc.RetryInfo", retryDelay: "7.25s" }],
      },
    });
    expect(extractRetryHintMs(body)).toBe(7250);
  });
});
