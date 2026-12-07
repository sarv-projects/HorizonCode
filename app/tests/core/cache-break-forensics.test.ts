/**
 * cache-break-forensics.test.ts — 12-signal prompt-cache break forensics unit tests.
 */
import { describe, expect, test } from "bun:test";
import type { ChatMsg, ToolSpec } from "../../src/contracts";
import {
  CACHE_TTL_1H_MS,
  CACHE_TTL_5M_MS,
  PromptCacheForensics,
  type PromptForensicsRequest,
} from "../../src/core/providers/cache-break-forensics";

const BASE_TOOLS: ToolSpec[] = [
  { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } },
  { name: "shell", description: "Run shell command", parameters: { type: "object", properties: { cmd: { type: "string" } } } },
];

const BASE_MESSAGES: ChatMsg[] = [
  { role: "user", content: "Inspect the repository layout." },
  { role: "assistant", content: "I will check the directory tree." },
];

function baseReq(overrides: Partial<PromptForensicsRequest> = {}): PromptForensicsRequest {
  return {
    model: "claude-sonnet-4-5",
    system: "You are HorizonCode.",
    tools: BASE_TOOLS,
    messages: BASE_MESSAGES,
    cacheControl: { breakpoints: ["system", "tools", "msg:1"] },
    effort: "medium",
    thinkingBudget: 4096,
    betas: ["prompt-caching-2024-07-31"],
    extraBody: { temperature: 0 },
    ...overrides,
  };
}

describe("PromptCacheForensics (12-signal)", () => {
  test("baseline returns null and normal append without cache drop returns null without computing lazy toolHashes", () => {
    const forensics = new PromptCacheForensics();
    forensics.recordPromptState(baseReq());
    expect(forensics.checkResponseForCacheBreak({ cacheReadInputTokens: 50_000 }, 1_000)).toBeNull();
    expect(forensics.hasComputedToolHashes()).toBe(false);

    forensics.recordPromptState(
      baseReq({
        messages: [...BASE_MESSAGES, { role: "user", content: "Now run tests." }],
      }),
    );
    expect(forensics.checkResponseForCacheBreak({ cacheReadInputTokens: 49_500 }, 10_000)).toBeNull();
    expect(forensics.hasComputedToolHashes()).toBe(false);
  });

  test("threshold gating requires BOTH >5% drop AND >=2000 dropped tokens", () => {
    const forensics = new PromptCacheForensics();

    // Case A: > 5% drop (50%), but < 2000 tokens (1000 dropped) -> no report
    forensics.recordPromptState(baseReq());
    forensics.checkResponseForCacheBreak({ cacheReadInputTokens: 2_000 }, 1_000);
    forensics.recordPromptState(baseReq({ system: "Changed" }));
    expect(forensics.checkResponseForCacheBreak({ cacheReadInputTokens: 1_000 }, 2_000)).toBeNull();

    // Case B: >= 2000 tokens dropped (3000), but <= 5% (3000 / 100000 = 3%) -> no report
    forensics.reset();
    forensics.recordPromptState(baseReq());
    forensics.checkResponseForCacheBreak({ cacheReadInputTokens: 100_000 }, 1_000);
    forensics.recordPromptState(baseReq({ system: "Changed" }));
    expect(forensics.checkResponseForCacheBreak({ cacheReadInputTokens: 97_000 }, 2_000)).toBeNull();

    // Case C: > 5% (10%) AND >= 2000 tokens (5000) -> triggers report
    forensics.reset();
    forensics.recordPromptState(baseReq());
    forensics.checkResponseForCacheBreak({ cacheReadInputTokens: 50_000 }, 1_000);
    forensics.recordPromptState(baseReq({ system: "Changed" }));
    const report = forensics.checkResponseForCacheBreak({ cacheReadInputTokens: 45_000 }, 2_000);
    expect(report).not.toBeNull();
    expect(report!.cacheReadDropTokens).toBe(5_000);
    expect(report!.cacheReadDropPct).toBeCloseTo(0.1, 6);
    expect(report!.changedSignals).toContain("systemHash");
  });

  test("pinpoints exact drifted, added, and removed tools via lazy toolHashes", () => {
    const forensics = new PromptCacheForensics();
    forensics.recordPromptState(baseReq());
    forensics.checkResponseForCacheBreak({ cacheReadInputTokens: 40_000 }, 1_000);

    const driftedTools: ToolSpec[] = [
      { ...BASE_TOOLS[0]!, description: "Read a file with line range" }, // modified
      { name: "grep", description: "Search files", parameters: { type: "object" } }, // added (shell removed)
    ];
    forensics.recordPromptState(baseReq({ tools: driftedTools }));
    const report = forensics.checkResponseForCacheBreak({ cacheReadInputTokens: 10_000 }, 5_000);

    expect(report).not.toBeNull();
    expect(report!.changedSignals).toContain("toolsHash");
    expect(report!.changedSignals).toContain("toolHashes");
    expect(report!.modifiedTools).toEqual(["read"]);
    expect(report!.addedTools).toEqual(["grep"]);
    expect(report!.removedTools).toEqual(["shell"]);
    expect(report!.changedTools).toEqual(["grep", "read", "shell"]);
    expect(forensics.hasComputedToolHashes()).toBe(true);
  });

  test("detects cacheControlHash, messagesPrefixHash, model, effort, thinkingBudget, betasHash, extraBodyHash", () => {
    const cases: Array<{ label: string; override: Partial<PromptForensicsRequest>; expectedSignal: string }> = [
      { label: "cacheControl", override: { cacheControl: { breakpoints: ["system"] } }, expectedSignal: "cacheControlHash" },
      {
        label: "messagesPrefix mutated",
        override: { messages: [{ role: "user", content: "MUTATED" }, BASE_MESSAGES[1]!] },
        expectedSignal: "messagesPrefixHash",
      },
      {
        label: "messagesPrefix truncated",
        override: { messages: [BASE_MESSAGES[0]!] },
        expectedSignal: "messagesPrefixHash",
      },
      { label: "model", override: { model: "claude-opus-4-5" }, expectedSignal: "model" },
      { label: "effort", override: { effort: "high" }, expectedSignal: "effort" },
      { label: "thinkingBudget", override: { thinkingBudget: 16384 }, expectedSignal: "thinkingBudget" },
      { label: "betas", override: { betas: ["prompt-caching-2024-07-31", "interleaved-thinking"] }, expectedSignal: "betasHash" },
      { label: "extraBody", override: { extraBody: { temperature: 0.2 } }, expectedSignal: "extraBodyHash" },
    ];

    for (const c of cases) {
      const forensics = new PromptCacheForensics();
      forensics.recordPromptState(baseReq());
      forensics.checkResponseForCacheBreak({ cacheReadInputTokens: 30_000 }, 1_000);

      forensics.recordPromptState(baseReq(c.override));
      const report = forensics.checkResponseForCacheBreak({ cacheReadInputTokens: 5_000 }, 2_000);
      expect(report, `case: ${c.label}`).not.toBeNull();
      expect(report!.changedSignals, `case: ${c.label}`).toEqual([c.expectedSignal]);
      expect(report!.serverEviction).toBe(false);
      expect(report!.ttlExpired).toBe(false);
    }
  });

  test("detects ttlExpired for 5m and 1h tiers and serverEviction when no client diff within TTL", () => {
    // 5m TTL expired
    const f5m = new PromptCacheForensics({ ttlTier: "5m" });
    f5m.recordPromptState(baseReq());
    f5m.checkResponseForCacheBreak({ cacheReadInputTokens: 40_000 }, 0);
    f5m.recordPromptState(baseReq());
    const expiredReport = f5m.checkResponseForCacheBreak({ cacheReadInputTokens: 0 }, CACHE_TTL_5M_MS + 1);
    expect(expiredReport).not.toBeNull();
    expect(expiredReport!.ttlExpired).toBe(true);
    expect(expiredReport!.serverEviction).toBe(false);
    expect(expiredReport!.changedSignals).toEqual(["ttlExpired"]);

    // 1h TTL still valid -> serverEviction
    const f1h = new PromptCacheForensics({ ttlTier: "1h" });
    f1h.recordPromptState(baseReq());
    f1h.checkResponseForCacheBreak({ cacheReadInputTokens: 40_000 }, 0);
    f1h.recordPromptState(baseReq());
    const evictionReport = f1h.checkResponseForCacheBreak({ cacheReadInputTokens: 0 }, CACHE_TTL_5M_MS + 10_000);
    expect(evictionReport).not.toBeNull();
    expect(evictionReport!.ttlExpired).toBe(false);
    expect(evictionReport!.serverEviction).toBe(true);
    expect(evictionReport!.changedSignals).toEqual(["serverEviction"]);

    // 1h TTL expired after 1 hour
    f1h.reset();
    f1h.recordPromptState(baseReq());
    f1h.checkResponseForCacheBreak({ cacheReadInputTokens: 40_000 }, 0);
    f1h.recordPromptState(baseReq());
    const expired1h = f1h.checkResponseForCacheBreak({ cacheReadInputTokens: 0 }, CACHE_TTL_1H_MS + 5);
    expect(expired1h!.ttlExpired).toBe(true);
    expect(expired1h!.changedSignals).toEqual(["ttlExpired"]);
  });
});
