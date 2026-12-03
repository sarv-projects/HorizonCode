/**
 * loop-compaction.ts — extracted history trimming and task-pinning helpers from
 * loop.ts (runTurn compaction phase).
 */

import type { ChatMsg, ChatMsgContent } from "../contracts";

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
