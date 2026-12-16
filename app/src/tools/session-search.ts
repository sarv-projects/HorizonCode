/**
 * session-search.ts — workspace/folder-scoped session & same-session history search.
 *
 * Searches the active workspace's SQLite session store + FTS5 sidecar
 * (`<workspace>/.hz/state/hzcode.db` & `session_search.db`) and the current
 * session's full uncompacted transcript so the model can recall earlier
 * compacted turns or past workspace sessions without expanding the active
 * context window.
 */

import type { ChatMsg, SessionToolAccess, SessionToolSummary, Tool, ToolContext, ToolResult } from "../contracts";
import { textFromChatContent } from "../core/chat-content";
import { SessionStore } from "../core/session";
import { reindexSessionSearch, searchSessions as ftsSearchSessions } from "../core/session-search";

const MAX_LIMIT = 15;
const DEFAULT_LIMIT = 5;
const MAX_SNIPPET_CHARS = 480;
const MAX_OUTPUT_CHARS = 10_000;

interface TurnHit {
  turnIndex: number;
  role: ChatMsg["role"];
  snippet: string;
  score: number;
}

function truncateText(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, Math.max(0, max - 1))}…`;
}

function excerptAround(text: string, terms: readonly string[], max = MAX_SNIPPET_CHARS): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const lower = flat.toLowerCase();
  let bestIdx = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx >= 0 && (bestIdx < 0 || idx < bestIdx)) bestIdx = idx;
  }
  if (bestIdx < 0) return truncateText(flat, max);
  const start = Math.max(0, bestIdx - 80);
  const end = Math.min(flat.length, start + max);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}

function searchTurns(
  history: readonly ChatMsg[],
  query: string,
  opts: { includeAssistant: boolean; includeTools: boolean; limit: number },
): TurnHit[] {
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  if (terms.length === 0) return [];
  const hits: TurnHit[] = [];
  for (let i = 0; i < history.length; i += 1) {
    const msg = history[i];
    if (!msg) continue;
    if (msg.role === "assistant" && !opts.includeAssistant) continue;
    if (msg.role === "tool" && !opts.includeTools) continue;
    if (msg.role === "system") continue;
    const raw = textFromChatContent(msg.content);
    if (!raw || raw.trim() === "") continue;
    const lower = raw.toLowerCase();
    let matched = 0;
    let totalOccurrences = 0;
    for (const term of terms) {
      if (lower.includes(term)) {
        matched += 1;
        let pos = 0;
        while ((pos = lower.indexOf(term, pos)) !== -1) {
          totalOccurrences += 1;
          pos += term.length;
          if (totalOccurrences >= 20) break;
        }
      }
    }
    if (matched === 0) continue;
    const score = matched * 10 + Math.min(totalOccurrences, 10);
    hits.push({
      turnIndex: i,
      role: msg.role,
      snippet: excerptAround(raw, terms),
      score,
    });
  }
  hits.sort((a, b) => b.score - a.score || b.turnIndex - a.turnIndex);
  return hits.slice(0, opts.limit);
}

function withFallbackAccess<T>(ctx: ToolContext, fn: (access: SessionToolAccess) => T): T {
  if (ctx.sessionAccess) return fn(ctx.sessionAccess);
  const store = new SessionStore(ctx.workspace);
  try {
    const toSummary = (
      info: { id: string; title: string; created: string; updated: string },
      snippet?: string,
    ): SessionToolSummary => ({
      id: info.id,
      title: info.title,
      created: info.created,
      updated: info.updated,
      messageCount: store.messageCount(info.id),
      ...(snippet ? { snippet } : {}),
    });
    const access: SessionToolAccess = {
      getSession: (idOrPrefix) => {
        const res = store.resolveSession(idOrPrefix);
        return {
          ...(res.session ? { session: toSummary(res.session) } : {}),
          ...(res.ambiguous ? { ambiguous: res.ambiguous } : {}),
        };
      },
      listSessions: (limit = 20) =>
        store.listSessions(limit).map((s) => toSummary(s, store.lastUserPromptPreview(s.id) || undefined)),
      searchSessions: (query, limit = 20) => {
        const q = query.trim();
        if (q === "") {
          return store.listSessions(limit).map((s) => toSummary(s, store.lastUserPromptPreview(s.id) || undefined));
        }
        const mapHits = (): SessionToolSummary[] => {
          const hits = ftsSearchSessions(ctx.workspace, q, limit);
          const out: SessionToolSummary[] = [];
          for (const hit of hits) {
            const info = store.getSession(hit.sessionId);
            if (info) out.push(toSummary(info, hit.snippet || undefined));
          }
          return out;
        };
        let out = mapHits();
        if (out.length === 0) {
          reindexSessionSearch(ctx.workspace, store.listSessions(500), (id) => store.searchableText(id));
          out = mapHits();
        }
        return out;
      },
      history: (sessionId) => store.history(sessionId),
    };
    return fn(access);
  } finally {
    store.close();
  }
}

export const sessionSearchTool: Tool = {
  name: "session_search",
  description:
    "Search past sessions in the current workspace folder or earlier (including compacted) turns of the current session. Returns bounded snippets with session IDs and 0-based turn indices for follow-up via session_read.",
  parameters: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description:
          "Keywords to search for. Omit or leave empty to list recent sessions in this workspace folder.",
      },
      scope: {
        type: "string",
        enum: ["workspace", "current", "past"],
        description:
          "'workspace' (default): search current session turns + past sessions in this folder; 'current': search only the active session's full history (including compacted turns); 'past': search only other sessions in this folder.",
      },
      include_assistant: {
        type: "boolean",
        description: "Include assistant messages when searching turns (default true).",
      },
      include_tools: {
        type: "boolean",
        description: "Include tool output messages when searching current-session turns (default false).",
      },
      limit: {
        type: "number",
        description: `Maximum hits per section (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).`,
      },
    },
    required: [],
  },
  exposure: "deferred",
  searchInfo: {
    keywords: [
      "session",
      "sessions",
      "history",
      "recall",
      "past",
      "previous",
      "compacted",
      "earlier",
      "lookback",
      "transcript",
      "conversation",
    ],
  },
  concurrencyClass: "shared",

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    const scopeRaw = typeof args.scope === "string" ? args.scope.trim().toLowerCase() : "workspace";
    const scope: "workspace" | "current" | "past" =
      scopeRaw === "current" || scopeRaw === "past" ? scopeRaw : "workspace";
    const includeAssistant = args.include_assistant !== false;
    const includeTools = args.include_tools === true;
    const rawLimit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.floor(args.limit) : DEFAULT_LIMIT;
    const limit = Math.max(1, Math.min(MAX_LIMIT, rawLimit));

    return withFallbackAccess(ctx, (access) => {
      const lines: string[] = [];
      lines.push(`workspace: ${ctx.workspace}`);
      lines.push(`currentSession: ${ctx.sessionId}`);

      if (query === "") {
        const recent = access.listSessions(limit);
        if (recent.length === 0) {
          lines.push("sessions: none in this workspace");
        } else {
          lines.push(`recentSessions (${recent.length}):`);
          for (const s of recent) {
            const marker = s.id === ctx.sessionId ? " (current)" : "";
            const preview = s.snippet ? ` — ${truncateText(s.snippet, 160)}` : "";
            lines.push(
              `- ${s.id}${marker} | ${s.title || "(untitled)"} | msgs=${s.messageCount} | updated=${s.updated}${preview}`,
            );
          }
        }
        return { ok: true, output: lines.join("\n").slice(0, MAX_OUTPUT_CHARS) };
      }

      if (scope === "current" || scope === "workspace") {
        const fullHistory = access.history(ctx.sessionId);
        const inWindow = access.inWindowMessageCount?.();
        const compactedCount =
          typeof inWindow === "number" && fullHistory.length > inWindow ? fullHistory.length - inWindow : 0;
        const turnHits = searchTurns(fullHistory, query, { includeAssistant, includeTools, limit });
        lines.push(
          `currentSessionMatches (${turnHits.length} of ${fullHistory.length} total msgs${compactedCount > 0 ? `, ~${compactedCount} compacted` : ""}):`,
        );
        if (turnHits.length === 0) {
          lines.push("  (no matches in current session)");
        } else {
          for (const hit of turnHits) {
            const zone =
              compactedCount > 0 && hit.turnIndex < compactedCount ? "compacted" : "active";
            lines.push(`  - turn[${hit.turnIndex}] (${hit.role}, ${zone}): ${hit.snippet}`);
          }
        }
      }

      if (scope === "past" || scope === "workspace") {
        const sessionHits = access
          .searchSessions(query, limit + 1)
          .filter((s) => scope === "past" ? s.id !== ctx.sessionId : true)
          .slice(0, limit);
        lines.push(`workspaceSessionMatches (${sessionHits.length}):`);
        if (sessionHits.length === 0) {
          lines.push("  (no matching workspace sessions)");
        } else {
          for (const s of sessionHits) {
            const marker = s.id === ctx.sessionId ? " (current)" : "";
            const snippet = s.snippet ? ` — ${truncateText(s.snippet, MAX_SNIPPET_CHARS)}` : "";
            lines.push(
              `  - ${s.id}${marker} | ${s.title || "(untitled)"} | msgs=${s.messageCount} | updated=${s.updated}${snippet}`,
            );
          }
        }
      }

      const rawOut = lines.join("\n");
      const output =
        rawOut.length > MAX_OUTPUT_CHARS
          ? `${rawOut.slice(0, MAX_OUTPUT_CHARS - 24)}\n… [truncated to cap]`
          : rawOut;
      return { ok: true, output };
    });
  },
};
