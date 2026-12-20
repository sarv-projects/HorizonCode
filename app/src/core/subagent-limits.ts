/**
 * subagent-limits.ts — single source of truth for subagent step ceilings.
 *
 * Leaf module with zero imports so both `core/subagent.ts` and `tools/agent.ts`
 * share identical bounds without introducing a module initialization cycle.
 */

export const DEFAULT_SUBAGENT_STEPS = 12;
export const MAX_SUBAGENT_STEPS = 30;

/** Model turns a subagent may use: default 12, hard cap 30, never below 1. */
export function clampSteps(maxSteps?: number): number {
  const n =
    typeof maxSteps === "number" && Number.isFinite(maxSteps)
      ? Math.floor(maxSteps)
      : DEFAULT_SUBAGENT_STEPS;
  if (n < 1) return 1;
  return Math.min(n, MAX_SUBAGENT_STEPS);
}
