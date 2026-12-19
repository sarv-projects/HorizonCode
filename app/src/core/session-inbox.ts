/**
 * session-inbox.ts — durable session_inbox + in-flight streaming tool call
 * orphan-failing (adapted from OpenCode v2 `specs/v2/session.md`).
 *
 * Zero runtime deps (uses `bun:sqlite`). Unifies `prompt`, `steer`, `compact`,
 * and `move` entries into a single durable SQLite inbox with explicit
 * `steer` vs `queue` delivery modes and control boundaries (`compact` / `move`
 * act as barriers for queued prompts).
 *
 * Pairs with `ExecutionClaimStore` (`resume-attempts.ts`), `InstructionBlobStore`
 * (`instruction-blob.ts`), and `appendSessionEvent` (`session-event-store.ts`)
 * so unclean process death resumes safely while orphan-failing stale streaming
 * tool calls without replaying ambiguous side effects.
 */

import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { canonicalJson } from "./canon";
import {
  ExecutionClaimStore,
  defaultIsPidAlive,
  type OrphanSweepResult,
  type PidAliveCheck,
} from "./resume-attempts";
import { assertSqliteReconcileBarrierClear } from "./session";

export type InboxEntryKind = "prompt" | "steer" | "compact" | "move";
export type InboxDeliveryMode = "steer" | "queue";
export type InboxEntryState = "pending" | "claimed" | "done" | "cancelled";

export interface SessionInboxEntry {
  readonly id: string;
  readonly seq: number;
  readonly sessionId: string;
  readonly kind: InboxEntryKind;
  readonly deliveryMode: InboxDeliveryMode;
  readonly payload: Record<string, unknown>;
  readonly state: InboxEntryState;
  readonly enqueuedAtMs: number;
  readonly claimedAtMs: number | null;
  readonly completedAtMs: number | null;
}

export interface EnqueueInboxInput {
  readonly sessionId: string;
  readonly kind: InboxEntryKind;
  readonly deliveryMode?: InboxDeliveryMode;
  readonly payload: Record<string, unknown>;
  readonly nowMs?: number;
}

export type InflightToolState = "streaming" | "completed" | "failed" | "orphaned_failed";

export interface InflightToolRecord {
  readonly toolCallId: string;
  readonly sessionId: string;
  readonly toolName: string;
  readonly ownerPid: number;
  readonly startedAtMs: number;
  readonly settledAtMs: number | null;
  readonly state: InflightToolState;
  readonly reason: string | null;
}

interface RawInboxRow {
  id: string;
  seq: number;
  session_id: string;
  kind: string;
  delivery_mode: string;
  payload: string;
  state: string;
  enqueued_at_ms: number;
  claimed_at_ms: number | null;
  completed_at_ms: number | null;
}

interface RawInflightRow {
  tool_call_id: string;
  session_id: string;
  tool_name: string;
  owner_pid: number;
  started_at_ms: number;
  settled_at_ms: number | null;
  state: string;
  reason: string | null;
}

function defaultDeliveryMode(kind: InboxEntryKind): InboxDeliveryMode {
  return kind === "steer" ? "steer" : "queue";
}

function isControlBarrier(kind: InboxEntryKind): boolean {
  return kind === "compact" || kind === "move";
}

function mapInboxRow(row: RawInboxRow): SessionInboxEntry {
  return {
    id: row.id,
    seq: row.seq,
    sessionId: row.session_id,
    kind: row.kind as InboxEntryKind,
    deliveryMode: row.delivery_mode as InboxDeliveryMode,
    payload: JSON.parse(row.payload) as Record<string, unknown>,
    state: row.state as InboxEntryState,
    enqueuedAtMs: row.enqueued_at_ms,
    claimedAtMs: row.claimed_at_ms,
    completedAtMs: row.completed_at_ms,
  };
}

function mapInflightRow(row: RawInflightRow): InflightToolRecord {
  return {
    toolCallId: row.tool_call_id,
    sessionId: row.session_id,
    toolName: row.tool_name,
    ownerPid: row.owner_pid,
    startedAtMs: row.started_at_ms,
    settledAtMs: row.settled_at_ms,
    state: row.state as InflightToolState,
    reason: row.reason,
  };
}

export class SessionInboxStore {
  private readonly db: Database;
  private readonly ownsDb: boolean;

  constructor(dbPathOrDb: string | Database = ":memory:") {
    if (typeof dbPathOrDb === "string") {
      this.db = new Database(dbPathOrDb, { create: true });
      this.ownsDb = true;
      if (dbPathOrDb !== ":memory:") {
        try {
          this.db.exec("PRAGMA journal_mode = WAL;");
        } catch {
          /* best effort */
        }
      }
      this.db.exec("PRAGMA busy_timeout = 5000;");
    } else {
      this.db = dbPathOrDb;
      this.ownsDb = false;
    }
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS session_inbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        delivery_mode TEXT NOT NULL,
        payload TEXT NOT NULL,
        state TEXT NOT NULL,
        enqueued_at_ms INTEGER NOT NULL,
        claimed_at_ms INTEGER,
        completed_at_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_session_inbox_session_state
        ON session_inbox(session_id, state, seq);

      CREATE TABLE IF NOT EXISTS session_inflight_tools (
        tool_call_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        owner_pid INTEGER NOT NULL,
        started_at_ms INTEGER NOT NULL,
        settled_at_ms INTEGER,
        state TEXT NOT NULL,
        reason TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_session_inflight_session_state
        ON session_inflight_tools(session_id, state);
    `);
  }

  /** Enqueue a prompt, steer, compact, or move item into the durable inbox. */
  enqueue(input: EnqueueInboxInput): SessionInboxEntry {
    assertSqliteReconcileBarrierClear("session-inbox.enqueue");
    if (!input.sessionId || input.sessionId.trim() === "") {
      throw new Error("HZ_PRECONDITION_FAILED: sessionId must be non-empty");
    }
    const mode = input.deliveryMode ?? defaultDeliveryMode(input.kind);
    if (isControlBarrier(input.kind) && mode !== "queue") {
      throw new Error(`HZ_PRECONDITION_FAILED: control barrier ${input.kind} must use queue deliveryMode`);
    }
    const id = randomUUID();
    const enqueuedAtMs = input.nowMs ?? Date.now();
    const payloadJson = canonicalJson(input.payload);
    this.db
      .query(
        `INSERT INTO session_inbox
          (id, session_id, kind, delivery_mode, payload, state, enqueued_at_ms)
         VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(id, input.sessionId, input.kind, mode, payloadJson, enqueuedAtMs);
    const row = this.db.query("SELECT * FROM session_inbox WHERE id = ?").get(id) as RawInboxRow;
    return mapInboxRow(row);
  }

  /**
   * Drain all pending `steer`-mode entries for a session in FIFO order at a
   * mid-turn safe boundary, marking them `claimed` atomically.
   * Does not pull `queue`-mode items or cross `compact`/`move` control barriers.
   */
  drainPendingSteer(sessionId: string, nowMs = Date.now()): SessionInboxEntry[] {
    assertSqliteReconcileBarrierClear("session-inbox.drainPendingSteer");
    const run = this.db.transaction((): SessionInboxEntry[] => {
      const rows = this.db
        .query(
          `SELECT * FROM session_inbox
           WHERE session_id = ? AND state = 'pending' AND delivery_mode = 'steer'
           ORDER BY seq ASC`,
        )
        .all(sessionId) as RawInboxRow[];
      if (rows.length === 0) return [];
      const mark = this.db.query(
        "UPDATE session_inbox SET state = 'claimed', claimed_at_ms = ? WHERE id = ?",
      );
      for (const row of rows) mark.run(nowMs, row.id);
      return rows.map((r) => mapInboxRow({ ...r, state: "claimed", claimed_at_ms: nowMs }));
    });
    return run();
  }

  /**
   * Claim the next eligible pending item for turn execution in strict FIFO order.
   * Respects control boundaries: if a `compact` or `move` entry is ahead in the
   * queue, it is always returned before any subsequent `prompt` entry; if any
   * earlier `compact`/`move` is currently `claimed` (in-flight), returns `null`
   * so queued prompts wait until the control boundary completes.
   */
  claimNextQueued(sessionId: string, nowMs = Date.now()): SessionInboxEntry | null {
    assertSqliteReconcileBarrierClear("session-inbox.claimNextQueued");
    const run = this.db.transaction((): SessionInboxEntry | null => {
      const activeBarrier = this.db
        .query(
          `SELECT id FROM session_inbox
           WHERE session_id = ? AND state = 'claimed' AND kind IN ('compact', 'move')
           LIMIT 1`,
        )
        .get(sessionId) as { id: string } | null;
      if (activeBarrier !== null) return null;

      const next = this.db
        .query(
          `SELECT * FROM session_inbox
           WHERE session_id = ? AND state = 'pending'
           ORDER BY seq ASC
           LIMIT 1`,
        )
        .get(sessionId) as RawInboxRow | null;
      if (next === null) return null;

      this.db
        .query("UPDATE session_inbox SET state = 'claimed', claimed_at_ms = ? WHERE id = ?")
        .run(nowMs, next.id);
      return mapInboxRow({ ...next, state: "claimed", claimed_at_ms: nowMs });
    });
    return run();
  }

  markDone(entryId: string, nowMs = Date.now()): void {
    assertSqliteReconcileBarrierClear("session-inbox.markDone");
    this.db
      .query("UPDATE session_inbox SET state = 'done', completed_at_ms = ? WHERE id = ?")
      .run(nowMs, entryId);
  }

  /** Re-queue claimed entries after an unclean crash so they are not silently lost. */
  requeueClaimedOnCrash(sessionId: string): number {
    assertSqliteReconcileBarrierClear("session-inbox.requeueClaimedOnCrash");
    const res = this.db
      .query(
        `UPDATE session_inbox
         SET state = 'pending', claimed_at_ms = NULL
         WHERE session_id = ? AND state = 'claimed'`,
      )
      .run(sessionId);
    return Number(res.changes ?? 0);
  }

  pendingCount(sessionId: string): number {
    const row = this.db
      .query("SELECT COUNT(*) AS n FROM session_inbox WHERE session_id = ? AND state = 'pending'")
      .get(sessionId) as { n: number } | null;
    return Number(row?.n ?? 0);
  }

  /* ---------------- in-flight streaming tool call tracking ---------------- */

  recordToolStart(
    sessionId: string,
    toolCallId: string,
    toolName: string,
    ownerPid = process.pid,
    nowMs = Date.now(),
  ): InflightToolRecord {
    assertSqliteReconcileBarrierClear("session-inbox.recordToolStart");
    this.db
      .query(
        `INSERT INTO session_inflight_tools
          (tool_call_id, session_id, tool_name, owner_pid, started_at_ms, state)
         VALUES (?, ?, ?, ?, ?, 'streaming')
         ON CONFLICT(tool_call_id) DO UPDATE SET
           tool_name = excluded.tool_name,
           owner_pid = excluded.owner_pid,
           started_at_ms = excluded.started_at_ms,
           settled_at_ms = NULL,
           state = 'streaming',
           reason = NULL`,
      )
      .run(toolCallId, sessionId, toolName, ownerPid, nowMs);
    const row = this.db
      .query("SELECT * FROM session_inflight_tools WHERE tool_call_id = ?")
      .get(toolCallId) as RawInflightRow;
    return mapInflightRow(row);
  }

  recordToolSettled(
    toolCallId: string,
    state: "completed" | "failed",
    reason?: string,
    nowMs = Date.now(),
  ): void {
    assertSqliteReconcileBarrierClear("session-inbox.recordToolSettled");
    this.db
      .query(
        `UPDATE session_inflight_tools
         SET state = ?, settled_at_ms = ?, reason = ?
         WHERE tool_call_id = ?`,
      )
      .run(state, nowMs, reason ?? null, toolCallId);
  }

  /**
   * Mark every unfinished `streaming` tool call for a crashed session as
   * `orphaned_failed` so recovery never replays ambiguous side effects.
   */
  orphanFailInflightTools(
    sessionId: string,
    reason = "process exited before tool call settled; not replayed to avoid duplicate side effects",
    nowMs = Date.now(),
  ): InflightToolRecord[] {
    assertSqliteReconcileBarrierClear("session-inbox.orphanFailInflightTools");
    const run = this.db.transaction((): InflightToolRecord[] => {
      const stale = this.db
        .query(
          `SELECT * FROM session_inflight_tools
           WHERE session_id = ? AND state = 'streaming'
           ORDER BY started_at_ms ASC`,
        )
        .all(sessionId) as RawInflightRow[];
      if (stale.length === 0) return [];
      const update = this.db.query(
        `UPDATE session_inflight_tools
         SET state = 'orphaned_failed', settled_at_ms = ?, reason = ?
         WHERE tool_call_id = ?`,
      );
      for (const row of stale) update.run(nowMs, reason, row.tool_call_id);
      return stale.map((r) =>
        mapInflightRow({
          ...r,
          state: "orphaned_failed",
          settled_at_ms: nowMs,
          reason,
        }),
      );
    });
    return run();
  }

  listInflightTools(sessionId: string): InflightToolRecord[] {
    const rows = this.db
      .query(
        `SELECT * FROM session_inflight_tools
         WHERE session_id = ?
         ORDER BY started_at_ms ASC`,
      )
      .all(sessionId) as RawInflightRow[];
    return rows.map(mapInflightRow);
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}

export interface CrashRecoveryReport {
  readonly sweep: OrphanSweepResult;
  readonly orphanFailedToolsBySession: ReadonlyMap<string, readonly InflightToolRecord[]>;
  readonly requeuedInboxCounts: ReadonlyMap<string, number>;
}

/**
 * Boot-time crash recovery coordinator: sweeps dead PIDs deepest-first via
 * `ExecutionClaimStore`, orphan-fails all stale streaming tool calls without
 * replaying ambiguous side effects, and re-queues interrupted inbox items.
 */
export function recoverCrashedSessions(
  claimStore: ExecutionClaimStore,
  inboxStore: SessionInboxStore,
  opts: { isPidAlive?: PidAliveCheck; nowMs?: number } = {},
): CrashRecoveryReport {
  const isPidAlive = opts.isPidAlive ?? defaultIsPidAlive;
  const nowMs = opts.nowMs ?? Date.now();
  const sweep = claimStore.sweepOrphanedClaims(isPidAlive);
  const orphanFailedToolsBySession = new Map<string, readonly InflightToolRecord[]>();
  const requeuedInboxCounts = new Map<string, number>();

  for (const entry of sweep.swept) {
    const failedTools = inboxStore.orphanFailInflightTools(
      entry.sessionId,
      `owner PID ${entry.ownerPid} died before tool call settled; not replayed`,
      nowMs,
    );
    if (failedTools.length > 0) {
      orphanFailedToolsBySession.set(entry.sessionId, failedTools);
    }
    const requeued = inboxStore.requeueClaimedOnCrash(entry.sessionId);
    if (requeued > 0) {
      requeuedInboxCounts.set(entry.sessionId, requeued);
    }
  }

  return {
    sweep,
    orphanFailedToolsBySession,
    requeuedInboxCounts,
  };
}
