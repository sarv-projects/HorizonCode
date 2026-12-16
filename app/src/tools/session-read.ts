/**
 * session-read.ts — bounded paginated lookback over the current session
 * (including compacted earlier turns) or any past session in the active
 * workspace folder. Keeps the active context window strictly bounded by
 * capping messages per call and total returned bytes.
 */

import type { SessionToolAccess, SessionToolSummary, Tool, ToolContext, ToolResult } from "../contracts";
import { textFromChatContent } from "../core/chat-content";
import { SessionStore } from "../core/session";

const DEFAULT_LIMIT = 6;
const MAX_LIMIT = 20;
const DEFAULT_MAX_CHARS_PER_MSG = 1_200;
const MAX_CHARS_PER_MSG = 4_000;
const MAX_TOTAL_OUTPUT_CHARS = 12_000;

function withFallbackAccess<T>(ctx: ToolContext, fn: (access: SessionToolAccess) => T): T {
  if (ctx.sessionAccess) return fn(ctx.sessionAccess);
  const store = new SessionStore(ctx.workspace);
  try {
    const toSummary = (info: { id: string; title: string; created: string; updated: string }): SessionToolSummary => ({
      id: info.id,
      title: info.title,
      created: info.created,
      updated: info.updated,
      messageCount: store.messageCount(info.id),
    });
    const access: SessionToolAccess = {
      getSession: (idOrPrefix) => {
        const res = store.resolveSession(idOrPrefix);
        return {
          ...(res.session ? { session: toSummary(res.session) } : {}),
          ...(res.ambiguous ? { ambiguous: res.ambiguous } : {}),
        };
      },
      listSessions: (limit = 20) => store.listSessions(limit).map(toSummary),
      searchSessions: () => [],
      history: (sessionId) => store.history(sessionId),
    };
    return fn(access);
  } finally {
    store.close();
  }
}

export const sessionReadTool: Tool = {
  name: "session_read",
  description:
    "Read a bounded slice of turns from the current session (including compacted earlier turns) or another session in the active workspace folder by session ID or prefix.",
  parameters: {
    type: "object",
    properties: {
      session_id: {
        type: "string",
        description: "Target session ID or prefix in this workspace. Omit to read the current session.",
      },
      from_turn: {
        type: "number",
        description:
          "0-based starting message index. Negative values count from the end (e.g. -6 reads the last 6 messages). Defaults to 0.",
      },
      limit: {
        type: "number",
        description: `Maximum messages to return (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).`,
      },
      include_tools: {
        type: "boolean",
        description: "Include tool-result messages in the slice (default false; user & assistant turns only).",
      },
      max_chars_per_message: {
        type: "number",
        description: `Per-message character cap (default ${DEFAULT_MAX_CHARS_PER_MSG}, max ${MAX_CHARS_PER_MSG}).`,
      },
    },
    required: [],
  },
  exposure: "deferred",
  searchInfo: {
    keywords: [
      "session",
      "read",
      "history",
      "transcript",
      "compacted",
      "lookback",
      "earlier",
      "turns",
      "past",
      "recall",
    ],
  },
  concurrencyClass: "shared",

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const requestedId = typeof args.session_id === "string" ? args.session_id.trim() : "";
    const targetRef = requestedId === "" ? ctx.sessionId : requestedId;
    const rawLimit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.floor(args.limit) : DEFAULT_LIMIT;
    const limit = Math.max(1, Math.min(MAX_LIMIT, rawLimit));
    const includeTools = args.include_tools === true;
    const rawPerMsg =
      typeof args.max_chars_per_message === "number" && Number.isFinite(args.max_chars_per_message)
        ? Math.floor(args.max_chars_per_message)
        : DEFAULT_MAX_CHARS_PER_MSG;
    const maxCharsPerMsg = Math.max(100, Math.min(MAX_CHARS_PER_MSG, rawPerMsg));

    return withFallbackAccess(ctx, (access) => {
      const resolved = access.getSession(targetRef);
      if (resolved.ambiguous && resolved.ambiguous.length > 1) {
        const msg = `ambiguous session prefix ${JSON.stringify(targetRef)}: matches ${resolved.ambiguous.join(", ")}`;
        return { ok: false, output: msg, error: msg };
      }
      if (!resolved.session) {
        const msg = `no session ${JSON.stringify(targetRef)} in workspace ${ctx.workspace}`;
        return { ok: false, output: msg, error: msg };
      }

      const info = resolved.session;
      const all = access.history(info.id);
      const indexed = all
        .map((msg, turnIndex) => ({ msg, turnIndex }))
        .filter(({ msg }) => {
          if (msg.role === "system") return false;
          if (msg.role === "tool" && !includeTools) return false;
          return true;
        });

      const total = all.length;
      const inWindow = info.id === ctx.sessionId ? access.inWindowMessageCount?.() : undefined;
      const compactedBefore =
        typeof inWindow === "number" && total > inWindow ? total - inWindow : 0;

      const rawFrom =
        typeof args.from_turn === "number" && Number.isFinite(args.from_turn)
          ? Math.floor(args.from_turn)
          : 0;
      const startTurn = rawFrom < 0 ? Math.max(0, total + rawFrom) : Math.min(rawFrom, total);

      const slice = indexed.filter((item) => item.turnIndex >= startTurn).slice(0, limit);
      const header = [
        `session: ${info.id}${info.id === ctx.sessionId ? " (current)" : ""}`,
        `title: ${info.title || "(untitled)"}`,
        `updated: ${info.updated}`,
        `totalMessages: ${total}${compactedBefore > 0 ? ` (~${compactedBefore} compacted before active window)` : ""}`,
        `showing: ${slice.length} message(s) starting at turnIndex >= ${startTurn}`,
      ];

      const lines: string[] = [...header, ""];
      let usedChars = lines.join("\n").length;
      let truncatedByBudget = false;
      let lastShownTurn = startTurn - 1;

      for (const { msg, turnIndex } of slice) {
        const rawText = textFromChatContent(msg.content).trim();
        const body =
          rawText.length > maxCharsPerMsg
            ? `${rawText.slice(0, maxCharsPerMsg - 1)}… [truncated ${rawText.length - maxCharsPerMsg} chars]`
            : rawText || (msg.toolCalls && msg.toolCalls.length > 0 ? `[toolCalls: ${msg.toolCalls.map((c) => c.name).join(", ")}]` : "(empty)");
        const zone =
          info.id === ctx.sessionId && compactedBefore > 0
            ? turnIndex < compactedBefore
              ? ", compacted"
              : ", active"
            : "";
        const entry = `[turn ${turnIndex} | ${msg.role}${msg.toolName ? `:${msg.toolName}` : ""}${zone}]\n${body}\n`;
        if (usedChars + entry.length > MAX_TOTAL_OUTPUT_CHARS) {
          truncatedByBudget = true;
          break;
        }
        lines.push(entry);
        usedChars += entry.length;
        lastShownTurn = turnIndex;
      }

      if (slice.length === 0) {
        lines.push("(no messages in requested range)");
      } else if (truncatedByBudget || lastShownTurn + 1 < total) {
        lines.push(
          `next: call session_read with from_turn=${lastShownTurn + 1} to continue (bounded to ${MAX_TOTAL_OUTPUT_CHARS} chars/call).`,
        );
      }

      return { ok: true, output: lines.join("\n") };
    });
  },
};
