/**
 * local-handoff.ts — zero-LLM deterministic local session handoff builder
 * (Pass 40). Produces a compact Markdown handoff brief from transcript messages
 * without spending a model call.
 */

import type { ChatMsg } from "../contracts";
import { textFromChatContent } from "./chat-content";
import { maskSecrets } from "./compaction";

export interface LocalHandoffOptions {
  maxChars?: number;
  recentTurns?: number;
  workspace?: string;
}

const DEFAULT_MAX_CHARS = 8_000;
const DEFAULT_RECENT_TURNS = 6;

const FILE_PATH_RE = /\b(?:[\w.-]+[\\/])+[\w.-]+\.(?:ts|tsx|js|jsx|rs|py|go|md|json|toml|yaml|yml|sql|sh)\b/g;

/**
 * Build a deterministic, secret-scrubbed Markdown handoff brief from `messages`
 * with zero LLM calls.
 */
export function buildLocalHandoff(
  messages: readonly ChatMsg[],
  opts?: LocalHandoffOptions,
): string {
  const maxChars = Math.max(512, opts?.maxChars ?? DEFAULT_MAX_CHARS);
  const recentCount = Math.max(1, opts?.recentTurns ?? DEFAULT_RECENT_TURNS);

  const firstUser = messages.find((m) => m.role === "user");
  const goal = firstUser ? maskSecrets(textFromChatContent(firstUser.content).trim()).slice(0, 500) : "(no initial goal)";

  const touchedFiles = new Set<string>();
  for (const m of messages) {
    const txt = textFromChatContent(m.content);
    for (const match of txt.matchAll(FILE_PATH_RE)) {
      if (touchedFiles.size >= 25) break;
      touchedFiles.add(match[0]);
    }
  }

  const tail = messages.slice(-recentCount);
  const lines: string[] = [
    "# Local Session Handoff",
    "",
    opts?.workspace ? `- **Workspace**: \`${opts.workspace}\`` : "",
    `- **Total messages**: ${messages.length}`,
    "",
    "## Original Goal",
    goal,
  ].filter((l) => l !== "");

  if (touchedFiles.size > 0) {
    lines.push("", "## Referenced Files");
    for (const f of [...touchedFiles].sort()) {
      lines.push(`- \`${f}\``);
    }
  }

  lines.push("", "## Recent Turns");
  for (const m of tail) {
    const body = maskSecrets(textFromChatContent(m.content).trim()).replace(/\s+/g, " ").slice(0, 300);
    lines.push(`- **${m.role}**: ${body || "(empty)"}`);
  }

  const joined = lines.join("\n");
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, maxChars - 24)}\n...[handoff truncated]`;
}
