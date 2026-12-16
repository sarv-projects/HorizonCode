/**
 * markdown-transcript.ts — E-4 (internal design spec): continuous Markdown chat transcript
 * under state, ON by default with an explicit opt-out
 * (`HZ_MARKDOWN_TRANSCRIPT=0`).
 *
 * Each conversation event appends one chat message to
 * `<workspace>/.hz/state/transcripts/<sessionId>.md` (0600 in a 0700 dir) via
 * `appendMarkdownTranscriptEvent`. `syncMarkdownTranscript` remains as the
 * full-history mirror/safety net; both share the same in-process cursor so a
 * message is written exactly once. Secrets are masked like `/export`. Parser +
 * resume-from-transcript helpers restore `ChatMsg[]` from that file (HorizonCode
 * `split_chat_history_markdown` / `--restore-chat-history` spirit, adapted to
 * HZ `## role` sections).
 */

import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { sha256Hex } from "./canon";
import { withFileLock } from "./file-lock";
import type { KernelClient } from "./kernel-client";
import * as path from "node:path";
import type { ChatMsg, ToolCall } from "../contracts";
import { maskSecrets } from "./compaction";
import { withEffectR170BunMutationFenceSync } from "./effect-r170-bun-mutation-fence";
import { effectHostKernelMode } from "./effect-kernel-mutation-route";
import {
  chmodPrivateFile,
  ensurePrivateDir,
  ensureWorkspaceStateDir,
  stateRoot,
  workspaceStateDir,
} from "./paths";

/** In-process cursor: messages already mirrored for each session. */
const cursors = new Map<string, number>();

const ROLE_HEAD =
  /^## (system|user|assistant|tool)(?:\s+(\S.*?))?\s*$/;
const TOOL_CALL_HEAD = /^### tool call:\s+(\S.*?)\s*$/;

export function markdownTranscriptEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  // Default-on. The ONLY opt-out is an explicit `HZ_MARKDOWN_TRANSCRIPT=0`;
  // a missing value (and legacy `=1`) both mean enabled.
  return env.HZ_MARKDOWN_TRANSCRIPT !== "0";
}

/**
 * Per-event streaming mirror opt-in. SQLite is the single write-ahead source
 * of truth during a turn; Markdown is derived once at turn-end (or on demand
 * via `projectMarkdownTranscriptFromSession`) unless `HZ_MARKDOWN_TRANSCRIPT_STREAM=1`.
 */
export function markdownTranscriptStreamEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.HZ_MARKDOWN_TRANSCRIPT_STREAM === "1";
}

/** Derive a Markdown transcript projection directly from SQLite session history on demand. */
export function projectMarkdownTranscriptFromSession(opts: {
  workspace: string;
  sessionId: string;
  history: readonly ChatMsg[];
  meta?: Omit<MarkdownTranscriptMeta, "sessionId">;
}): SyncMarkdownTranscriptResult {
  return syncMarkdownTranscript(opts);
}

/**
 * Current sync/append cursor (number of `## role` sections already mirrored)
 * for a workspace/session. Seeds from the on-disk section count on first use —
 * the same restart-safe seed `syncMarkdownTranscript` uses — so a caller that
 * appends per event cannot duplicate messages already written by an earlier
 * process. `historyLength`, when supplied, clamps a stale cursor after a
 * truncation/rewind (the section count can only shrink with the history).
 */
export function markdownTranscriptCursor(
  workspace: string,
  sessionId: string,
  historyLength?: number,
): number {
  const key = markdownTranscriptCursorKey(workspace, sessionId);
  let from = cursors.get(key);
  if (from === undefined) {
    const file = markdownTranscriptPath(workspace, sessionId);
    from = existsSync(file) ? countMarkdownMessageSections(readFileSync(file, "utf8")) : 0;
    cursors.set(key, from);
  }
  if (historyLength !== undefined && from > historyLength) from = historyLength;
  return from;
}

/** @internal test hook */
export function clearMarkdownTranscriptCursors(sessionId?: string): void {
  if (sessionId === undefined) cursors.clear();
  else cursors.delete(sessionId);
}

/** Cursor map key shared by sync + resume seed. */
export function markdownTranscriptCursorKey(workspace: string, sessionId: string): string {
  return `${path.resolve(workspace)}::${sessionId}`;
}

/** @internal — seed sync cursor after a successful resume parse. */
export function seedMarkdownTranscriptCursor(
  workspace: string,
  sessionId: string,
  count: number,
): void {
  cursors.set(markdownTranscriptCursorKey(workspace, sessionId), Math.max(0, count));
}

export function safeTranscriptSessionId(sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, "_");
  return safe === "" ? "session" : safe;
}

/** `<workspace>/.hz/state/transcripts/<sessionId>.md` — mirrors `/export` under state. */
export function markdownTranscriptPath(workspace: string, sessionId: string): string {
  return path.join(workspaceStateDir(workspace), "transcripts", `${safeTranscriptSessionId(sessionId)}.md`);
}

/** Pre-audit location (`<workspace>/.hz/transcripts/...`), read-only fallback. */
function legacyMarkdownTranscriptPath(workspace: string, sessionId: string): string {
  return path.join(stateRoot(workspace), "transcripts", `${safeTranscriptSessionId(sessionId)}.md`);
}

/** Read the state copy when present, else the legacy file (migration reads). */
function existingMarkdownTranscriptPath(workspace: string, sessionId: string): string {
  const current = markdownTranscriptPath(workspace, sessionId);
  if (existsSync(current)) return current;
  const legacy = legacyMarkdownTranscriptPath(workspace, sessionId);
  return existsSync(legacy) ? legacy : current;
}

export interface MarkdownTranscriptMeta {
  sessionId: string;
  title?: string;
  model?: string;
  startedAt?: string;
}

export interface ParsedMarkdownTranscript {
  meta: MarkdownTranscriptMeta;
  messages: ChatMsg[];
}

/** Count prior `## role` message sections (restart-safe cursor seed). */
export function countMarkdownMessageSections(text: string): number {
  let n = 0;
  for (const line of text.split("\n")) {
    if (ROLE_HEAD.test(line)) n += 1;
  }
  return n;
}

function stripTicks(value: string): string {
  const t = value.trim();
  if (t.startsWith("`") && t.endsWith("`") && t.length >= 2) return t.slice(1, -1);
  return t;
}

/** Parse optional `- key: value` header lines before the first `## role` section. */
export function parseMarkdownTranscriptMeta(text: string): MarkdownTranscriptMeta {
  const meta: MarkdownTranscriptMeta = { sessionId: "" };
  for (const raw of text.split("\n")) {
    if (ROLE_HEAD.test(raw)) break;
    const m = raw.match(/^- ([a-z]+):\s*(.*)$/i);
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    const value = stripTicks(m[2] ?? "");
    if (key === "session") meta.sessionId = value;
    else if (key === "title" && value !== "") meta.title = value;
    else if (key === "model" && value !== "") meta.model = value;
    else if (key === "started" && value !== "") meta.startedAt = value;
  }
  return meta;
}

/**
 * Parse HZ continuous / export Markdown (`## role` sections + optional
 * `### tool call: name` lines) back into wire `ChatMsg[]`.
 * Tool-call ids/arguments are not in the file — resume synthesizes stable
 * placeholders (`md_tc_<n>`, `{}`) so the shape is valid for further turns.
 */
export function parseMarkdownTranscript(text: string): ParsedMarkdownTranscript {
  const meta = parseMarkdownTranscriptMeta(text);
  const messages: ChatMsg[] = [];
  const lines = text.split("\n");
  let i = 0;
  let toolCallSeq = 0;

  while (i < lines.length && !ROLE_HEAD.test(lines[i]!)) i += 1;

  while (i < lines.length) {
    const head = lines[i]!.match(ROLE_HEAD);
    if (!head) {
      i += 1;
      continue;
    }
    const role = head[1] as ChatMsg["role"];
    const roleExtra = head[2]?.trim();
    i += 1;

    const bodyLines: string[] = [];
    const toolCalls: ToolCall[] = [];
    while (i < lines.length && !ROLE_HEAD.test(lines[i]!)) {
      const tc = lines[i]!.match(TOOL_CALL_HEAD);
      if (tc) {
        toolCallSeq += 1;
        toolCalls.push({
          id: `md_tc_${toolCallSeq}`,
          name: tc[1]!.trim(),
          arguments: "{}",
        });
        i += 1;
        continue;
      }
      bodyLines.push(lines[i]!);
      i += 1;
    }

    while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1] === "") {
      bodyLines.pop();
    }
    const content = bodyLines.join("\n");
    const msg: ChatMsg = { role, content };
    if (role === "tool" && roleExtra) msg.toolName = roleExtra;
    if (toolCalls.length > 0) msg.toolCalls = toolCalls;
    messages.push(msg);
  }

  return { meta, messages };
}

export interface ResumeFromMarkdownTranscriptResult {
  ok: boolean;
  path: string;
  messages: ChatMsg[];
  meta: MarkdownTranscriptMeta;
  sectionCount: number;
  missing?: boolean;
  error?: string;
}

/**
 * Load `<state>/transcripts/<sessionId>.md` (or `path`) into `ChatMsg[]` for
 * resume / post-mortem. Optionally seeds the sync cursor so a later
 * `syncMarkdownTranscript` append does not duplicate restored messages.
 * Does not mutate the session store or `/export` paths.
 */
export function resumeMessagesFromMarkdownTranscript(opts: {
  workspace: string;
  sessionId: string;
  path?: string;
  seedCursor?: boolean;
}): ResumeFromMarkdownTranscriptResult {
  const file = opts.path ?? existingMarkdownTranscriptPath(opts.workspace, opts.sessionId);
  if (!existsSync(file)) {
    return {
      ok: false,
      path: file,
      messages: [],
      meta: { sessionId: opts.sessionId },
      sectionCount: 0,
      missing: true,
      error: "markdown transcript not found",
    };
  }
  try {
    const text = readFileSync(file, "utf8");
    const parsed = parseMarkdownTranscript(text);
    const meta: MarkdownTranscriptMeta = {
      sessionId: parsed.meta.sessionId || opts.sessionId,
      title: parsed.meta.title,
      model: parsed.meta.model,
      startedAt: parsed.meta.startedAt,
    };
    if (opts.seedCursor !== false) {
      seedMarkdownTranscriptCursor(opts.workspace, opts.sessionId, parsed.messages.length);
    }
    return {
      ok: true,
      path: file,
      messages: parsed.messages,
      meta,
      sectionCount: parsed.messages.length,
    };
  } catch (err) {
    return {
      ok: false,
      path: file,
      messages: [],
      meta: { sessionId: opts.sessionId },
      sectionCount: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function formatMarkdownMessage(msg: ChatMsg): string {
  const role = msg.role ?? "user";
  const who =
    role === "tool" ? `tool${msg.toolName ? ` ${msg.toolName}` : ""}` : role;
  const lines: string[] = [`## ${who}`];
  const body = typeof msg.content === "string" ? msg.content : "";
  if (body.trim() !== "") lines.push(body.trimEnd());
  for (const call of msg.toolCalls ?? []) {
    lines.push(`### tool call: ${call.name}`);
  }
  lines.push("");
  return maskSecrets(lines.join("\n"));
}

export function formatMarkdownMessages(messages: readonly ChatMsg[]): string {
  return messages.map(formatMarkdownMessage).join("");
}

export function formatMarkdownTranscriptHeader(meta: MarkdownTranscriptMeta): string {
  const lines = [
    "# Chat transcript",
    "",
    `- session: \`${meta.sessionId}\``,
  ];
  if (meta.title) lines.push(`- title: ${maskSecrets(meta.title)}`);
  if (meta.model) lines.push(`- model: \`${maskSecrets(meta.model)}\``);
  lines.push(`- started: ${meta.startedAt ?? new Date().toISOString()}`, "");
  return lines.join("\n");
}

export interface SyncMarkdownTranscriptResult {
  attempted: boolean;
  written: boolean;
  path: string;
  appended: number;
  created: boolean;
  error?: string;
}

/**
 * Mirror `history` into the continuous Markdown file. Creates the file with a
 * header + full history on first write; thereafter appends only unseen messages
 * (cursor from memory, or section count on disk after restart).
 */
export function syncMarkdownTranscript(opts: {
  workspace: string;
  sessionId: string;
  history: readonly ChatMsg[];
  meta?: Omit<MarkdownTranscriptMeta, "sessionId">;
  env?: Record<string, string | undefined>;
}): SyncMarkdownTranscriptResult {
  const file = markdownTranscriptPath(opts.workspace, opts.sessionId);
  const env = opts.env ?? process.env;
  if (!markdownTranscriptEnabled(env)) {
    return { attempted: false, written: false, path: file, appended: 0, created: false };
  }
  // Ruling 1188: under EffectHost-on skip ambient Bun transcript mirror (OwnerLog route OPEN).
  if (effectHostKernelMode(env as NodeJS.ProcessEnv) !== "off") {
    return { attempted: true, written: false, path: file, appended: 0, created: false };
  }

  try {
    // P0-3/1040: Bun R170 fence around markdown transcript mirror writes (EffectHost off only).
    return withEffectR170BunMutationFenceSync(opts.workspace, () => {
      ensureWorkspaceStateDir(opts.workspace);
      const dir = path.dirname(file);
      ensurePrivateDir(dir);

      const key = markdownTranscriptCursorKey(opts.workspace, opts.sessionId);
      const exists = existsSync(file);
      let from = cursors.get(key);
      if (from === undefined) {
        if (exists) {
          from = countMarkdownMessageSections(readFileSync(file, "utf8"));
        } else {
          from = 0;
        }
      }

      // Clamp: truncation / rewind can shrink history.
      if (from > opts.history.length) from = opts.history.length;

      if (!exists) {
        const header = formatMarkdownTranscriptHeader({
          sessionId: opts.sessionId,
          title: opts.meta?.title,
          model: opts.meta?.model,
          startedAt: opts.meta?.startedAt,
        });
        const body = formatMarkdownMessages(opts.history);
        writeFileSync(file, header + body, { mode: 0o600 });
        chmodPrivateFile(file);
        cursors.set(key, opts.history.length);
        return {
          attempted: true,
          written: true,
          path: file,
          appended: opts.history.length,
          created: true,
        };
      }

      const slice = opts.history.slice(from);
      if (slice.length === 0) {
        chmodPrivateFile(file);
        cursors.set(key, opts.history.length);
        return { attempted: true, written: false, path: file, appended: 0, created: false };
      }
      appendFileSync(file, formatMarkdownMessages(slice), { mode: 0o600 });
      chmodPrivateFile(file);
      cursors.set(key, opts.history.length);
      return {
        attempted: true,
        written: true,
        path: file,
        appended: slice.length,
        created: false,
      };
    });
  } catch (err) {
    return {
      attempted: true,
      written: false,
      path: file,
      appended: 0,
      created: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Kernel-routed transcript sync (ruling 1362): same cursor/body logic as
 * `syncMarkdownTranscript`, but the write lands via kernel `fs.write`
 * OwnerLog effect with preimage CAS under the transcript lockfile.
 * Per-event streaming append stays sync-skip under EffectHost-on (1362 residual).
 */
export async function syncMarkdownTranscriptGuarded(
  kernel: KernelClient,
  opts: {
    workspace: string;
    sessionId: string;
    history: readonly ChatMsg[];
    meta?: Omit<MarkdownTranscriptMeta, "sessionId">;
    env?: Record<string, string | undefined>;
  },
): Promise<SyncMarkdownTranscriptResult> {
  const file = markdownTranscriptPath(opts.workspace, opts.sessionId);
  const env = opts.env ?? process.env;
  if (!markdownTranscriptEnabled(env)) {
    return { attempted: false, written: false, path: file, appended: 0, created: false };
  }
  try {
    ensureWorkspaceStateDir(opts.workspace);
    const dir = path.dirname(file);
    ensurePrivateDir(dir);
    return await withFileLock(`${file}.lock`, async () => {
      const key = markdownTranscriptCursorKey(opts.workspace, opts.sessionId);
      const exists = existsSync(file);
      const current = exists ? readFileSync(file, "utf8") : "";
      let from = cursors.get(key);
      if (from === undefined) {
        from = exists ? countMarkdownMessageSections(current) : 0;
      }
      if (from > opts.history.length) from = opts.history.length;
      const writeBody = async (body: string): Promise<void> => {
        const rel = path.relative(opts.workspace, file);
        const result = await kernel.executeEffect({
          effectId: `transcript-sync-${randomBytes(8).toString("hex")}`,
          sandboxRoot: opts.workspace,
          dispatch: {
            kind: "fs.write",
            spec: {
              path: rel,
              text: body,
              expectedPreimageDigest: exists ? sha256Hex(current) : null,
            },
          },
        });
        if (result.verdict !== "settled") {
          throw new Error(
            `[effect-host-kernel] transcript kernel write not settled (verdict ${result.verdict})`,
          );
        }
      };
      if (!exists) {
        const header = formatMarkdownTranscriptHeader({
          sessionId: opts.sessionId,
          title: opts.meta?.title,
          model: opts.meta?.model,
          startedAt: opts.meta?.startedAt,
        });
        await writeBody(header + formatMarkdownMessages(opts.history));
        cursors.set(key, opts.history.length);
        return {
          attempted: true,
          written: true,
          path: file,
          appended: opts.history.length,
          created: true,
        } satisfies SyncMarkdownTranscriptResult;
      }
      const slice = opts.history.slice(from);
      if (slice.length === 0) {
        cursors.set(key, opts.history.length);
        return { attempted: true, written: false, path: file, appended: 0, created: false } satisfies SyncMarkdownTranscriptResult;
      }
      await writeBody(current + formatMarkdownMessages(slice));
      cursors.set(key, opts.history.length);
      return {
        attempted: true,
        written: true,
        path: file,
        appended: slice.length,
        created: false,
      } satisfies SyncMarkdownTranscriptResult;
    });
  } catch (err) {
    return {
      attempted: true,
      written: false,
      path: file,
      appended: 0,
      created: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
/**
 * Kernel route registration (ruling 1388): set by createRuntime when a
 * KernelClient exists. Per-event appends serialize through one chain.
 */
let transcriptRoute: { kernel: KernelClient; workspace: string } | undefined;
let transcriptWriteChain: Promise<void> = Promise.resolve();

export function setTranscriptRoute(kernel: KernelClient, workspace: string): void {
  transcriptRoute = { kernel, workspace };
}

export function clearTranscriptRouteForTests(): void {
  transcriptRoute = undefined;
}

/** Drain pending routed transcript appends (tests / shutdown). */
export function flushTranscriptWrites(): Promise<void> {
  return transcriptWriteChain;
}

function trustedTranscriptRoute(workspace: string): { kernel: KernelClient; workspace: string } | undefined {
  return transcriptRoute !== undefined &&
    transcriptRoute.kernel.mode === "trusted" &&
    effectHostKernelMode(process.env) !== "off" &&
    path.resolve(transcriptRoute.workspace) === path.resolve(workspace)
    ? transcriptRoute
    : undefined;
}

/**
 * Kernel-routed per-event append (ruling 1388, closes 1188 append OPEN):
 * same cursor/fail-closed logic as `appendMarkdownTranscriptEvent`,
 * serialized under the transcript lockfile via kernel `fs.write` CAS.
 */
export async function appendMarkdownTranscriptEventGuarded(
  kernel: KernelClient,
  opts: {
    workspace: string;
    sessionId: string;
    message: ChatMsg;
    meta?: Omit<MarkdownTranscriptMeta, "sessionId">;
    env?: Record<string, string | undefined>;
  },
): Promise<SyncMarkdownTranscriptResult> {
  const file = markdownTranscriptPath(opts.workspace, opts.sessionId);
  const env = opts.env ?? process.env;
  if (!markdownTranscriptEnabled(env)) {
    return { attempted: false, written: false, path: file, appended: 0, created: false };
  }
  try {
    ensureWorkspaceStateDir(opts.workspace);
    const dir = path.dirname(file);
    ensurePrivateDir(dir);
    return await withFileLock(`${file}.lock`, async () => {
      const key = markdownTranscriptCursorKey(opts.workspace, opts.sessionId);
      const exists = existsSync(file);
      const current = exists ? readFileSync(file, "utf8") : "";
      const from = cursors.get(key) ?? (exists ? countMarkdownMessageSections(current) : 0);
      if (!exists && from > 0) {
        return {
          attempted: true,
          written: false,
          path: file,
          appended: 0,
          created: false,
          error: "transcript file is missing after its cursor advanced; refusing to append with an inconsistent cursor",
        } satisfies SyncMarkdownTranscriptResult;
      }
      const rel = path.relative(path.resolve(opts.workspace), path.resolve(file));
      if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new Error("[effect-host-kernel] appendMarkdownTranscriptEventGuarded refused: target outside workspace");
      }
      const writeBody = async (body: string): Promise<void> => {
        const result = await kernel.executeEffect({
          effectId: `transcript-append-${randomBytes(8).toString("hex")}`,
          sandboxRoot: opts.workspace,
          dispatch: {
            kind: "fs.write",
            spec: {
              path: rel,
              text: body,
              expectedPreimageDigest: exists ? sha256Hex(current) : null,
            },
          },
        });
        if (result.verdict !== "settled") {
          throw new Error(`[effect-host-kernel] transcript append kernel write not settled (verdict ${result.verdict})`);
        }
      };
      const block = formatMarkdownMessage(opts.message);
      if (!exists) {
        const header = formatMarkdownTranscriptHeader({
          sessionId: opts.sessionId,
          title: opts.meta?.title,
          model: opts.meta?.model,
          startedAt: opts.meta?.startedAt,
        });
        await writeBody(header + block);
        cursors.set(key, from + 1);
        return { attempted: true, written: true, path: file, appended: 1, created: true } satisfies SyncMarkdownTranscriptResult;
      }
      await writeBody(current + block);
      cursors.set(key, from + 1);
      return { attempted: true, written: true, path: file, appended: 1, created: false } satisfies SyncMarkdownTranscriptResult;
    });
  } catch (err) {
    return {
      attempted: true,
      written: false,
      path: file,
      appended: 0,
      created: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Routed per-event append (ruling 1388): when a trusted route is
 * registered for this workspace, returns the chained guarded append;
 * otherwise undefined (caller falls back to the sync append path).
 */
export function appendMarkdownTranscriptEventRouted(opts: {
  workspace: string;
  sessionId: string;
  message: ChatMsg;
  meta?: Omit<MarkdownTranscriptMeta, "sessionId">;
  env?: Record<string, string | undefined>;
}): Promise<SyncMarkdownTranscriptResult> | undefined {
  const route = trustedTranscriptRoute(opts.workspace);
  if (route === undefined) return undefined;
  const task = transcriptWriteChain.then(async () => {
    try {
      return await appendMarkdownTranscriptEventGuarded(route.kernel, opts);
    } catch (err) {
      return {
        attempted: true,
        written: false,
        path: markdownTranscriptPath(opts.workspace, opts.sessionId),
        appended: 0,
        created: false,
        error: err instanceof Error ? err.message : String(err),
      } satisfies SyncMarkdownTranscriptResult;
    }
  });
  transcriptWriteChain = task.then(() => undefined);
  return task;
}
/**
 * Append exactly ONE chat message (`## role` section) as its conversation
 * event happens. Shares the cursor with `syncMarkdownTranscript`, so the
 * per-turn full-history mirror sees these sections as already written and does
 * not duplicate them. The caller passes the message at index `cursor` (use
 * `markdownTranscriptCursor` to read it); the cursor advances by one on every
 * successful append.
 *
 * Fail-closed: if the in-process cursor is ahead of a missing file (a restored
 * session whose default-path transcript was not materialised), the append is
 * REFUSED rather than writing a one-section file with an inconsistent cursor.
 */
export function appendMarkdownTranscriptEvent(opts: {
  workspace: string;
  sessionId: string;
  message: ChatMsg;
  meta?: Omit<MarkdownTranscriptMeta, "sessionId">;
  env?: Record<string, string | undefined>;
}): SyncMarkdownTranscriptResult {
  const file = markdownTranscriptPath(opts.workspace, opts.sessionId);
  const env = opts.env ?? process.env;
  if (!markdownTranscriptEnabled(env)) {
    return { attempted: false, written: false, path: file, appended: 0, created: false };
  }
  // Ruling 1188: under EffectHost-on skip ambient Bun transcript append (OwnerLog route OPEN).
  if (effectHostKernelMode(env as NodeJS.ProcessEnv) !== "off") {
    return { attempted: true, written: false, path: file, appended: 0, created: false };
  }
  try {
    // P0-3/1040: Bun R170 fence around markdown transcript event append (EffectHost off only).
    return withEffectR170BunMutationFenceSync(opts.workspace, () => {
      ensureWorkspaceStateDir(opts.workspace);
      const dir = path.dirname(file);
      ensurePrivateDir(dir);

      const key = markdownTranscriptCursorKey(opts.workspace, opts.sessionId);
      const exists = existsSync(file);
      const from = cursors.get(key) ?? (exists ? countMarkdownMessageSections(readFileSync(file, "utf8")) : 0);
      if (!exists && from > 0) {
        return {
          attempted: true,
          written: false,
          path: file,
          appended: 0,
          created: false,
          error: "transcript file is missing after its cursor advanced; refusing to append with an inconsistent cursor",
        };
      }
      const block = formatMarkdownMessage(opts.message);
      if (!exists) {
        const header = formatMarkdownTranscriptHeader({
          sessionId: opts.sessionId,
          title: opts.meta?.title,
          model: opts.meta?.model,
          startedAt: opts.meta?.startedAt,
        });
        writeFileSync(file, header + block, { mode: 0o600 });
        chmodPrivateFile(file);
        cursors.set(key, from + 1);
        return { attempted: true, written: true, path: file, appended: 1, created: true };
      }
      appendFileSync(file, block, { mode: 0o600 });
      chmodPrivateFile(file);
      cursors.set(key, from + 1);
      return { attempted: true, written: true, path: file, appended: 1, created: false };
    });
  } catch (err) {
    return {
      attempted: true,
      written: false,
      path: file,
      appended: 0,
      created: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
