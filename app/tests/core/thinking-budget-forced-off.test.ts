/**
 * thinking-budget-forced-off.test.ts — Synchronous forcedOff latch on thinking-budget breach.
 */
import { describe, expect, test } from "bun:test";
import { createThinkingBudget } from "../../src/core/thinking-budget";

describe("thinking-budget synchronous forcedOff latch", () => {
  test("breachAndForceOff synchronously latches forcedOff, captures previousEffort, and refuses further thinking", () => {
    const budget = createThinkingBudget({ capTokens: 20 });
    expect(budget.isForcedOff()).toBe(false);
    expect(budget.previousEffort()).toBeUndefined();

    const breach = budget.breachAndForceOff("high");
    expect(breach.previousEffort).toBe("high");
    expect(breach.forcedOff).toBe(true);
    expect(breach.shouldAbort).toBe(true);
    expect(breach.nudgeMessage).toContain("20 tokens");
    expect(breach.nudgeMessage).toContain("high");

    expect(budget.isForcedOff()).toBe(true);
    expect(budget.previousEffort()).toBe("high");

    // Subsequent deltas are refused while latched
    const denied = budget.add("more thinking");
    expect(denied.admitted).toBe(false);
    expect(denied.reason).toMatch(/forced off/i);

    // Repeated breach calls preserve the original previousEffort instead of overwriting with "off"
    const secondBreach = budget.breachAndForceOff("off");
    expect(secondBreach.previousEffort).toBe("high");
    expect(budget.previousEffort()).toBe("high");
  });

  test("resetOnUserTurn clears forcedOff latch, returns restoredEffort, and resets token counters", () => {
    const budget = createThinkingBudget({ capTokens: 10 });
    budget.add("a".repeat(20)); // 5 tokens
    budget.breachAndForceOff("medium");
    expect(budget.isForcedOff()).toBe(true);

    const reset = budget.resetOnUserTurn();
    expect(reset.restoredEffort).toBe("medium");
    expect(budget.isForcedOff()).toBe(false);
    expect(budget.previousEffort()).toBeUndefined();
    expect(budget.usedTokens()).toBe(0);
    expect(budget.remainingTokens()).toBe(10);

    // Next user turn can admit thinking again
    expect(budget.add("abcd").admitted).toBe(true);
    expect(budget.usedTokens()).toBe(1);
  });
});
