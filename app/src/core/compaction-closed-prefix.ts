/**
 * compaction-closed-prefix.ts — dangling tool-call boundary guard and
 * cache-friendly idle compaction / `@smol` keep-mark helpers.
 */

import type { ApiMessageLike } from "./api-normalize";

/** Lead time before prompt-cache TTL expiry to trigger idle compaction cleanly. */
export const IDLE_COMPACTION_CACHE_LEAD_MS = 5_000;

const KEEP_MARK_RE = /(?:^|\s)@(?:smol|keep)\b/i;

/** True when a user/system message carries an explicit `@smol` or `@keep` pin marker. */
export function hasKeepMark(text: string): boolean {
  return KEEP_MARK_RE.test(text);
}

/**
 * Given a desired split index `cutIndex` (messages `[0, cutIndex)` elided,
 * `[cutIndex, length)` kept), adjust `cutIndex` so the kept suffix NEVER starts
 * on an orphan `role: "tool"` / `tool_result` message whose originating
 * assistant `toolCalls` turn was elided.
 *
 * Returns a safe index `<= cutIndex` (at minimum 0) where the kept suffix has
 * zero dangling tool results.
 */
export function closedPrefixIndex(
  messages: readonly ApiMessageLike[],
  cutIndex: number,
): number {
  const n = messages.length;
  if (n === 0 || cutIndex <= 0) return 0;
  let idx = Math.min(Math.floor(cutIndex), n);

  const isToolResultMessage = (m: ApiMessageLike | undefined): boolean => {
    if (!m) return false;
    if (m.role === "tool") return true;
    if (m.role === "user" && Array.isArray(m.content)) {
      return m.content.some((b) => b && b.type === "tool_result");
    }
    return false;
  };

  // Walk backward while the first kept message is a tool result so its
  // preceding assistant tool-call turn stays attached to the kept suffix.
  while (idx > 0 && isToolResultMessage(messages[idx])) {
    idx -= 1;
  }

  // If we landed directly on an assistant message that requested tool calls,
  // also verify whether its own preceding user prompt should be preserved if
  // the caller wants user-first alternation; here we guarantee no split
  // between assistant toolCalls and their tool results.
  return idx;
}
