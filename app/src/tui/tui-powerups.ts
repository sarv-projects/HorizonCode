/**
 * tui-powerups.ts — Pure, testable building blocks for Studio TUI power-ups:
 *   1. Unified `@` mention popup (workspace files + skills + MCP tools)
 *   2. Composer Vim mode (`/vim`, NORMAL / INSERT state machine)
 *   3. Interactive `/diff` collector (file tree + hunk viewer via git diff + staged)
 *   4. Interactive `/timeline` builder (jump / fork / rewind turn index)
 *   5. Interactive `/find` live in-transcript search
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fuzzyScore } from "./fuzzy";

/* ------------------------- 1. Unified @ Mention ------------------------- */

export type MentionKind = "file" | "skill" | "mcp";

export interface MentionItem {
  readonly kind: MentionKind;
  readonly id: string;
  readonly label: string;
  readonly insertText: string;
  readonly detail: string;
}

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "target",
  "dist",
  "build",
  ".next",
  ".turbo",
  ".scratch",
  "repo_take",
  "__pycache__",
  ".venv",
]);

/** Detect an active `@query` token at the end of the composer input. */
export function extractMentionQuery(input: string): { start: number; query: string } | null {
  if (!input || input.startsWith("/")) return null;
  const match = /(?:^|\s)@([^\s]*)$/.exec(input);
  if (!match) return null;
  const query = match[1] ?? "";
  const start = input.length - query.length - 1;
  return { start, query };
}

/** Replace the trailing `@query` in `input` with `@<insertText> `. */
export function applyMentionSelection(input: string, item: MentionItem): string {
  const hit = extractMentionQuery(input);
  if (!hit) return input;
  return `${input.slice(0, hit.start)}@${item.insertText} `;
}

function walkWorkspaceFiles(workspace: string, maxFiles = 200, maxDepth = 5): string[] {
  const out: string[] = [];
  if (!workspace || !fs.existsSync(workspace)) return out;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: workspace, depth: 0 }];
  while (queue.length > 0 && out.length < maxFiles) {
    const cur = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (out.length >= maxFiles) break;
      if (ent.name.startsWith(".") && ent.name !== ".hz" && ent.name !== ".env.example") continue;
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        if (cur.depth + 1 <= maxDepth) {
          queue.push({ dir: path.join(cur.dir, ent.name), depth: cur.depth + 1 });
        }
      } else if (ent.isFile()) {
        const rel = path.relative(workspace, path.join(cur.dir, ent.name)).replace(/\\/g, "/");
        out.push(rel);
      }
    }
  }
  return out;
}

function discoverSkillNames(workspace: string, home: string): Array<{ name: string; source: string }> {
  const dirs = [
    { dir: path.join(workspace, ".hz", "skills"), source: "workspace" },
    { dir: path.join(home, ".config", "horizon", "skills"), source: "user" },
    { dir: path.join(workspace, ".claude", "skills"), source: "claude" },
    { dir: path.join(workspace, ".codex", "skills"), source: "codex" },
    { dir: path.join(workspace, ".opencode", "skills"), source: "opencode" },
  ];
  const out: Array<{ name: string; source: string }> = [];
  const seen = new Set<string>();
  for (const { dir, source } of dirs) {
    if (!fs.existsSync(dir)) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const name = ent.isDirectory() ? ent.name : ent.name.replace(/\.md$/i, "");
      if (!name || seen.has(name)) continue;
      if (ent.isDirectory() || ent.name.endsWith(".md")) {
        seen.add(name);
        out.push({ name, source });
      }
    }
  }
  return out;
}

/** Collect unified `@` mention candidates: workspace files, skills, and MCP servers/tools. */
export function collectMentionItems(opts: {
  workspace: string;
  home?: string;
  mcpServers?: Record<string, { command?: string; url?: string; enabled?: boolean; tools?: readonly string[] }>;
  maxFiles?: number;
}): MentionItem[] {
  const home = opts.home ?? os.homedir();
  const items: MentionItem[] = [];

  for (const skill of discoverSkillNames(opts.workspace, home)) {
    items.push({
      kind: "skill",
      id: `skill:${skill.name}`,
      label: skill.name,
      insertText: `skill:${skill.name}`,
      detail: `[skill] ${skill.source}`,
    });
  }

  for (const [serverName, cfg] of Object.entries(opts.mcpServers ?? {})) {
    if (cfg?.enabled === false) continue;
    items.push({
      kind: "mcp",
      id: `mcp:${serverName}`,
      label: serverName,
      insertText: `mcp:${serverName}`,
      detail: `[mcp] ${cfg?.url ? "remote" : "stdio"} server`,
    });
    for (const tool of cfg?.tools ?? []) {
      items.push({
        kind: "mcp",
        id: `mcp:${serverName}:${tool}`,
        label: `${serverName}:${tool}`,
        insertText: `mcp:${serverName}:${tool}`,
        detail: `[mcp] tool`,
      });
    }
  }

  for (const rel of walkWorkspaceFiles(opts.workspace, opts.maxFiles ?? 200)) {
    items.push({
      kind: "file",
      id: `file:${rel}`,
      label: rel,
      insertText: rel,
      detail: "[file]",
    });
  }

  return items;
}

/** Filter and rank `@` mention candidates by fuzzy score. */
export function filterMentionItems(
  items: readonly MentionItem[],
  query: string,
  limit = 12,
): MentionItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return items.slice(0, limit);
  const scored = items
    .map((item) => {
      const target = `${item.label} ${item.insertText} ${item.kind}`.toLowerCase();
      const prefix = item.label.toLowerCase().startsWith(q) || item.insertText.toLowerCase().startsWith(q);
      const score = fuzzyScore(q, target);
      return { item, prefix, score };
    })
    .filter((x) => x.score >= 0);
  scored.sort((a, b) => Number(b.prefix) - Number(a.prefix) || b.score - a.score || a.item.label.localeCompare(b.item.label));
  return scored.slice(0, limit).map((x) => x.item);
}

/* ------------------------- 2. Composer Vim Mode ------------------------- */

export type VimMode = "insert" | "normal";

export interface VimComposerState {
  enabled: boolean;
  mode: VimMode;
  cursor: number;
  pendingOp?: "d" | "c";
}

export function createVimComposerState(enabled = false): VimComposerState {
  return { enabled, mode: "insert", cursor: 0 };
}

export interface VimKeyInput {
  readonly name?: string;
  readonly ctrl?: boolean;
  readonly meta?: boolean;
  readonly shift?: boolean;
  readonly sequence?: string;
}

export interface VimKeyResult {
  readonly handled: boolean;
  readonly text: string;
  readonly state: VimComposerState;
  readonly submit?: boolean;
}

function clampCursor(text: string, cursor: number, mode: VimMode): number {
  const max = mode === "normal" ? Math.max(0, text.length - 1) : text.length;
  return Math.max(0, Math.min(max, cursor));
}

function nextWordPos(text: string, pos: number): number {
  let i = pos;
  while (i < text.length && !/\s/.test(text[i]!)) i += 1;
  while (i < text.length && /\s/.test(text[i]!)) i += 1;
  return Math.min(Math.max(0, text.length - 1), i);
}

function prevWordPos(text: string, pos: number): number {
  let i = Math.max(0, pos - 1);
  while (i > 0 && /\s/.test(text[i]!)) i -= 1;
  while (i > 0 && !/\s/.test(text[i - 1]!)) i -= 1;
  return i;
}

/** Pure Vim key handler for the single-line composer. */
export function handleVimComposerKey(
  text: string,
  prev: VimComposerState,
  key: VimKeyInput,
): VimKeyResult {
  if (!prev.enabled) {
    return { handled: false, text, state: prev };
  }
  const ch = key.sequence ?? "";
  let cur = clampCursor(text, prev.cursor, prev.mode);

  if (prev.mode === "insert") {
    if (key.name === "escape") {
      return {
        handled: true,
        text,
        state: { enabled: true, mode: "normal", cursor: clampCursor(text, Math.max(0, cur - 1), "normal") },
      };
    }
    if (key.name === "left") {
      return { handled: true, text, state: { ...prev, cursor: Math.max(0, cur - 1) } };
    }
    if (key.name === "right") {
      return { handled: true, text, state: { ...prev, cursor: Math.min(text.length, cur + 1) } };
    }
    if (key.name === "backspace") {
      if (cur === 0) return { handled: true, text, state: { ...prev, cursor: 0 } };
      const nextText = text.slice(0, cur - 1) + text.slice(cur);
      return { handled: true, text: nextText, state: { ...prev, cursor: cur - 1 } };
    }
    if (key.name === "return" || key.name === "enter") {
      return { handled: true, text, state: { enabled: true, mode: "insert", cursor: 0 }, submit: true };
    }
    if (ch.length > 0 && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(ch)) {
      const nextText = text.slice(0, cur) + ch + text.slice(cur);
      return { handled: true, text: nextText, state: { ...prev, cursor: cur + ch.length } };
    }
    return { handled: false, text, state: { ...prev, cursor: cur } };
  }

  // NORMAL mode
  if (key.name === "return" || key.name === "enter") {
    return { handled: true, text, state: { enabled: true, mode: "insert", cursor: 0 }, submit: true };
  }
  if (key.name === "escape") {
    return { handled: true, text, state: { enabled: true, mode: "normal", cursor: cur } };
  }

  if (prev.pendingOp === "d" || prev.pendingOp === "c") {
    const op = prev.pendingOp;
    const enterInsert = op === "c";
    if (ch === op) {
      return {
        handled: true,
        text: "",
        state: { enabled: true, mode: enterInsert ? "insert" : "normal", cursor: 0 },
      };
    }
    if (ch === "w") {
      let cutEnd = cur;
      while (cutEnd < text.length && !/\s/.test(text[cutEnd]!)) cutEnd += 1;
      while (cutEnd < text.length && /\s/.test(text[cutEnd]!)) cutEnd += 1;
      const nextText = text.slice(0, cur) + text.slice(cutEnd);
      const nextMode: VimMode = enterInsert ? "insert" : "normal";
      return {
        handled: true,
        text: nextText,
        state: { enabled: true, mode: nextMode, cursor: clampCursor(nextText, cur, nextMode) },
      };
    }
    if (ch === "$") {
      const nextText = text.slice(0, cur);
      const nextMode: VimMode = enterInsert ? "insert" : "normal";
      return {
        handled: true,
        text: nextText,
        state: { enabled: true, mode: nextMode, cursor: clampCursor(nextText, cur, nextMode) },
      };
    }
    return { handled: true, text, state: { enabled: true, mode: "normal", cursor: cur } };
  }

  if (ch === "i") {
    return { handled: true, text, state: { enabled: true, mode: "insert", cursor: cur } };
  }
  if (ch === "a") {
    return { handled: true, text, state: { enabled: true, mode: "insert", cursor: Math.min(text.length, cur + 1) } };
  }
  if (ch === "I") {
    return { handled: true, text, state: { enabled: true, mode: "insert", cursor: 0 } };
  }
  if (ch === "A") {
    return { handled: true, text, state: { enabled: true, mode: "insert", cursor: text.length } };
  }
  if (ch === "h" || key.name === "left") {
    return { handled: true, text, state: { enabled: true, mode: "normal", cursor: Math.max(0, cur - 1) } };
  }
  if (ch === "l" || key.name === "right") {
    return { handled: true, text, state: { enabled: true, mode: "normal", cursor: clampCursor(text, cur + 1, "normal") } };
  }
  if (ch === "0" || ch === "^") {
    return { handled: true, text, state: { enabled: true, mode: "normal", cursor: 0 } };
  }
  if (ch === "$") {
    return { handled: true, text, state: { enabled: true, mode: "normal", cursor: Math.max(0, text.length - 1) } };
  }
  if (ch === "w") {
    return { handled: true, text, state: { enabled: true, mode: "normal", cursor: nextWordPos(text, cur) } };
  }
  if (ch === "b") {
    return { handled: true, text, state: { enabled: true, mode: "normal", cursor: prevWordPos(text, cur) } };
  }
  if (ch === "x") {
    if (text.length === 0) return { handled: true, text, state: { enabled: true, mode: "normal", cursor: 0 } };
    const nextText = text.slice(0, cur) + text.slice(cur + 1);
    return {
      handled: true,
      text: nextText,
      state: { enabled: true, mode: "normal", cursor: clampCursor(nextText, cur, "normal") },
    };
  }
  if (ch === "D") {
    const nextText = text.slice(0, cur);
    return {
      handled: true,
      text: nextText,
      state: { enabled: true, mode: "normal", cursor: clampCursor(nextText, cur, "normal") },
    };
  }
  if (ch === "C") {
    const nextText = text.slice(0, cur);
    return {
      handled: true,
      text: nextText,
      state: { enabled: true, mode: "insert", cursor: nextText.length },
    };
  }
  if (ch === "d" || ch === "c") {
    return { handled: true, text, state: { enabled: true, mode: "normal", cursor: cur, pendingOp: ch } };
  }

  return { handled: true, text, state: { enabled: true, mode: "normal", cursor: cur } };
}

/* ------------------------- 3. Interactive /diff ------------------------- */

export interface DiffFileEntry {
  readonly path: string;
  readonly source: "git" | "staged-git" | "plan";
  readonly additions: number;
  readonly deletions: number;
  readonly lines: readonly string[];
}

export function parseUnifiedDiff(rawDiff: string, source: "git" | "staged-git"): DiffFileEntry[] {
  if (!rawDiff.trim()) return [];
  const entries: DiffFileEntry[] = [];
  const chunks = rawDiff.split(/^diff --git /m).filter((c) => c.trim().length > 0);
  for (const chunk of chunks) {
    const lines = chunk.split(/\r?\n/);
    const header = lines[0] ?? "";
    const m = /a\/(.+?)\s+b\/(.+)$/.exec(header);
    const filePath = (m?.[2] ?? m?.[1] ?? header.trim()) || "(unknown)";
    let additions = 0;
    let deletions = 0;
    const bodyLines: string[] = [];
    for (const line of lines.slice(1)) {
      if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
      if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
      bodyLines.push(line);
    }
    entries.push({ path: filePath, source, additions, deletions, lines: bodyLines });
  }
  return entries;
}

export function collectWorkspaceDiff(
  workspace: string,
  stagedPlan?: readonly { rel?: string; path?: string; diff?: string }[],
): DiffFileEntry[] {
  const out: DiffFileEntry[] = [];
  for (const item of stagedPlan ?? []) {
    const filePath = item.rel ?? item.path ?? "(staged)";
    const lines = item.diff ? item.diff.split(/\r?\n/) : [`(staged plan edit for ${filePath})`];
    const additions = lines.filter((l) => l.startsWith("+") && !l.startsWith("+++")).length;
    const deletions = lines.filter((l) => l.startsWith("-") && !l.startsWith("---")).length;
    out.push({ path: filePath, source: "plan", additions, deletions, lines });
  }
  if (!workspace || !fs.existsSync(workspace)) return out;
  try {
    const unstaged = execFileSync("git", ["diff", "--no-color", "-U3"], {
      cwd: workspace,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    out.push(...parseUnifiedDiff(unstaged, "git"));
  } catch {
    // Not a git repo or git unavailable
  }
  try {
    const cached = execFileSync("git", ["diff", "--cached", "--no-color", "-U3"], {
      cwd: workspace,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    out.push(...parseUnifiedDiff(cached, "staged-git"));
  } catch {
    // Ignore
  }
  return out;
}

/* ----------------------- 4. Interactive /timeline ----------------------- */

export interface TimelineEntry {
  readonly turnNumber: number;
  readonly messageIndex: number;
  readonly prompt: string;
  readonly hasReply: boolean;
  readonly replyChars: number;
}

export function buildTimelineEntries(
  messages: readonly { role: string; text: string }[],
): TimelineEntry[] {
  const out: TimelineEntry[] = [];
  let turn = 0;
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (msg.role !== "user") continue;
    turn += 1;
    const next = messages[i + 1];
    const hasReply = Boolean(next && next.role === "assistant" && next.text.trim().length > 0);
    out.push({
      turnNumber: turn,
      messageIndex: i,
      prompt: msg.text.replace(/\s+/g, " ").trim(),
      hasReply,
      replyChars: hasReply ? next!.text.length : 0,
    });
  }
  return out;
}

/* ------------------------- 5. Interactive /find ------------------------- */

export interface TranscriptSearchMatch {
  readonly messageIndex: number;
  readonly role: string;
  readonly snippet: string;
}

export function searchTranscriptMessages(
  messages: readonly { role: string; text: string }[],
  query: string,
): TranscriptSearchMatch[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const matches: TranscriptSearchMatch[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    const idx = msg.text.toLowerCase().indexOf(q);
    if (idx < 0) continue;
    const start = Math.max(0, idx - 24);
    const end = Math.min(msg.text.length, idx + q.length + 48);
    const snippet = msg.text.slice(start, end).replace(/\s+/g, " ").trim();
    matches.push({
      messageIndex: i,
      role: msg.role,
      snippet: `${start > 0 ? "…" : ""}${snippet}${end < msg.text.length ? "…" : ""}`,
    });
  }
  return matches;
}
