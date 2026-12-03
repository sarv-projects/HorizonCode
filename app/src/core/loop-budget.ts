/**
 * loop-budget.ts — extracted budget countdown formatting, canonical exit-code
 * mapping, and failure-class classification from loop.ts (runTurn phase 1).
 */

import type { RunExit } from "../contracts";
import type { FailureClass } from "./postmortem";

export interface LoopBudgetCountdown {
  steps?: number;
  tokens?: number;
  wallMs?: number;
}

/** "Budget remaining: 12 steps, ~8m30s." — only the limited dimensions. */
export function budgetCountdownLine(countdown: LoopBudgetCountdown): string {
  const parts: string[] = [];
  if (countdown.steps !== undefined) parts.push(`${countdown.steps} step${countdown.steps === 1 ? "" : "s"}`);
  if (countdown.tokens !== undefined) parts.push(`${countdown.tokens.toLocaleString("en-US")} tokens`);
  if (countdown.wallMs !== undefined) {
    const seconds = Math.ceil(countdown.wallMs / 1000);
    const minutes = Math.floor(seconds / 60);
    parts.push(minutes > 0 ? `~${minutes}m${String(seconds % 60).padStart(2, "0")}s` : `~${seconds}s`);
  }
  return parts.length === 0 ? "" : `Budget remaining: ${parts.join(", ")}.`;
}

/** Canonical exit code for a run outcome (docs/14 §3.2). */
export function exitCodeFor(exit: RunExit | undefined): number {
  if (!exit) return 0;
  switch (exit.terminal) {
    case "succeeded":
      return 0;
    case "budget_exhausted":
    case "timeout":
      return 5;
    case "cancelled":
    case "interrupted":
      return 130;
    case "denied":
      return 4;
    case "unknown":
      return 3;
    default:
      return 1;
  }
}

export function classifyFailure(exit: RunExit): FailureClass {
  switch (exit.detail) {
    case "provider_error":
      return "provider_error";
    case "format_errors":
      return "format";
    case "steps":
    case "tokens":
    case "wall_clock":
      return "budget";
    case "tool_loop":
    case "consecutive_mistakes":
      return "unknown";
    default:
      return "unknown";
  }
}
