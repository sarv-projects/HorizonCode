/**
 * session.ts — the durable conversation.
 *
 * One SQLite database per workspace at `<workspace>/.hz/state/hzcode.db`
 * (canonical, docs/12 §4.1) or `<workspace>/.hzcode/db.sqlite` (legacy, honoured
 * in place — see paths.ts) holds the sessions and the messages that make up their
 * history. The event log in the kernel state directory is the audit trail; this
 * database is the readable transcript the agent loop rebuilds its context from.
 *
 * Opening is fail-closed about corruption. A present-but-empty file — the shape
 * a crash or a bad truncate leaves behind, which SQLite would otherwise treat
 * as a brand-new database — or a file SQLite rejects with "file is not a
 * database"/"database disk image is malformed" on the one integrity probe this
 * constructor runs is renamed `<db>.corrupt-<epochMillis>` (with its `-wal` and
 * `-shm` sidecars), and a fresh database takes its place; the store then
 * carries `recovered: { quarantined: <new path> }`. A missing file is the
 * normal fresh-create path, a healthy database is never quarantined, and
 * `recovered` stays `null`.
 *
 * State is owner-only (docs/03 D12): after every open (Unix only, umask-proof,
 * best-effort) the state directory is chmod 0700 and the database with its WAL
 * sidecars 0600, so an older loose-mode file is tightened the next time it is
 * opened.
 */

import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import * as path from "node:path";
import type { ChatContentPart, ChatMsg, SessionToolAccess, SessionToolSummary, ToolCall } from "../contracts";
import { contentForStorage, contentFromStorage } from "./chat-content";
import { maskSecrets } from "./compaction";
import { newId, nowIso } from "../contracts";
import { effectHostKernelMode } from "./effect-kernel-mutation-route";
import { withEffectR170BunMutationFenceSync } from "./effect-r170-bun-mutation-fence";
import { withFileLock, withFileLockSync } from "./file-lock";
import type { KernelClient } from "./kernel-client";
import { isPathInsideRoot, isSamePath } from "./path-containment";
import { chmodSqliteFiles, sessionDbPath, setOwnerOnly } from "./paths";
import { migrateSessionDb } from "./session-migrate";
import { parsePermissionMode, type PermissionMode } from "./permission-mode";
import {
  reindexSessionSearch,
  removeSessionSearch,
  searchSessions as ftsSearchSessions,
  upsertSessionSearch,
} from "./session-search";

export interface SessionInfo {
  id: string;
  title: string;
  created: string;
  updated: string;
  /** Stored posture at creation/fork (nullable for legacy rows; docs/12 S-46 reduced). */
  permissionMode?: PermissionMode;
  /** Present only on a fork (session.ts forkSession): where it came from. */
  forkedFrom?: SessionFork;
}

/** Fork lineage stored on the child row; the parent is never modified. */
export interface SessionFork {
  sessionId: string;
  /** Parent messages copied (after the boundary-safe cut). */
  messageIndex: number;
  /** The parent stream's last seq when the fork was taken (0 = no events). */
  parentSeq: number;
}

/** What an open found and had to recover from; `null` on a healthy open. */
export interface SessionRecovery {
  /** Where the corrupt database was moved (`<db>.corrupt-<epochMillis>`). */
  quarantined: string;
}

/** Owner-only modes for the state dir and the database files (docs/03 D12). */
const STATE_DIR_MODE = 0o700;
const STATE_FILE_MODE = 0o600;

/** SQLite's two "this file is not a healthy database" messages. */
function isCorruptDatabaseError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /file is not a database|database disk image is malformed/i.test(message);
}

/**
 * Quarantine a corrupt database: rename it — and its WAL sidecars, when present
 * — aside so the bytes survive for inspection, and return the new path. The
 * caller creates the fresh database afterwards.
 */
function quarantineDatabase(dbPath: string): string {
  const dest = `${dbPath}.corrupt-${Date.now()}`;
  renameSync(dbPath, dest);
  for (const suffix of ["-wal", "-shm"]) {
    const sidecar = `${dbPath}${suffix}`;
    if (existsSync(sidecar)) {
      try {
        renameSync(sidecar, `${dest}${suffix}`);
      } catch {
        /* sidecar vanished concurrently */
      }
    }
  }
  return dest;
}

interface MessageRow {
  role: string;
  content: string;
  meta: string | null;
}

/** A full message row, as the mid-turn repair reads and rewrites it. */
interface RepairRow {
  id: string;
  role: string;
  content: string | null;
  ts: string;
  meta: string | null;
}

interface SessionRow {
  id: string;
  title: string;
  created: string;
  updated: string;
  forked_from?: string | null;
  fork_index?: number | null;
  fork_seq?: number | null;
  permission_mode?: string | null;
}

const SESSION_COLS = "id, title, created, updated, forked_from, fork_index, fork_seq, permission_mode";

function rowToInfo(row: SessionRow): SessionInfo {
  const info: SessionInfo = { id: row.id, title: row.title, created: row.created, updated: row.updated };
  const parsedMode = parsePermissionMode(row.permission_mode ?? undefined);
  if (parsedMode !== undefined) info.permissionMode = parsedMode;
  if (typeof row.forked_from === "string" && row.forked_from !== "") {
    info.forkedFrom = {
      sessionId: row.forked_from,
      messageIndex: row.fork_index ?? 0,
      parentSeq: row.fork_seq ?? 0,
    };
  }
  return info;
}

interface MessageMeta {
  toolCallId?: string;
  toolName?: string;
  toolCalls?: ToolCall[];
  /** ADDITIVE: multimodal parts when `content` column holds flattened text only. */
  contentParts?: ChatContentPart[];
  /** ADDITIVE: signed thinking echo fields, replayed by toAnthropicMessages. */
  thinking?: string;
  thinkingSignature?: string;
  redactedThinking?: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  title TEXT,
  created TEXT,
  updated TEXT
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  role TEXT,
  content TEXT,
  ts TEXT,
  meta TEXT
);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages (session_id, ts);
-- NF-071: the durable per-session admission FIFO (semantics in admission.ts).
-- Additive and migration-safe: CREATE TABLE IF NOT EXISTS on every open.
CREATE TABLE IF NOT EXISTS admissions (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  input TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('queued','running','done','unknown','failed','cancelled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  evidence TEXT
);
CREATE INDEX IF NOT EXISTS idx_admissions_session ON admissions (session_id);
-- Cross-process exclusive ownership of a LIVE session (semantics in
-- session-owner.ts). One row per held session; released on runtime close/exit.
-- A crash leaves the row behind, and pid + boot id + /proc start-ticks prove
-- whether the writer is still alive before anyone may take over. Additive and
-- migration-safe: CREATE TABLE IF NOT EXISTS on every open.
CREATE TABLE IF NOT EXISTS session_owners (
  session_id TEXT PRIMARY KEY,
  pid INTEGER NOT NULL,
  boot_id TEXT,
  start_ticks INTEGER,
  epoch TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  host TEXT
);
`;

function parseMeta(raw: string | null): MessageMeta {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (value === null || typeof value !== "object") return {};
    return value as MessageMeta;
  } catch {
    return {};
  }
}

function isToolCall(value: unknown): value is ToolCall {
  if (value === null || typeof value !== "object") return false;
  const call = value as Partial<ToolCall>;
  return typeof call.id === "string" && typeof call.name === "string";
}

/**
 * What a repaired (interrupted) tool call tells the model.
 *
 * A crash or SIGKILL between "append the assistant message with its tool calls"
 * and "append the tool result" leaves the transcript with a call that is never
 * answered. Every real provider refuses to replay that history — OpenAI answers
 * `Invalid 'messages': assistant tool_call 'c1' (shell) has no following tool
 * message`, Anthropic rejects a `tool_use` with no `tool_result` — so the
 * session is permanently unusable: every later turn fails the same way, and the
 * only escape is abandoning it.
 *
 * The repair states the honest answer rather than a convenient one. The effect
 * may genuinely have happened (the process could have died after the write
 * landed), so the result is UNKNOWN — the same vocabulary the run exit already
 * uses — and the model is told to verify rather than to assume either way.
 * Fabricating "the tool failed" would be as wrong as fabricating a success.
 */
export function interruptedToolResult(toolName: string): string {
  const name = typeof toolName === "string" && toolName !== "" ? toolName : "the tool";
  return (
    `UNKNOWN: the run was interrupted while ${name} was executing (the process died), so no result was recorded. ` +
    `The effect may or may not have happened. Check the actual state (re-read the file, re-run the command, inspect the diff) before relying on it, ` +
    `and do not assume ${name} did or did not run.`
  );
}

/**
 * C-8 reduced: unanswered tool calls on the **last** assistant message — the
 * tail that must be executed or repaired before the next provider dispatch.
 */
export function unpairedToolCallTail(messages: readonly ChatMsg[]): ToolCall[] {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg === undefined || msg.role !== "assistant") continue;
    const calls = msg.toolCalls ?? [];
    if (calls.length === 0) continue;
    const answered = new Set<string>();
    for (let j = i + 1; j < messages.length; j += 1) {
      const follow = messages[j];
      if (follow === undefined || follow.role !== "tool") break;
      const id = follow.toolCallId;
      if (typeof id === "string" && id !== "") answered.add(id);
    }
    return calls.filter((call) => !answered.has(call.id));
  }
  return [];
}

export function strictToolResultPairingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.HZ_STRICT_TOOL_PAIRING?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on" || raw === "yes";
}

/**
 * Strict tool-use / tool-result pairing invariant for evals and training harnesses.
 * Throws `HZ_STRICT_TOOL_PAIRING_VIOLATION` on any unanswered assistant tool_call
 * or orphan tool_result message instead of inserting synthetic placeholders.
 */
export function assertStrictToolResultPairing(messages: readonly ChatMsg[]): void {
  const issues: string[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (m === undefined) continue;
    if (m.role === "tool") {
      issues.push(`orphan tool_result at index ${i} (${m.toolCallId ?? "missing-id"})`);
      continue;
    }
    if (m.role !== "assistant" || !m.toolCalls || m.toolCalls.length === 0) continue;
    const declared = new Set(m.toolCalls.map((c) => c.id));
    const answered = new Set<string>();
    let j = i + 1;
    while (j < messages.length && messages[j]?.role === "tool") {
      const tr = messages[j]!;
      const id = tr.toolCallId ?? "";
      if (id === "" || !declared.has(id)) {
        issues.push(`orphan tool_result at index ${j} (${id || "missing-id"})`);
      } else if (answered.has(id)) {
        issues.push(`duplicate tool_result at index ${j} (${id})`);
      } else {
        answered.add(id);
      }
      j += 1;
    }
    for (const call of m.toolCalls) {
      if (!answered.has(call.id)) {
        issues.push(`dangling tool_use ${call.name}#${call.id} at index ${i}`);
      }
    }
    i = j - 1;
  }
  if (issues.length > 0) {
    throw new Error(`HZ_STRICT_TOOL_PAIRING_VIOLATION: ${issues.join("; ")}`);
  }
}

/**
 * The minimum a row needs for the boundary computation: its role and the tool
 * calls an assistant message declared (the only two facts the cut depends on).
 * `safeTruncationBoundary` takes this shape so it is a PURE function of the
 * transcript's structure — unit-testable with hand-built rows, no DB.
 */
export interface BoundaryRow {
  role: string;
  /** Call ids this assistant message declared (empty for every other role). */
  toolCallIds: readonly string[];
}

/**
 * Compute a provider-replayable truncation boundary: the number of leading rows
 * to KEEP so the kept prefix never ends between an assistant message that
 * carries tool calls and the tool-result rows that answer it.
 *
 * The naive cut keeps the first `keepCount` rows (clamped to [0, rows.length]).
 * That is unsafe when it lands INSIDE a tool-call group — after an assistant
 * message with tool calls but before all of its answering tool rows — because
 * the kept prefix would then hold an assistant `tool_call` with no following
 * tool result, exactly the dangling-call shape `repairDanglingToolCalls` and
 * every real provider reject. When the naive cut is unsafe the boundary is
 * moved EARLIER, to just before that assistant message, so the group is kept or
 * dropped whole. The result is always in [0, naive]: truncation only ever keeps
 * fewer rows to stay safe, never more.
 *
 * Pure: identical rows and keepCount give an identical number, with no I/O.
 */
export function safeTruncationBoundary(rows: readonly BoundaryRow[], keepCount: number): number {
  const total = rows.length;
  const naive = Number.isFinite(keepCount) ? Math.max(0, Math.min(Math.floor(keepCount), total)) : total;
  if (naive === 0 || naive === total) return naive;

  // The cut lands just after row index `naive - 1`. Walk back over the tool
  // rows immediately preceding the cut to find the assistant message they
  // answer; if that assistant declared tool calls and any of its answering tool
  // rows fall on the dropped side of the cut, the group is split — move the
  // boundary to before that assistant message.
  let assistantIdx = naive - 1;
  while (assistantIdx >= 0 && (rows[assistantIdx] as BoundaryRow).role === "tool") assistantIdx -= 1;
  if (assistantIdx < 0) return naive;
  const assistant = rows[assistantIdx] as BoundaryRow;
  if (assistant.role !== "assistant" || assistant.toolCallIds.length === 0) return naive;

  // How many tool rows actually follow this assistant message in the full
  // transcript? If the kept prefix would not include all of them, the group is
  // split and the cut must fall before the assistant message instead.
  let groupEnd = assistantIdx + 1;
  while (groupEnd < total && (rows[groupEnd] as BoundaryRow).role === "tool") groupEnd += 1;
  // `naive` keeps rows [0, naive); the group occupies (assistantIdx, groupEnd).
  // Safe only when the whole group is kept, i.e. naive >= groupEnd.
  if (naive >= groupEnd) return naive;
  return assistantIdx;
}

/** Rows -> ChatMsg, restoring the fields the providers need to replay a turn. */
function isContentPart(value: unknown): value is ChatContentPart {
  if (value === null || typeof value !== "object") return false;
  const t = (value as { type?: unknown }).type;
  return t === "text" || t === "image_url" || t === "image";
}

export function rowToChatMsg(row: MessageRow): ChatMsg {
  const role: ChatMsg["role"] =
    row.role === "system" || row.role === "assistant" || row.role === "tool" ? row.role : "user";
  const meta = parseMeta(row.meta);
  const parts = Array.isArray(meta.contentParts) ? meta.contentParts.filter(isContentPart) : [];
  const msg: ChatMsg = { role, content: contentFromStorage(row.content, parts.length > 0 ? parts : undefined) };
  if (typeof meta.toolCallId === "string" && meta.toolCallId !== "") msg.toolCallId = meta.toolCallId;
  if (typeof meta.toolName === "string" && meta.toolName !== "") msg.toolName = meta.toolName;
  if (Array.isArray(meta.toolCalls)) {
    const calls = meta.toolCalls.filter(isToolCall).map((call) => ({
      id: call.id,
      name: call.name,
      arguments: typeof call.arguments === "string" ? call.arguments : "",
    }));
    if (calls.length > 0) msg.toolCalls = calls;
  }
  // ADDITIVE: restore signed thinking replay fields. Absent/legacy meta leaves
  // the message byte-identical to the pre-echo shape.
  if (typeof meta.thinking === "string" && meta.thinking !== "") msg.thinking = meta.thinking;
  if (typeof meta.thinkingSignature === "string" && meta.thinkingSignature !== "") {
    msg.thinkingSignature = meta.thinkingSignature;
  }
  if (typeof meta.redactedThinking === "string" && meta.redactedThinking !== "") {
    msg.redactedThinking = meta.redactedThinking;
  }
  return msg;
}

function metaFor(msg: ChatMsg): string | null {
  const meta: MessageMeta = {};
  const stored = contentForStorage(maskStoredMessage(msg.content));
  if (stored.parts && stored.parts.length > 0) meta.contentParts = stored.parts;
  if (msg.toolCallId) meta.toolCallId = msg.toolCallId;
  if (msg.toolName) meta.toolName = msg.toolName;
  if (msg.toolCalls && msg.toolCalls.length > 0) {
    meta.toolCalls = msg.toolCalls.map((call) => ({ ...call, arguments: maskSecrets(call.arguments) }));
  }
  if (msg.thinking) meta.thinking = maskSecrets(msg.thinking);
  if (msg.thinkingSignature) meta.thinkingSignature = msg.thinkingSignature;
  if (msg.redactedThinking) meta.redactedThinking = msg.redactedThinking;
  return Object.keys(meta).length > 0 ? JSON.stringify(meta) : null;
}

/** Redact sensitive text before it reaches the durable message/search stores. */
function maskStoredMessage(content: ChatMsg["content"]): ChatMsg["content"] {
  if (typeof content === "string") return maskSecrets(content);
  return content.map((part) => part.type === "text" ? { ...part, text: maskSecrets(part.text) } : part);
}

/** R170 reconcile barrier callback checked before mutating SQLite writes. */
export type ReconcileBarrierCheckFn = () => { blocked: boolean; unresolvedIds?: string[]; reason?: string };

let activeReconcileBarrierCheck: ReconcileBarrierCheckFn | undefined;

/** Register or clear the process-wide R170 reconcile barrier check used by direct SQLite writers. */
export function setGlobalReconcileBarrierCheck(fn: ReconcileBarrierCheckFn | undefined): void {
  activeReconcileBarrierCheck = fn;
}

/**
 * Enforce the R170 SQLite reconcile barrier before any direct SQLite write.
 * When `HZ_R170_SQLITE_BARRIER !== "0"`, checks any registered reconcile barrier
 * and throws `HZ_R170_LATCH_BLOCKED` if `{ blocked: true }`; when explicitly set
 * to `"1"`, also fails closed if no barrier check is registered.
 */
export function assertSqliteReconcileBarrierClear(
  operation: string,
  checkOverride?: ReconcileBarrierCheckFn,
): void {
  if (process.env.HZ_R170_SQLITE_BARRIER === "0") return;
  const check = checkOverride ?? activeReconcileBarrierCheck;
  if (!check) {
    if (process.env.HZ_R170_SQLITE_BARRIER === "1") {
      throw new Error(
        `HZ_R170_LATCH_BLOCKED: SQLite mutation '${operation}' refused because HZ_R170_SQLITE_BARRIER=1 is set with no reconcile barrier check registered`,
      );
    }
    return;
  }
  const status = check();
  if (status?.blocked) {
    const ids =
      Array.isArray(status.unresolvedIds) && status.unresolvedIds.length > 0
        ? ` (unresolved: ${status.unresolvedIds.join(", ")})`
        : "";
    const reason = typeof status.reason === "string" && status.reason !== "" ? ` (${status.reason})` : "";
    throw new Error(
      `HZ_R170_LATCH_BLOCKED: SQLite mutation '${operation}' refused while reconcile barrier is latched UNKNOWN${ids}${reason}`,
    );
  }
}

const SESSION_SQL_LOCK_SUFFIX = ".session-sql.lock";
const SESSION_SQL_CHUNK_SIZE = 128;

type SessionSqliteStatement = { sql: string; params: unknown[] };

let sessionStoreRoute: { kernel: KernelClient; workspace: string } | undefined;
let sessionStoreWriteChain: Promise<void> = Promise.resolve();

/** Register the trusted kernel OwnerLog route for SessionStore SQLite mutations. */
export function setSessionStoreRoute(kernel: KernelClient, workspace: string): void {
  sessionStoreRoute = { kernel, workspace };
}

/** Clear the registered SessionStore kernel route (tests / shutdown). */
export function clearSessionStoreRouteForTests(): void {
  sessionStoreRoute = undefined;
}

/** Drain pending kernel-routed SessionStore SQLite writes (tests / shutdown). */
export function flushSessionStoreWrites(): Promise<void> {
  return sessionStoreWriteChain;
}

/** Return the active trusted SessionStore kernel route for `workspace`, when available. */
export function trustedSessionStoreRoute(
  workspace: string,
): { kernel: KernelClient; workspace: string } | undefined {
  return sessionStoreRoute !== undefined &&
    sessionStoreRoute.kernel.mode === "trusted" &&
    effectHostKernelMode(process.env) !== "off" &&
    isSamePath(sessionStoreRoute.workspace, workspace)
    ? sessionStoreRoute
    : undefined;
}

/** Execute a batch of SQLite statements against the workspace session DB via kernel `sqlite.exec` OwnerLog. */
const sessionDbDigestCache = new Map<string, { size: number; mtimeMs: number; digest: string }>();

function cachedSessionDbDigest(dbPath: string): string | null {
  if (!existsSync(dbPath)) {
    sessionDbDigestCache.delete(dbPath);
    return null;
  }
  try {
    const st = statSync(dbPath);
    const cached = sessionDbDigestCache.get(dbPath);
    if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
      return cached.digest;
    }
    const digest = createHash("sha256").update(readFileSync(dbPath)).digest("hex");
    sessionDbDigestCache.set(dbPath, { size: st.size, mtimeMs: st.mtimeMs, digest });
    return digest;
  } catch {
    sessionDbDigestCache.delete(dbPath);
    const current = existsSync(dbPath) ? readFileSync(dbPath) : null;
    return current !== null ? createHash("sha256").update(current).digest("hex") : null;
  }
}

export async function executeSessionStoreStatements(
  kernel: KernelClient,
  workspace: string,
  statements: SessionSqliteStatement[],
): Promise<void> {
  if (statements.length === 0) return;
  const dbPath = sessionDbPath(workspace);
  if (!isPathInsideRoot(workspace, dbPath) || isSamePath(dbPath, workspace)) {
    throw new Error("[effect-host-kernel] session-store sqlite refused: database outside workspace");
  }
  const rel = path.relative(path.resolve(workspace), path.resolve(dbPath));
  mkdirSync(path.dirname(dbPath), { recursive: true });
  await withFileLock(`${dbPath}${SESSION_SQL_LOCK_SUFFIX}`, async () => {
    for (let i = 0; i < statements.length; i += SESSION_SQL_CHUNK_SIZE) {
      const chunk = statements.slice(i, i + SESSION_SQL_CHUNK_SIZE);
      const expectedPreimageDigest = cachedSessionDbDigest(dbPath);
      const result = await kernel.executeEffect({
        effectId: `session-sql-${randomBytes(8).toString("hex")}`,
        sandboxRoot: workspace,
        dispatch: {
          kind: "sqlite.exec",
          spec: {
            path: rel,
            statements: chunk,
            expectedPreimageDigest,
          },
        },
      });
      if (result.verdict !== "settled") {
        sessionDbDigestCache.delete(dbPath);
        throw new Error(`[effect-host-kernel] session-store kernel write not settled (${result.verdict})`);
      }
      if (typeof result.contentDigest === "string" && result.contentDigest !== "") {
        try {
          const st = statSync(dbPath);
          sessionDbDigestCache.set(dbPath, { size: st.size, mtimeMs: st.mtimeMs, digest: result.contentDigest });
        } catch {
          sessionDbDigestCache.delete(dbPath);
        }
      } else {
        sessionDbDigestCache.delete(dbPath);
      }
    }
    try {
      chmodSqliteFiles(dbPath);
    } catch {
      /* best effort */
    }
  });
}

/**
 * True when SessionStore SQLite mutations are actively routed through the
 * trusted kernel `sqlite.exec` OwnerLog route (and EffectHost is enabled).
 * False when unrouted or running on the ambient Bun R170 fence fallback.
 */
export function sessionStoreMutationIsOwnerLog(workspace?: string): boolean {
  if (workspace !== undefined) {
    return trustedSessionStoreRoute(workspace) !== undefined;
  }
  return (
    sessionStoreRoute !== undefined &&
    sessionStoreRoute.kernel.mode === "trusted" &&
    effectHostKernelMode(process.env) !== "off"
  );
}

export class SessionStore {
  readonly workspace: string;
  readonly dbPath: string;
  private reconcileBarrierCheck?: ReconcileBarrierCheckFn;
  private _lastWriteError?: Error;
  private pendingGen = 0;

  /** Most recent async kernel-routed SQLite write failure, cleared on the next successful write. */
  get lastWriteError(): Error | undefined {
    return this._lastWriteError;
  }
  private readonly pendingSessions = new Map<string, { info: SessionInfo; gen: number }>();
  private readonly pendingDeleted = new Map<string, number>();
  private readonly pendingMessages = new Map<string, { rows: RepairRow[]; gen: number }>();
  /**
   * The shared SQLite handle. Public so additive stores in this directory can
   * use the same database — the NF-071 admission FIFO (`admission.ts`) reads
   * and writes the `admissions` table, and `session-owner.ts` holds the
   * `session_owners` lease, through it. Schema creation stays in this class, so
   * a reopened store always migrates before anyone else touches it.
   */
  readonly db: Database;

  /**
   * Set when this open quarantined a corrupt database (see the module header);
   * `null` on every healthy open, including a fresh create. A caller that
   * surfaces it must tell the human the transcript moved to `quarantined`.
   */
  readonly recovered: SessionRecovery | null;

  constructor(workspace: string) {
    this.workspace = workspace;
    // Canonical `<workspace>/.hz/state/hzcode.db`, or the legacy
    // `<workspace>/.hzcode/db.sqlite` in place (paths.ts owns the rule).
    this.dbPath = sessionDbPath(workspace);
    const dir = path.dirname(this.dbPath);
    mkdirSync(dir, { recursive: true });
    // Docs/03 D12: the state directory and everything in it are owner-only.
    setOwnerOnly(dir, STATE_DIR_MODE);

    let recovered: SessionRecovery | null = null;
    let openedDb!: Database;
    // Cross-process: serialize 0-byte quarantine, corrupt-DB recovery, and schema
    // migration under one lock so a concurrent opener never mistakes a fresh
    // process's newly-created 0-byte file for corruption. Outer Bun R170 fence
    // (EffectHost-on, **1007**) serializes open/migrate with cooperating writers.
    withEffectR170BunMutationFenceSync(this.workspace, () => {
    withFileLockSync(`${this.dbPath}.migrate.lock`, () => {
      // A present-but-empty file is the silent-loss shape: SQLite would treat it
      // as a brand-new database, so nothing downstream could tell the transcript
      // was lost. Quarantine it before opening. A missing file is the normal
      // fresh-create path and is left to `new Database(..., { create: true })`.
      if (existsSync(this.dbPath) && statSync(this.dbPath).size === 0) {
        recovered = { quarantined: quarantineDatabase(this.dbPath) };
      }

      let db: Database | undefined;
      try {
        db = new Database(this.dbPath, { create: true });
        // Set busy_timeout BEFORE the integrity probe so concurrent openers wait
        // instead of throwing SQLITE_BUSY during startup.
        try {
          db.exec("PRAGMA busy_timeout = 5000;");
        } catch {
          /* best effort */
        }
        // The single integrity probe at open: the empty-file shape was handled
        // above; every other corrupt shape surfaces here (SQLite validates the
        // header and reads page 1 / the schema table). A healthy open pays one
        // cheap query.
        db.exec("SELECT count(*) FROM sqlite_master;");
      } catch (err) {
        if (!isCorruptDatabaseError(err)) throw err;
        try {
          db?.close();
        } catch {
          /* the handle never opened */
        }
        db = undefined;
        recovered = { quarantined: quarantineDatabase(this.dbPath) };
      }
      openedDb = db ?? new Database(this.dbPath, { create: true });

      // Two hzcode windows may share a workspace: wait instead of failing.
      try {
        openedDb.exec("PRAGMA busy_timeout = 5000;");
        // RC-16(e) / docs/12 §4.3: strict durability is the default. WAL keeps
        // readers unblocked beside the writer; synchronous=FULL fsyncs every
        // commit, so a committed transcript survives a crash. Both are set on
        // every open (migration-safe: an existing rollback-journal database is
        // converted in place; a database already in WAL stays there).
        openedDb.exec("PRAGMA journal_mode = WAL;");
        openedDb.exec("PRAGMA synchronous = FULL;");
      } catch {
        /* pragma support is best-effort */
      }
      openedDb.exec(SCHEMA);
      // Fork lineage columns: additive, nullable, migration-safe (an older
      // database gains them in place; a session that is not a fork keeps NULLs).
      const have = new Set(
        (openedDb.query("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map((c) => c.name),
      );
      if (!have.has("forked_from")) openedDb.exec("ALTER TABLE sessions ADD COLUMN forked_from TEXT");
      if (!have.has("fork_index")) openedDb.exec("ALTER TABLE sessions ADD COLUMN fork_index INTEGER");
      if (!have.has("fork_seq")) openedDb.exec("ALTER TABLE sessions ADD COLUMN fork_seq INTEGER");
      if (!have.has("permission_mode")) openedDb.exec("ALTER TABLE sessions ADD COLUMN permission_mode TEXT");
      migrateSessionDb(openedDb);
    });
    });
    this.db = openedDb;
    this.recovered = recovered;

    // Owner-only state, applied after the schema and WAL pragmas so the file
    // and any sidecar they created are covered. Re-applied on every open, so a
    // loose older file is tightened the next time it is touched.
    setOwnerOnly(this.dbPath, STATE_FILE_MODE);
    setOwnerOnly(`${this.dbPath}-wal`, STATE_FILE_MODE);
    setOwnerOnly(`${this.dbPath}-shm`, STATE_FILE_MODE);
  }

  /**
   * Register an optional R170 reconcile barrier check. When
   * `process.env.HZ_R170_SQLITE_BARRIER !== "0"` and this check returns
   * `{ blocked: true }`, mutating SQLite writes throw `HZ_R170_LATCH_BLOCKED`.
   */
  setReconcileBarrierCheck(fn: ReconcileBarrierCheckFn | undefined): void {
    this.reconcileBarrierCheck = fn;
    setGlobalReconcileBarrierCheck(fn);
  }

  /** Public barrier guard hook for companion SQLite writers sharing this store. */
  guardWrite(operation: string): void {
    this.assertReconcileBarrierClear(operation);
  }

  private assertReconcileBarrierClear(operation: string): void {
    assertSqliteReconcileBarrierClear(operation, this.reconcileBarrierCheck);
  }

  /** EffectHost-on advisory Bun R170 fence for SessionStore SQLite writers (**1007**–**1010**). */
  private withBunMutationFence<T>(fn: () => T): T {
    return withEffectR170BunMutationFenceSync(this.workspace, fn);
  }

  private nextPendingGen(): number {
    this.pendingGen += 1;
    return this.pendingGen;
  }

  private static readonly MAX_PENDING_ENTRIES = 64;

  private evictOverflowPending(): void {
    const cap = SessionStore.MAX_PENDING_ENTRIES;
    while (this.pendingSessions.size > cap) {
      const oldest = this.pendingSessions.keys().next().value;
      if (oldest === undefined) break;
      this.pendingSessions.delete(oldest);
    }
    while (this.pendingMessages.size > cap) {
      const oldest = this.pendingMessages.keys().next().value;
      if (oldest === undefined) break;
      this.pendingMessages.delete(oldest);
    }
    while (this.pendingDeleted.size > cap) {
      const oldest = this.pendingDeleted.keys().next().value;
      if (oldest === undefined) break;
      this.pendingDeleted.delete(oldest);
    }
  }

  private enqueueKernelSql(
    route: { kernel: KernelClient; workspace: string },
    statements: SessionSqliteStatement[],
    sessionId: string,
    gen: number,
  ): void {
    const k = route.kernel;
    const ws = route.workspace;
    sessionStoreWriteChain = sessionStoreWriteChain.then(async () => {
      let settled = false;
      try {
        await executeSessionStoreStatements(k, ws, statements);
        settled = true;
        this._lastWriteError = undefined;
      } catch (err) {
        const writeErr = err instanceof Error ? err : new Error(String(err));
        this._lastWriteError = writeErr;
        console.error(
          `[session] kernel sqlite write failed for ${sessionId}; keeping bounded pending in-memory view:`,
          writeErr.message,
        );
      } finally {
        if (settled) {
          if (this.pendingSessions.get(sessionId)?.gen === gen) {
            this.pendingSessions.delete(sessionId);
          }
          if (this.pendingMessages.get(sessionId)?.gen === gen) {
            this.pendingMessages.delete(sessionId);
          }
          if (this.pendingDeleted.get(sessionId) === gen) {
            this.pendingDeleted.delete(sessionId);
          }
        } else {
          this.evictOverflowPending();
        }
      }
    });
  }

  private readMessageRows(sessionId: string): RepairRow[] {
    if (this.pendingDeleted.has(sessionId)) return [];
    const pending = this.pendingMessages.get(sessionId);
    if (pending !== undefined) return [...pending.rows];
    return this.db
      .query("SELECT id, role, content, ts, meta FROM messages WHERE session_id = ? ORDER BY rowid ASC")
      .all(sessionId) as RepairRow[];
  }

  /** Kernel-routed async session creation (propagates kernel policy refusals). */
  async createSessionGuarded(
    kernel: KernelClient,
    title = "New chat",
    opts: { permissionMode?: PermissionMode } = {},
  ): Promise<SessionInfo> {
    this.assertReconcileBarrierClear("createSessionGuarded");
    const now = nowIso();
    const session: SessionInfo = {
      id: newId(),
      title,
      created: now,
      updated: now,
    };
    if (opts.permissionMode !== undefined) session.permissionMode = opts.permissionMode;
    await executeSessionStoreStatements(kernel, this.workspace, [
      {
        sql: "INSERT INTO sessions (id, title, created, updated, permission_mode) VALUES (?, ?, ?, ?, ?)",
        params: [session.id, session.title, session.created, session.updated, opts.permissionMode ?? null],
      },
    ]);
    this.refreshSearchIndex(session.id);
    return session;
  }

  /** Kernel-routed async message append (propagates kernel policy refusals). */
  async appendMessageGuarded(kernel: KernelClient, sessionId: string, msg: ChatMsg): Promise<string> {
    this.assertReconcileBarrierClear("appendMessageGuarded");
    const id = newId();
    const ts = nowIso();
    const stored = contentForStorage(msg.content);
    await executeSessionStoreStatements(kernel, this.workspace, [
      {
        sql: "INSERT INTO messages (id, session_id, role, content, ts, meta) VALUES (?, ?, ?, ?, ?, ?)",
        params: [id, sessionId, msg.role, stored.storedText, ts, metaFor(msg)],
      },
      {
        sql: "UPDATE sessions SET updated = ? WHERE id = ?",
        params: [ts, sessionId],
      },
    ]);
    if (msg.role === "user" || msg.role === "assistant") this.refreshSearchIndex(sessionId);
    return id;
  }

  /** Kernel-routed async session delete (propagates kernel policy refusals). */
  async deleteSessionGuarded(kernel: KernelClient, sessionId: string): Promise<boolean> {
    this.assertReconcileBarrierClear("deleteSessionGuarded");
    const existing = this.getSession(sessionId);
    if (!existing) return false;
    await executeSessionStoreStatements(kernel, this.workspace, [
      { sql: "DELETE FROM messages WHERE session_id = ?", params: [sessionId] },
      { sql: "DELETE FROM admissions WHERE session_id = ?", params: [sessionId] },
      { sql: "DELETE FROM session_owners WHERE session_id = ?", params: [sessionId] },
      { sql: "DELETE FROM sessions WHERE id = ?", params: [sessionId] },
    ]);
    try {
      removeSessionSearch(this.workspace, sessionId);
    } catch {
      /* sidecar is a cache */
    }
    return true;
  }

  createSession(title = "New chat", opts: { permissionMode?: PermissionMode } = {}): SessionInfo {
    this.assertReconcileBarrierClear("createSession");
    const route = trustedSessionStoreRoute(this.workspace);
    if (route !== undefined) {
      const now = nowIso();
      const session: SessionInfo = {
        id: newId(),
        title,
        created: now,
        updated: now,
      };
      if (opts.permissionMode !== undefined) session.permissionMode = opts.permissionMode;
      const gen = this.nextPendingGen();
      this.pendingDeleted.delete(session.id);
      this.pendingSessions.set(session.id, { info: session, gen });
      this.pendingMessages.set(session.id, { rows: [], gen });
      this.enqueueKernelSql(
        route,
        [
          {
            sql: "INSERT INTO sessions (id, title, created, updated, permission_mode) VALUES (?, ?, ?, ?, ?)",
            params: [session.id, session.title, session.created, session.updated, opts.permissionMode ?? null],
          },
        ],
        session.id,
        gen,
      );
      this.refreshSearchIndex(session.id);
      return session;
    }
    return this.withBunMutationFence(() => {
    const session: SessionInfo = {
      id: newId(),
      title,
      created: nowIso(),
      updated: nowIso(),
    };
    if (opts.permissionMode !== undefined) session.permissionMode = opts.permissionMode;
    this.db.run(
      "INSERT INTO sessions (id, title, created, updated, permission_mode) VALUES (?, ?, ?, ?, ?)",
      [session.id, session.title, session.created, session.updated, opts.permissionMode ?? null],
    );
    this.refreshSearchIndex(session.id);
    return session;
    });
  }

  getSession(id: string): SessionInfo | null {
    if (this.pendingDeleted.has(id)) return null;
    const pending = this.pendingSessions.get(id);
    if (pending !== undefined) return { ...pending.info };
    const row = this.db
      .query(`SELECT ${SESSION_COLS} FROM sessions WHERE id = ?`)
      .get(id) as SessionRow | null | undefined;
    return row ? rowToInfo(row) : null;
  }

  /** The most recently touched session in this workspace, if there is one. */
  latestSession(): SessionInfo | null {
    if (this.pendingSessions.size > 0 || this.pendingDeleted.size > 0) {
      return this.listSessions(1)[0] ?? null;
    }
    const row = this.db
      .query(`SELECT ${SESSION_COLS} FROM sessions ORDER BY updated DESC, rowid DESC LIMIT 1`)
      .get() as SessionRow | null | undefined;
    return row ? rowToInfo(row) : null;
  }

  listSessions(limit = 20, opts: { excludeSubagents?: boolean } = {}): SessionInfo[] {
    const cap = Math.max(1, limit);
    const excludeSub = opts.excludeSubagents === true;
    const isVisible = (s: SessionInfo): boolean => !excludeSub || !s.title.startsWith("subagent: ");
    if (this.pendingSessions.size === 0 && this.pendingDeleted.size === 0) {
      const sql = excludeSub
        ? `SELECT ${SESSION_COLS} FROM sessions WHERE title NOT LIKE 'subagent: %' ORDER BY updated DESC, rowid DESC LIMIT ?`
        : `SELECT ${SESSION_COLS} FROM sessions ORDER BY updated DESC, rowid DESC LIMIT ?`;
      const rows = this.db.query(sql).all(cap) as SessionRow[];
      return rows.map(rowToInfo);
    }
    const pendingSql = excludeSub
      ? `SELECT ${SESSION_COLS} FROM sessions WHERE title NOT LIKE 'subagent: %' ORDER BY updated DESC, rowid DESC LIMIT ?`
      : `SELECT ${SESSION_COLS} FROM sessions ORDER BY updated DESC, rowid DESC LIMIT ?`;
    const dbRows = this.db
      .query(pendingSql)
      .all(cap + this.pendingDeleted.size + this.pendingSessions.size) as SessionRow[];
    const merged = new Map<string, SessionInfo>();
    for (const row of dbRows) {
      if (this.pendingDeleted.has(row.id)) continue;
      const info = rowToInfo(row);
      if (isVisible(info)) merged.set(row.id, info);
    }
    for (const [id, entry] of this.pendingSessions) {
      if (this.pendingDeleted.has(id)) continue;
      if (isVisible(entry.info)) merged.set(id, { ...entry.info });
    }
    return [...merged.values()]
      .sort((a, b) => (b.updated > a.updated ? 1 : b.updated < a.updated ? -1 : 0))
      .slice(0, cap);
  }

  /**
   * Fork (docs/12 S-45): a NEW session holding a copy of the parent's settled
   * transcript, whole or the first `at` messages. The cut goes through
   * `safeTruncationBoundary`, so a fork never starts between an assistant
   * tool_call and its results. Message ids are fresh, `ts` and order are kept,
   * and the parent's rows are only read: the original is untouched. One
   * transaction, all-or-nothing. `parentSeq` is the caller's reading of the
   * parent's event stream head (the store does not own the log).
   */
  forkSession(
    parentId: string,
    opts: { at?: number; parentSeq?: number; title?: string; permissionMode?: PermissionMode } = {},
  ): SessionInfo {
    this.assertReconcileBarrierClear("forkSession");
    const parent = this.getSession(parentId);
    if (!parent) throw new Error(`no session ${parentId} in this workspace`);
    const rows = this.readMessageRows(parentId);
    if (opts.at !== undefined && (!Number.isInteger(opts.at) || opts.at < 0)) {
      throw new Error("fork point must be a non-negative integer message index");
    }
    const keep =
      opts.at === undefined
        ? rows.length
        : safeTruncationBoundary(
            rows.map((row) => ({
              role: row.role,
              toolCallIds:
                row.role === "assistant"
                  ? (parseMeta(row.meta).toolCalls ?? []).filter(isToolCall).map((call) => call.id)
                  : [],
            })),
            Math.min(opts.at, rows.length),
          );
    const now = nowIso();
    const childMode = opts.permissionMode;
    const child: SessionInfo = {
      id: newId(),
      title: opts.title ?? `${parent.title} (fork)`,
      created: now,
      updated: now,
      forkedFrom: { sessionId: parentId, messageIndex: keep, parentSeq: opts.parentSeq ?? 0 },
    };
    if (childMode !== undefined) child.permissionMode = childMode;
    const copiedRows: RepairRow[] = rows.slice(0, keep).map((row) => ({
      id: newId(),
      role: row.role,
      content: row.content ?? "",
      ts: row.ts,
      meta: row.meta,
    }));
    const route = trustedSessionStoreRoute(this.workspace);
    if (route !== undefined) {
      const statements: SessionSqliteStatement[] = [
        {
          sql: "INSERT INTO sessions (id, title, created, updated, forked_from, fork_index, fork_seq, permission_mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          params: [child.id, child.title, child.created, child.updated, parentId, keep, opts.parentSeq ?? 0, childMode ?? null],
        },
        ...copiedRows.map((row) => ({
          sql: "INSERT INTO messages (id, session_id, role, content, ts, meta) VALUES (?, ?, ?, ?, ?, ?)",
          params: [row.id, child.id, row.role, row.content ?? "", row.ts, row.meta],
        })),
      ];
      const gen = this.nextPendingGen();
      this.pendingDeleted.delete(child.id);
      this.pendingSessions.set(child.id, { info: child, gen });
      this.pendingMessages.set(child.id, { rows: copiedRows, gen });
      this.enqueueKernelSql(route, statements, child.id, gen);
      this.refreshSearchIndex(child.id);
      return child;
    }
    return this.withBunMutationFence(() => {
      this.db.transaction(() => {
        this.db.run(
          "INSERT INTO sessions (id, title, created, updated, forked_from, fork_index, fork_seq, permission_mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          [child.id, child.title, child.created, child.updated, parentId, keep, opts.parentSeq ?? 0, childMode ?? null],
        );
        for (const row of copiedRows) {
          this.db.run("INSERT INTO messages (id, session_id, role, content, ts, meta) VALUES (?, ?, ?, ?, ?, ?)", [
            row.id,
            child.id,
            row.role,
            row.content ?? "",
            row.ts,
            row.meta,
          ]);
        }
      })();
      this.refreshSearchIndex(child.id);
      return child;
    });
  }

  /** Retitle a session (the chat loop names it from the first user message). */
  touchSession(id: string, title?: string): void {
    this.assertReconcileBarrierClear("touchSession");
    const route = trustedSessionStoreRoute(this.workspace);
    if (route !== undefined) {
      const updated = nowIso();
      const existing = this.getSession(id);
      const gen = this.nextPendingGen();
      if (existing !== null) {
        this.pendingSessions.set(id, {
          info: { ...existing, updated, ...(title !== undefined ? { title } : {}) },
          gen,
        });
      }
      const stmt: SessionSqliteStatement =
        title !== undefined
          ? { sql: "UPDATE sessions SET updated = ?, title = ? WHERE id = ?", params: [updated, title, id] }
          : { sql: "UPDATE sessions SET updated = ? WHERE id = ?", params: [updated, id] };
      this.enqueueKernelSql(route, [stmt], id, gen);
      this.refreshSearchIndex(id);
      return;
    }
    this.withBunMutationFence(() => {
      const updated = nowIso();
      if (title !== undefined) {
        this.db.run("UPDATE sessions SET updated = ?, title = ? WHERE id = ?", [updated, title, id]);
      } else {
        this.db.run("UPDATE sessions SET updated = ? WHERE id = ?", [updated, id]);
      }
      this.refreshSearchIndex(id);
    });
  }

  appendMessage(sessionId: string, msg: ChatMsg): string {
    this.assertReconcileBarrierClear("appendMessage");
    const route = trustedSessionStoreRoute(this.workspace);
    if (route !== undefined) {
      const id = newId();
      const ts = nowIso();
      const stored = contentForStorage(maskStoredMessage(msg.content));
      const meta = metaFor(msg);
      const currentRows = this.readMessageRows(sessionId);
      currentRows.push({ id, role: msg.role, content: stored.storedText, ts, meta });
      const gen = this.nextPendingGen();
      this.pendingMessages.set(sessionId, { rows: currentRows, gen });
      const existing = this.getSession(sessionId);
      if (existing !== null) {
        this.pendingSessions.set(sessionId, { info: { ...existing, updated: ts }, gen });
      }
      this.enqueueKernelSql(
        route,
        [
          {
            sql: "INSERT INTO messages (id, session_id, role, content, ts, meta) VALUES (?, ?, ?, ?, ?, ?)",
            params: [id, sessionId, msg.role, stored.storedText, ts, meta],
          },
          {
            sql: "UPDATE sessions SET updated = ? WHERE id = ?",
            params: [ts, sessionId],
          },
        ],
        sessionId,
        gen,
      );
      if (msg.role === "user" || msg.role === "assistant") this.refreshSearchIndex(sessionId);
      return id;
    }
    // P0-3/1009: serialize transcript append with cooperating Bun writers (EffectHost-on).
    // ALS reentrancy (**1004**) avoids self-deadlock when append nests under write/edit.
    return this.withBunMutationFence(() => {
      const id = newId();
      const ts = nowIso();
      const stored = contentForStorage(maskStoredMessage(msg.content));
      this.db.run("INSERT INTO messages (id, session_id, role, content, ts, meta) VALUES (?, ?, ?, ?, ?, ?)", [
        id,
        sessionId,
        msg.role,
        stored.storedText,
        ts,
        metaFor(msg),
      ]);
      this.db.run("UPDATE sessions SET updated = ? WHERE id = ?", [ts, sessionId]);
      // Index titles + user prompts only (HorizonCode session-search content shape).
      if (msg.role === "user" || msg.role === "assistant") this.refreshSearchIndex(sessionId);
      return id;
    });
  }

  /** User-prompt body for the FTS sidecar (empty string when none). */
  userPromptText(sessionId: string): string {
    return this.readMessageRows(sessionId)
      .filter((r) => r.role === "user")
      .map((r) => (r.content ?? "").trim())
      .filter((t) => t.length > 0)
      .join("\n");
  }

  /**
   * Searchable conversation text (user + assistant turns) for the workspace FTS5
   * sidecar. Each message is capped so huge pasted blobs do not bloat the index.
   */
  searchableText(sessionId: string, maxPerMessage = 4_000): string {
    return this.readMessageRows(sessionId)
      .filter((r) => r.role === "user" || r.role === "assistant")
      .map((r) => {
        const text = (r.content ?? "").trim();
        if (text.length === 0) return "";
        return text.length > maxPerMessage ? text.slice(0, maxPerMessage) : text;
      })
      .filter((t) => t.length > 0)
      .join("\n");
  }

  /** Resolve a session by exact ID or unambiguous ID prefix (min 4 chars). */
  resolveSession(idOrPrefix: string): { session?: SessionInfo; ambiguous?: string[] } {
    const q = idOrPrefix.trim();
    if (q === "") return {};
    const exact = this.getSession(q);
    if (exact) return { session: exact };
    if (q.length < 4) return {};
    const rows = this.db
      .query(`SELECT ${SESSION_COLS} FROM sessions WHERE id LIKE ? ORDER BY updated DESC LIMIT 5`)
      .all(`${q}%`) as SessionRow[];
    if (rows.length === 1) return { session: rowToInfo(rows[0]!) };
    if (rows.length > 1) return { ambiguous: rows.map((r) => r.id) };
    return {};
  }

  /** Delete a session and its messages/admissions/lease from this workspace DB + FTS sidecar. */
  deleteSession(sessionId: string): boolean {
    this.assertReconcileBarrierClear("deleteSession");
    const existing = this.getSession(sessionId);
    if (!existing) return false;
    const route = trustedSessionStoreRoute(this.workspace);
    let deleted: boolean;
    if (route !== undefined) {
      const gen = this.nextPendingGen();
      this.pendingSessions.delete(sessionId);
      this.pendingMessages.delete(sessionId);
      this.pendingDeleted.set(sessionId, gen);
      this.enqueueKernelSql(
        route,
        [
          { sql: "DELETE FROM messages WHERE session_id = ?", params: [sessionId] },
          { sql: "DELETE FROM admissions WHERE session_id = ?", params: [sessionId] },
          { sql: "DELETE FROM session_owners WHERE session_id = ?", params: [sessionId] },
          { sql: "DELETE FROM sessions WHERE id = ?", params: [sessionId] },
        ],
        sessionId,
        gen,
      );
      deleted = true;
    } else {
      deleted = this.withBunMutationFence(() => {
        const tx = this.db.transaction(() => {
          this.db.run("DELETE FROM messages WHERE session_id = ?", [sessionId]);
          this.db.run("DELETE FROM admissions WHERE session_id = ?", [sessionId]);
          this.db.run("DELETE FROM session_owners WHERE session_id = ?", [sessionId]);
          this.db.run("DELETE FROM sessions WHERE id = ?", [sessionId]);
        });
        tx();
        return true;
      });
    }
    try {
      removeSessionSearch(this.workspace, sessionId);
    } catch {
      /* sidecar is a cache */
    }
    return deleted;
  }

  /** First line of the most recent user message (resume list preview; docs/12 F8). */
  lastUserPromptPreview(sessionId: string, max = 120): string {
    const userRows = this.readMessageRows(sessionId).filter((r) => r.role === "user");
    const raw = userRows.length > 0 ? (userRows[userRows.length - 1]!.content ?? "") : "";
    const first =
      raw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0) ?? "";
    const flat = first.replace(/\s+/g, " ").trim();
    if (flat.length <= max) return flat;
    return flat.slice(0, max) + "…";
  }

  /** Best-effort FTS upsert; search failures must never break the transcript. */
  refreshSearchIndex(sessionId: string): void {
    this.assertReconcileBarrierClear("refreshSearchIndex");
    const info = this.getSession(sessionId);
    if (!info) return;
    try {
      upsertSessionSearch(this.workspace, {
        sessionId: info.id,
        title: info.title,
        updated: info.updated,
        content: this.searchableText(sessionId),
      });
    } catch {
      /* sidecar is a cache */
    }
  }

  /** Full transcript in insertion order; tool messages keep their call wiring. */
  history(sessionId: string): ChatMsg[] {
    return this.readMessageRows(sessionId).map(rowToChatMsg);
  }

  /** Transcript slice starting at 0-based message offset in insertion order (A-31). */
  historyFrom(sessionId: string, offset: number): ChatMsg[] {
    const start = Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
    if (this.pendingDeleted.has(sessionId)) return [];
    const pending = this.pendingMessages.get(sessionId);
    if (pending !== undefined) return pending.rows.slice(start).map(rowToChatMsg);
    const rows = this.db
      .query(
        "SELECT id, role, content, ts, meta FROM messages WHERE session_id = ? ORDER BY rowid ASC LIMIT -1 OFFSET ?",
      )
      .all(sessionId, start) as RepairRow[];
    return rows.map(rowToChatMsg);
  }

  /**
   * Repair a transcript left mid-turn by a crash, an OOM kill or a SIGKILL: an
   * assistant message whose tool calls were never answered (see
   * `interruptedToolResult` for why this bricks the session).
   *
   * One synthetic UNKNOWN tool result is inserted per unanswered call, in the
   * assistant's declared call order, immediately after that assistant message —
   * which is what the providers require. Answered calls keep their real results
   * and their position; nothing is ever deleted. Idempotent: a call that already
   * has a result is left alone, so running this on every open is safe.
   *
   * Ordering note: SQLite assigns a fresh rowid on insert, so a repair that only
   * appended the synthetic rows would sort them after every later message and
   * leave the pairing broken again. The affected session's rows are therefore
   * rewritten in order inside one transaction, preserving every `id`, `content`
   * and `ts` exactly — only rowids change, and `history()` orders by rowid.
   *
   * Concurrency: this method rewrites the session's rows, so the open path
   * calls it ONLY while holding that session's owner lease (session-owner.ts
   * `claimSessionForRecovery`). Never run it against a transcript another live
   * process is writing.
   */
  repairDanglingToolCalls(
    sessionId: string,
    opts?: { strict?: boolean },
  ): { repaired: number; calls: string[] } {
    this.assertReconcileBarrierClear("repairDanglingToolCalls");
    const rows = this.readMessageRows(sessionId);
    if (rows.length === 0) return { repaired: 0, calls: [] };
    if (opts?.strict === true || strictToolResultPairingEnabled()) {
      assertStrictToolResultPairing(rows.map((r) => rowToChatMsg({ role: r.role, content: r.content ?? "", meta: r.meta })));
      return { repaired: 0, calls: [] };
    }

    const ordered: RepairRow[] = [];
    const inserted: string[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i] as RepairRow;
      ordered.push(row);
      if (row.role !== "assistant") continue;
      const calls = (parseMeta(row.meta).toolCalls ?? []).filter(isToolCall);
      if (calls.length === 0) continue;

      // The tool rows that immediately follow this assistant message answer it.
      const following: RepairRow[] = [];
      let j = i + 1;
      while (j < rows.length && (rows[j] as RepairRow).role === "tool") {
        following.push(rows[j] as RepairRow);
        j += 1;
      }
      const byCallId = new Map<string, RepairRow>();
      for (const toolRow of following) {
        const callId = parseMeta(toolRow.meta).toolCallId;
        if (typeof callId === "string" && callId !== "" && !byCallId.has(callId)) byCallId.set(callId, toolRow);
      }

      const consumed = new Set<string>();
      for (const call of calls) {
        const answered = byCallId.get(call.id);
        if (answered !== undefined) {
          ordered.push(answered);
          consumed.add(call.id);
          continue;
        }
        // Unanswered: the honest UNKNOWN, positioned where the result belongs.
        ordered.push({
          id: newId(),
          role: "tool",
          content: interruptedToolResult(call.name),
          // The interruption happened in this turn, not at repair time.
          ts: row.ts,
          meta: JSON.stringify({ toolCallId: call.id, toolName: call.name, interrupted: true }),
        });
        inserted.push(`${call.name}#${call.id}`);
      }
      // A tool row that answers no call of this assistant message is preserved
      // rather than dropped: a repair must never lose a recorded result.
      for (const toolRow of following) {
        const callId = parseMeta(toolRow.meta).toolCallId;
        if (typeof callId === "string" && consumed.has(callId)) continue;
        ordered.push(toolRow);
      }
      i = j - 1;
    }

    if (inserted.length === 0) return { repaired: 0, calls: [] };

    const route = trustedSessionStoreRoute(this.workspace);
    if (route !== undefined) {
      const updated = nowIso();
      const gen = this.nextPendingGen();
      this.pendingMessages.set(sessionId, { rows: ordered, gen });
      const existing = this.getSession(sessionId);
      if (existing !== null) {
        this.pendingSessions.set(sessionId, { info: { ...existing, updated }, gen });
      }
      this.enqueueKernelSql(
        route,
        [
          { sql: "DELETE FROM messages WHERE session_id = ?", params: [sessionId] },
          ...ordered.map((row) => ({
            sql: "INSERT INTO messages (id, session_id, role, content, ts, meta) VALUES (?, ?, ?, ?, ?, ?)",
            params: [row.id, sessionId, row.role, row.content ?? "", row.ts, row.meta],
          })),
          { sql: "UPDATE sessions SET updated = ? WHERE id = ?", params: [updated, sessionId] },
        ],
        sessionId,
        gen,
      );
      this.refreshSearchIndex(sessionId);
      return { repaired: inserted.length, calls: inserted };
    }

    return this.withBunMutationFence(() => {
      const rewrite = this.db.transaction(() => {
        this.db.run("DELETE FROM messages WHERE session_id = ?", [sessionId]);
        for (const row of ordered) {
          this.db.run("INSERT INTO messages (id, session_id, role, content, ts, meta) VALUES (?, ?, ?, ?, ?, ?)", [
            row.id,
            sessionId,
            row.role,
            row.content ?? "",
            row.ts,
            row.meta,
          ]);
        }
      });
      rewrite();
      this.touchSession(sessionId);
      return { repaired: inserted.length, calls: inserted };
    });
  }

  messageCount(sessionId: string): number {
    if (this.pendingDeleted.has(sessionId)) return 0;
    const pending = this.pendingMessages.get(sessionId);
    if (pending !== undefined) return pending.rows.length;
    const row = this.db.query("SELECT COUNT(*) AS n FROM messages WHERE session_id = ?").get(sessionId) as
      | { n: number }
      | null
      | undefined;
    return typeof row?.n === "number" ? row.n : 0;
  }

  /**
   * Conversational rewind (FEAT-002): keep the first `keepCount` messages in
   * rowid order and delete the rest, in ONE transaction. This is the
   * transcript-truncation API wave-14c named as a residual (checkpoints.ts
   * records `messageIndex` but nothing acted on it); the file-side rewind
   * (`rewindPlan`) is unchanged — this is the conversational half.
   *
   * CRITICAL invariant, the same one `repairDanglingToolCalls` protects: the
   * kept prefix must never end between an assistant message carrying tool calls
   * and the tool-result rows that answer it, or the next provider replay would
   * reject a dangling `tool_call`. The cut is therefore passed through
   * `safeTruncationBoundary`, which moves the boundary EARLIER (before that
   * assistant message) whenever the naive cut would split such a group. The
   * adjusted boundary is reported in `adjustedTo`.
   *
   * `keepCount >= messageCount` removes nothing (a no-op); `keepCount === 0`
   * clears the transcript. Idempotent and safe to call repeatedly: a second
   * call with the same (already-reached) boundary removes nothing.
   */
  truncateMessages(sessionId: string, keepCount: number): { removed: number; keptCount: number; adjustedTo: number } {
    this.assertReconcileBarrierClear("truncateMessages");
    const roleRows = this.readMessageRows(sessionId);
    const total = roleRows.length;

    const boundaryRows: BoundaryRow[] = roleRows.map((row) => ({
      role: row.role,
      toolCallIds:
        row.role === "assistant"
          ? (parseMeta(row.meta).toolCalls ?? []).filter(isToolCall).map((call) => call.id)
          : [],
    }));
    const adjustedTo = safeTruncationBoundary(boundaryRows, keepCount);
    const removed = total - adjustedTo;
    if (removed <= 0) return { removed: 0, keptCount: total, adjustedTo };

    // The ids to delete are everything from the boundary onward, by rowid.
    const doomed = roleRows.slice(adjustedTo).map((row) => row.id);
    const route = trustedSessionStoreRoute(this.workspace);
    if (route !== undefined) {
      const updated = nowIso();
      const gen = this.nextPendingGen();
      this.pendingMessages.set(sessionId, { rows: roleRows.slice(0, adjustedTo), gen });
      const existing = this.getSession(sessionId);
      if (existing !== null) {
        this.pendingSessions.set(sessionId, { info: { ...existing, updated }, gen });
      }
      this.enqueueKernelSql(
        route,
        [
          ...doomed.map((id) => ({
            sql: "DELETE FROM messages WHERE session_id = ? AND id = ?",
            params: [sessionId, id],
          })),
          { sql: "UPDATE sessions SET updated = ? WHERE id = ?", params: [updated, sessionId] },
        ],
        sessionId,
        gen,
      );
      this.refreshSearchIndex(sessionId);
      return { removed, keptCount: adjustedTo, adjustedTo };
    }
    return this.withBunMutationFence(() => {
      const truncate = this.db.transaction(() => {
        // Delete by id (stable across the loop) rather than by a rowid range, so
        // the cut is exactly the rows the boundary named — one statement each,
        // one transaction, all-or-nothing.
        for (const id of doomed) {
          this.db.run("DELETE FROM messages WHERE session_id = ? AND id = ?", [sessionId, id]);
        }
      });
      truncate();
      this.touchSession(sessionId);
      return { removed, keptCount: adjustedTo, adjustedTo };
    });
  }

  /** Fold session_event rows into the derived session_lifecycle projection (V-12). */
  foldLifecycleEvents(
    sessionId: string,
    manifest: ProjectorManifest = SESSION_LIFECYCLE_PROJECTOR,
  ): { applied: number; throughSeq: number } {
    this.assertReconcileBarrierClear("foldLifecycleEvents");
    return this.withBunMutationFence(() => foldSessionEvents(this.db, sessionId, manifest));
  }

  /** Read the derived lifecycle view for a session (V-12). */
  lifecycleView(sessionId: string): SessionLifecycleView {
    return sessionLifecycle(this.db, sessionId);
  }

  /** Scan the workspace for leftover temporary, scratch, or debug-log artifacts. */
  scanWorkspaceCleanState(): CleanStateScanReport {
    return scanCleanState(this.workspace);
  }

  close(): void {
    if (this.reconcileBarrierCheck !== undefined && activeReconcileBarrierCheck === this.reconcileBarrierCheck) {
      activeReconcileBarrierCheck = undefined;
    }
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }
}

import { scanReverseJsonlRecords } from "./reverse-jsonl-scanner";
import {
  foldSessionEvents,
  SESSION_LIFECYCLE_PROJECTOR,
  sessionLifecycle,
  type ProjectorManifest,
  type SessionLifecycleView,
} from "./session-projection";
import { scanCleanState, type CleanStateFinding, type CleanStateScanReport } from "./clean-state-scanner";

export {
  foldSessionEvents,
  scanCleanState,
  SESSION_LIFECYCLE_PROJECTOR,
  sessionLifecycle,
  type CleanStateFinding,
  type CleanStateScanReport,
  type ProjectorManifest,
  type SessionLifecycleView,
};

/**
 * Create a workspace-scoped SessionToolAccess view backed by an already-open
 * SessionStore (avoids opening duplicate SQLite handles during tool execution).
 */
export function createSessionToolAccess(
  store: SessionStore,
  workspace: string,
  inWindowMessageCount?: () => number,
): SessionToolAccess {
  const toSummary = (info: SessionInfo, snippet?: string): SessionToolSummary => ({
    id: info.id,
    title: info.title,
    created: info.created,
    updated: info.updated,
    messageCount: store.messageCount(info.id),
    ...(snippet ? { snippet } : {}),
  });
  return {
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
        const hits = ftsSearchSessions(workspace, q, limit);
        const out: SessionToolSummary[] = [];
        for (const hit of hits) {
          const info = store.getSession(hit.sessionId);
          if (info) out.push(toSummary(info, hit.snippet || undefined));
        }
        return out;
      };
      let out = mapHits();
      if (out.length === 0) {
        reindexSessionSearch(workspace, store.listSessions(500), (id) => store.searchableText(id));
        out = mapHits();
      }
      return out;
    },
    history: (sessionId) => store.history(sessionId),
    ...(inWindowMessageCount ? { inWindowMessageCount } : {}),
  };
}

/**
 * Scan recent NDJSON records in reverse order (newest-first).
 * Seam for rollout replay and fast tail inspection.
 */
export function scanRecentSessionRolloutRecords<T = unknown>(
  ndjsonBlob: string,
  maxRecords?: number,
): T[] {
  return scanReverseJsonlRecords<T>(ndjsonBlob, { maxRecords });
}

export {
  exportSessionBundle,
  importSessionBundleAtomic,
  readAndVerifySessionBundle,
  MAX_SESSION_TRANSFER_BYTES,
  type SessionTransferBundle,
} from "./session-transfer";
export { buildLocalHandoff, type LocalHandoffOptions } from "./local-handoff";
export {
  ORPHAN_HANGUP_GRACE_MS,
  resolveRestoredSessionModel,
  type ModelRestoreResolution,
} from "./orphan-hangup";
