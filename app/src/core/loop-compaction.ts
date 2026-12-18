/**
 * loop-compaction.ts — extracted history trimming and task-pinning helpers from
 * loop.ts (runTurn compaction phase).
 */

import type { ChatMsg, ChatMsgContent } from "../contracts";
import {
  classifyCompactionOutcome,
  CompactionBreaker,
  isFutileCompaction,
  type CompactionDisposition,
  type CompactionOutcome,
  type CompactionOutcomeDecision,
  type FutileCompactCheckInput,
} from "./compaction-breaker";

export {
  classifyCompactionOutcome,
  isFutileCompaction,
  type CompactionDisposition,
  type CompactionOutcome,
  type CompactionOutcomeDecision,
  type FutileCompactCheckInput,
};

export const LOOP_HISTORY_LIMIT = 40;

function flattenContent(content: ChatMsgContent): string {
  if (typeof content === "string") return content;
  return content.map((p) => (p.type === "text" ? p.text : "")).join("\n");
}

/** Keep the newest messages, starting at a user turn so the replay stays valid. */
export function trimHistory(messages: ChatMsg[], limit = LOOP_HISTORY_LIMIT): ChatMsg[] {
  const list = Array.isArray(messages) ? messages : [];
  if (list.length <= limit) return list;
  const out = list.slice(-limit);
  while (out.length > 0 && out[0]?.role !== "user") out.shift();
  return out;
}

/** First non-empty user message text — pinned across compaction boundaries. */
export function pinnedTaskStatement(messages: ChatMsg[]): string | undefined {
  for (const m of messages) {
    if (m.role !== "user") continue;
    const text = flattenContent(m.content).trim();
    if (text !== "") return text;
  }
  return undefined;
}

export interface LoopCompactionGuardInput {
  breaker: CompactionBreaker;
  outcome?: CompactionOutcome;
  postCompactTokens?: number;
  thresholdTokens?: number;
  preCompactTokens?: number;
  reason?: string;
}

/**
 * Loop-level futile-compact guard: evaluates a compaction outcome (or
 * post-compact token count vs threshold) against `CompactionBreaker` and
 * returns the taxonomy decision (`resume`, `silent`, or `pause_auto_compaction`).
 */
export function guardPostCompactLoop(input: LoopCompactionGuardInput): CompactionOutcomeDecision {
  const { breaker, outcome, postCompactTokens, thresholdTokens, preCompactTokens, reason } = input;
  if (outcome !== undefined && outcome !== "compacted") {
    return breaker.recordOutcome(outcome, reason);
  }
  if (typeof postCompactTokens === "number" && typeof thresholdTokens === "number") {
    return breaker.evaluatePostCompact({
      postCompactTokens,
      thresholdTokens,
      ...(preCompactTokens !== undefined ? { preCompactTokens } : {}),
    });
  }
  return breaker.recordOutcome(outcome ?? "compacted", reason);
}
