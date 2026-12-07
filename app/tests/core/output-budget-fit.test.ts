/**
 * output-budget-fit.test.ts — Provider-anchored output token budget fitter unit tests.
 */
import { describe, expect, test } from "bun:test";
import {
  MESSAGE_FRAMING_TOKENS,
  OUTPUT_FIT_HEADWAY_TOKENS,
  countLocalMessageTokens,
  extractTrustworthyAnchorTokens,
  fitOutputTokensToContextWindow,
  type AnchoredChatMessage,
} from "../../src/core/output-budget-fit";

describe("output-budget-fit", () => {
  test("exports expected constants (16 framing, 64 headway)", () => {
    expect(MESSAGE_FRAMING_TOKENS).toBe(16);
    expect(OUTPUT_FIT_HEADWAY_TOKENS).toBe(64);
  });

  test("anchors on provider inputTokens + cacheReadTokens + cacheWriteTokens and counts only tail with +10% margin", () => {
    // 400 ASCII bytes -> 100 raw tokens -> Math.ceil(100 * 1.1) = 110 + 16 framing = 126 per tail message
    const tailMsg = { role: "user" as const, content: "a".repeat(400) };
    expect(countLocalMessageTokens(tailMsg)).toBe(126);

    const res = fitOutputTokensToContextWindow({
      contextWindowTokens: 100_000,
      requestedMaxOutputTokens: 8_192,
      minOutputTokens: 256,
      anchorUsage: {
        inputTokens: 10_000,
        cacheReadTokens: 70_000,
        cacheWriteTokens: 15_000,
      },
      tailMessages: [tailMsg, { role: "tool", content: "b".repeat(400) }],
    });

    // Anchor = 95,000; tail = 2 * 126 = 252; estimatedInput = 95,252
    // available = 100,000 - 95,252 - 64 = 4,684 -> clamps requested 8,192 down to 4,684
    expect(res.usedProviderAnchor).toBe(true);
    expect(res.anchorTokens).toBe(95_000);
    expect(res.tailTokens).toBe(252);
    expect(res.tailMessageCount).toBe(2);
    expect(res.estimatedInputTokens).toBe(95_252);
    expect(res.availableTokens).toBe(4_684);
    expect(res.maxOutputTokens).toBe(4_684);
    expect(res.clamped).toBe(true);
    expect(res.overflow).toBe(false);
  });

  test("picks newest trustworthy provider usage from messages and skips aborted/untrustworthy turns", () => {
    const messages: AnchoredChatMessage[] = [
      { role: "user", content: "turn 1" },
      {
        role: "assistant",
        content: "answer 1",
        stopReason: "end",
        usage: { inputTokens: 1_000, cacheReadInputTokens: 4_000, cacheCreationInputTokens: 500, outputTokens: 200 },
      },
      { role: "user", content: "turn 2" },
      {
        role: "assistant",
        content: "partial aborted",
        stopReason: "abort",
        usage: { inputTokens: 999_999 }, // untrustworthy because stopReason === "abort"
      },
      { role: "user", content: "x".repeat(40) }, // 10 raw -> ceil(11) + 16 = 27
    ];

    const res = fitOutputTokensToContextWindow({
      contextWindowTokens: 20_000,
      requestedMaxOutputTokens: 4_096,
      messages,
    });

    // Should anchor on message index 1 (5,500 + 200 output = 5,700), NOT index 3 (aborted)
    expect(res.usedProviderAnchor).toBe(true);
    expect(res.anchorTokens).toBe(5_700);
    expect(res.tailMessageCount).toBe(3); // messages[2], messages[3], messages[4]
    expect(res.maxOutputTokens).toBe(4_096);
    expect(res.clamped).toBe(false);
    expect(res.overflow).toBe(false);
  });

  test("falls back to full local estimation when no trustworthy provider anchor exists", () => {
    expect(extractTrustworthyAnchorTokens({ inputTokens: 0 })).toBeNull();
    expect(extractTrustworthyAnchorTokens({ inputTokens: 500, trustworthy: false })).toBeNull();

    const res = fitOutputTokensToContextWindow({
      contextWindowTokens: 10_000,
      requestedMaxOutputTokens: 4_096,
      system: "s".repeat(400), // 100 raw -> 110
      toolsJson: "t".repeat(400), // 100 raw -> 110
      messages: [{ role: "user", content: "u".repeat(400) }], // 110 + 16 = 126
    });

    expect(res.usedProviderAnchor).toBe(false);
    expect(res.anchorTokens).toBe(0);
    expect(res.tailTokens).toBe(110 + 110 + 126);
    expect(res.estimatedInputTokens).toBe(346);
    expect(res.availableTokens).toBe(10_000 - 346 - 64);
    expect(res.maxOutputTokens).toBe(4_096);
    expect(res.overflow).toBe(false);
  });

  test("flags overflow: true when prompt exceeds context window and clamps to minOutputTokens", () => {
    const res = fitOutputTokensToContextWindow({
      contextWindowTokens: 32_000,
      requestedMaxOutputTokens: 4_096,
      minOutputTokens: 256,
      anchorUsage: {
        inputTokens: 31_950,
        cacheReadTokens: 200,
      },
      tailMessages: [{ role: "user", content: "overflow!" }],
    });

    expect(res.overflow).toBe(true);
    expect(res.availableTokens).toBe(0);
    expect(res.maxOutputTokens).toBe(256);
    expect(res.clamped).toBe(true);
  });
});
