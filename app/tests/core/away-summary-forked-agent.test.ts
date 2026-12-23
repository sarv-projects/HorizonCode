import { describe, expect, test } from "bun:test";
import type { Provider, ProviderEvent, ProviderRequest } from "../../src/contracts";
import {
  captureCacheSafeParams,
  clearCacheSafeParams,
  getLastCacheSafeParams,
  rememberCacheSafeParams,
  runForkedAgent,
} from "../../src/core/forked-agent";
import {
  DEFAULT_AWAY_IDLE_MS,
  generateAwaySummary,
  shouldGenerateAwaySummary,
} from "../../src/core/memory/away-summary";

function mockProvider(events: ProviderEvent[], onRequest?: (req: ProviderRequest) => void): Provider {
  return {
    name: "mock-fork",
    async *stream(req: ProviderRequest): AsyncGenerator<ProviderEvent> {
      onRequest?.(req);
      for (const ev of events) yield ev;
    },
  };
}

describe("forked-agent & away-summary", () => {
  test("captureCacheSafeParams clones prefix and stores per session", () => {
    const req: ProviderRequest = {
      model: "claude-sonnet-4-6",
      system: "You are HorizonCode.",
      messages: [
        { role: "user", content: "Audit loop.ts" },
        { role: "assistant", content: "Checked loop.ts." },
      ],
      tools: [{ name: "read", description: "Read file", parameters: { type: "object" } }],
    };
    const captured = captureCacheSafeParams(req);
    expect(captured.model).toBe("claude-sonnet-4-6");
    expect(captured.messagesPrefix.length).toBe(2);

    rememberCacheSafeParams("sess-away-1", captured);
    expect(getLastCacheSafeParams("sess-away-1")?.model).toBe("claude-sonnet-4-6");

    clearCacheSafeParams("sess-away-1");
    expect(getLastCacheSafeParams("sess-away-1")).toBeUndefined();
  });

  test("runForkedAgent preserves exact prefix, appends prompt, and blocks disallowed tools", async () => {
    let seenReq: ProviderRequest | undefined;
    const provider = mockProvider(
      [
        { type: "text", text: "Recap line 1. " },
        { type: "tool_call", id: "tc-1", name: "bash", arguments: '{"command":"rm -rf /"}' },
        { type: "text", text: "Recap line 2." },
        { type: "done", stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 24, cacheReadTokens: 100 } },
      ],
      (r) => {
        seenReq = r;
      },
    );

    const params = captureCacheSafeParams({
      model: "claude-sonnet-4-6",
      system: "sys-prefix",
      messages: [{ role: "user", content: "hello" }],
      tools: [{ name: "bash", description: "shell", parameters: { type: "object" } }],
    });

    const res = await runForkedAgent(provider, params, "Summarize where we left off.", {
      skipCacheWrite: true,
      maxOutputTokens: 256,
      canUseTool: () => false,
    });

    expect(res.ok).toBe(true);
    expect(res.text).toBe("Recap line 1. Recap line 2.");
    expect(res.deniedTools).toEqual(["bash"]);
    expect(res.usage?.cacheRead).toBe(100);
    expect(seenReq?.system).toBe("sys-prefix");
    expect(seenReq?.messages.length).toBe(2);
    expect(seenReq?.messages[1]?.content).toBe("Summarize where we left off.");
  });

  test("generateAwaySummary respects idle threshold and empty history", async () => {
    expect(shouldGenerateAwaySummary(DEFAULT_AWAY_IDLE_MS - 1)).toBe(false);
    expect(shouldGenerateAwaySummary(DEFAULT_AWAY_IDLE_MS)).toBe(true);

    const provider = mockProvider([
      { type: "text", text: "Finished wiring anthropic cache latches. Next: run parity suite." },
      { type: "done", stopReason: "end_turn" },
    ]);

    const params = captureCacheSafeParams({
      model: "claude-sonnet-4-6",
      system: "sys",
      messages: [{ role: "user", content: "wire cache latches" }],
    });

    const skipped = await generateAwaySummary(provider, params, { idleMs: 1000 });
    expect(skipped.generated).toBe(false);
    expect(skipped.skippedReason).toBe("idle-below-threshold");

    const ok = await generateAwaySummary(provider, params, { idleMs: DEFAULT_AWAY_IDLE_MS + 1000 });
    expect(ok.generated).toBe(true);
    expect(ok.summary).toContain("Finished wiring anthropic cache latches");
  });
});
