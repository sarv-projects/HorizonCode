import { describe, expect, test } from "bun:test";
import { normalizeMessagesForAPI } from "../../src/core/api-normalize";
import { createAnthropicProvider } from "../../src/core/providers/anthropic";
import { formatBoundedOutput } from "../../src/core/output-budget";

describe("Audit P1 Batch 13: live wire-sanitize, api-normalize tool-ID repair, and output-budget streaming export", () => {
  test("normalizeMessagesForAPI deduplicates tool call IDs and repairs orphan tool results live", () => {
    const msgs = [
      { role: "user", content: "start" },
      { role: "tool", toolCallId: "orphan-1", content: "stray output" },
      { role: "assistant", content: "", toolCalls: [{ id: "tc-1", name: "read", arguments: "{}" }] },
      { role: "tool", toolCallId: "tc-1", content: "first" },
      { role: "assistant", content: "", toolCalls: [{ id: "tc-1", name: "read", arguments: "{}" }] },
      { role: "tool", toolCallId: "tc-1", content: "second" },
    ];
    const normalized = normalizeMessagesForAPI(msgs, { mergeConsecutiveUsers: false });
    expect(normalized[1]?.role).toBe("user");
    const secondCall = normalized.find(
      (m) => m.role === "assistant" && m.toolCalls?.[0]?.id !== "tc-1",
    );
    expect(secondCall?.toolCalls?.[0]?.id).toBe("tc-1__dup2");
    const matchingResult = normalized.find((m) => m.role === "tool" && m.toolCallId === "tc-1__dup2");
    expect(matchingResult?.content).toBe("second");
  });

  test("Anthropic provider sanitizes lone UTF-16 surrogates in request JSON via toWellFormedDeep", async () => {
    const origFetch = globalThis.fetch;
    let capturedBody = "";
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      capturedBody = String(init?.body ?? "");
      return new Response("event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;

    try {
      const provider = createAnthropicProvider({
        apiKey: "test-key",
        baseUrl: ["https", "api.anthropic.invalid"].join("://"),
        retry: { attempts: 1 },
      });
      const broken = `hello \uD800 world`;
      for await (const _ev of provider.stream({
        model: "claude-sonnet-4-5",
        messages: [{ role: "user", content: broken }],
        signal: new AbortController().signal,
      })) {
        // drain
      }
      expect(capturedBody).not.toContain("\\ud800");
      expect(capturedBody).toContain("\uFFFD");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("output-budget re-exports formatBoundedOutput cleanly", () => {
    const res = formatBoundedOutput("line 1\nline 2\n", 120);
    expect(res.text).toContain("line 1");
    expect(res.droppedBytes).toBe(0);
  });
});
