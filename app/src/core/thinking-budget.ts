/**
 * thinking-budget.ts — bounded thinking-token cap (course/clawspring HorizonCode implementation).
 *
 * Pure per-turn accumulator: each `add(text)` estimates tokens (bytes/4, the
 * repo-wide convention) and admits up to a cap. The first delta that crosses
 * the cap is clamped to the remaining budget and flagged; further deltas are
 * refused with a typed reason. No IO, no authority — the caller decides how to
 * surface the notice (nudge / continue / end).
 */

export interface AddResult {
  admitted: boolean;
  clamped?: boolean;
  reason?: string;
}

export type ThinkingEffortLevel = "off" | "low" | "medium" | "high" | "max" | (string & {});

export interface ThinkingBudgetBreachResult {
  previousEffort: ThinkingEffortLevel;
  forcedOff: true;
  nudgeMessage: string;
  shouldAbort: true;
}

export interface ThinkingBudget {
  add(text: string): AddResult;
  usedTokens(): number;
  remainingTokens(): number;
  estimate(text: string): number;
  /** Synchronously latch thinking off on budget breach, capturing `previousEffort`. */
  breachAndForceOff(currentEffort: ThinkingEffortLevel): ThinkingBudgetBreachResult;
  /** True while the synchronous `forcedOff` latch is engaged. */
  isForcedOff(): boolean;
  /** Effort level captured when `breachAndForceOff` engaged, or undefined if unlatched. */
  previousEffort(): ThinkingEffortLevel | undefined;
  /** Clears the `forcedOff` latch and per-turn token counters on the next user turn. */
  resetOnUserTurn(): { restoredEffort?: ThinkingEffortLevel };
}

export interface ThinkingBudgetOptions {
  capTokens: number;
}

export function createThinkingBudget(opts: ThinkingBudgetOptions): ThinkingBudget {
  const cap = Math.floor(opts.capTokens);
  if (!Number.isFinite(cap) || cap <= 0) {
    throw new Error("HZ_PRECONDITION_FAILED: thinking budget cap must be positive");
  }
  const encoder = new TextEncoder();
  const estimate = (s: string): number => Math.floor(encoder.encode(s).length / 4);
  let totalBytes = 0;
  let used = 0;
  let exhausted = false;
  let forcedOff = false;
  let capturedPreviousEffort: ThinkingEffortLevel | undefined;

  return {
    estimate,
    add(text: string): AddResult {
      if (forcedOff) {
        return { admitted: false, reason: "thinking forced off after budget breach" };
      }
      if (exhausted) return { admitted: false, reason: "thinking token budget exhausted" };
      const chunkBytes = encoder.encode(text).length;
      const nextTotalBytes = totalBytes + chunkBytes;
      const nextUsed = Math.floor(nextTotalBytes / 4);
      if (nextUsed <= cap) {
        totalBytes = nextTotalBytes;
        used = nextUsed;
        if (used === cap) exhausted = true;
        return { admitted: true };
      }
      // Crossing delta: admit the remaining room, clamped, and mark exhausted.
      const room = Math.max(0, cap - used);
      totalBytes = cap * 4;
      used = cap;
      exhausted = true;
      return { admitted: true, clamped: true, reason: room === 0 ? "thinking token budget exhausted" : undefined };
    },
    usedTokens: () => used,
    remainingTokens: () => Math.max(0, cap - used),
    breachAndForceOff(currentEffort: ThinkingEffortLevel): ThinkingBudgetBreachResult {
      if (!forcedOff) {
        capturedPreviousEffort = currentEffort;
      }
      forcedOff = true;
      exhausted = true;
      const prev = capturedPreviousEffort ?? currentEffort;
      const nudgeMessage =
        `Thinking budget (${cap} tokens) breached; thinking has been forced off (was "${prev}"). ` +
        `Proceed directly to the response or tool call without further extended thinking.`;
      return {
        previousEffort: prev,
        forcedOff: true,
        nudgeMessage,
        shouldAbort: true,
      };
    },
    isForcedOff: () => forcedOff,
    previousEffort: () => capturedPreviousEffort,
    resetOnUserTurn(): { restoredEffort?: ThinkingEffortLevel } {
      const restoredEffort = capturedPreviousEffort;
      forcedOff = false;
      capturedPreviousEffort = undefined;
      totalBytes = 0;
      used = 0;
      exhausted = false;
      return restoredEffort !== undefined ? { restoredEffort } : {};
    },
  };
}
