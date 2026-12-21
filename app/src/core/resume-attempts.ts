/**
 * resume-attempts.ts -- bounded resume counter (plan Task 19) + durable SQLite
 * session execution claims and deepest-first boot orphan sweeper (Track B).
 */

import { Database } from "bun:sqlite";

export const MAX_RESUME_ATTEMPTS = 3;
export const DURABLE_MAX_RESUME_ATTEMPTS = 10;

export class ResumeAttemptsExceeded extends Error {
  constructor(sessionId: string) {
    super(`resume attempts exhausted for session ${sessionId}`);
    this.name = "ResumeAttemptsExceeded";
  }
}

export interface ResumeAttemptState {
  sessionId: string;
  attempts: number;
}

export function canResume(state: ResumeAttemptState): boolean {
  return Number.isInteger(state.attempts) && state.attempts >= 0 && state.attempts < MAX_RESUME_ATTEMPTS;
}

/** Increment at most to the cap; a caller-supplied session id must match. */
export function nextResumeAttempt(
  state: ResumeAttemptState,
  expectedSessionId?: string,
): ResumeAttemptState {
  if (expectedSessionId !== undefined && expectedSessionId !== state.sessionId) {
    throw new Error("HZ_PRECONDITION_FAILED: resume attempt belongs to a different session");
  }
  if (!Number.isInteger(state.attempts) || state.attempts < 0) {
    throw new Error("HZ_PRECONDITION_FAILED: resume attempts must be a non-negative integer");
  }
  if (state.attempts >= MAX_RESUME_ATTEMPTS) throw new ResumeAttemptsExceeded(state.sessionId);
  return { sessionId: state.sessionId, attempts: state.attempts + 1 };
}

/* ---------------- durable SQLite execution claims & sweeper ---------------- */

export type ExecutionClaimState = "active" | "released" | "failed" | "orphaned" | "exhausted";

export interface ExecutionClaimRow {
  session_id: string;
  parent_session_id: string | null;
  owner_pid: number;
  claimed_at_ms: number;
  attempts: number;
  state: ExecutionClaimState;
}

export interface AcquireClaimOptions {
  parentSessionId?: string | null;
  ownerPid?: number;
  nowMs?: number;
}

export interface OrphanSweepEntry {
  sessionId: string;
  parentSessionId: string | null;
  ownerPid: number;
  depth: number;
  attempts: number;
  resumable: boolean;
  state: ExecutionClaimState;
}

export interface OrphanSweepResult {
  swept: OrphanSweepEntry[];
  resumable: OrphanSweepEntry[];
  exhausted: OrphanSweepEntry[];
}

export type PidAliveCheck = (pid: number) => boolean;

/** Default OS-level liveness check using signal 0. */
export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    // EPERM means the process exists but is owned by another user.
    return code === "EPERM";
  }
}

export interface ExecutionClaimStoreOptions {
  maxResumeAttempts?: number;
}

/**
 * SQLite-backed durable execution claim store for write-ahead session claims
 * and deepest-first boot orphan sweeping across restarts.
 */
export class ExecutionClaimStore {
  private readonly db: Database;
  private readonly ownsDb: boolean;
  readonly maxResumeAttempts: number;

  constructor(dbPathOrDb: string | Database = ":memory:", opts: ExecutionClaimStoreOptions = {}) {
    if (typeof dbPathOrDb === "string") {
      this.db = new Database(dbPathOrDb, { create: true });
      this.ownsDb = true;
      if (dbPathOrDb !== ":memory:") {
        try {
          this.db.exec("PRAGMA journal_mode = WAL;");
        } catch {
          /* best effort on filesystems without WAL support */
        }
      }
      this.db.exec("PRAGMA busy_timeout = 5000;");
    } else {
      this.db = dbPathOrDb;
      this.ownsDb = false;
    }
    this.maxResumeAttempts =
      opts.maxResumeAttempts !== undefined && Number.isInteger(opts.maxResumeAttempts) && opts.maxResumeAttempts > 0
        ? opts.maxResumeAttempts
        : DURABLE_MAX_RESUME_ATTEMPTS;
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS session_execution_claims (
        session_id TEXT PRIMARY KEY,
        parent_session_id TEXT,
        owner_pid INTEGER NOT NULL,
        claimed_at_ms INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL
      );
    `);
  }

  /** Write-ahead claim acquisition before starting session execution. */
  acquireClaim(sessionId: string, opts: AcquireClaimOptions = {}): ExecutionClaimRow {
    if (!sessionId || sessionId.trim() === "") {
      throw new Error("HZ_PRECONDITION_FAILED: sessionId must be non-empty");
    }
    const ownerPid = opts.ownerPid ?? process.pid;
    const claimedAtMs = opts.nowMs ?? Date.now();
    const txn = this.db.transaction((): ExecutionClaimRow => {
      const existing = this.getClaim(sessionId);
      if (existing && existing.attempts >= this.maxResumeAttempts) {
        throw new ResumeAttemptsExceeded(sessionId);
      }
      const parentSessionId =
        opts.parentSessionId !== undefined ? opts.parentSessionId : (existing?.parent_session_id ?? null);
      const attempts = existing?.attempts ?? 0;
      this.db
        .query(
          `INSERT INTO session_execution_claims (session_id, parent_session_id, owner_pid, claimed_at_ms, attempts, state)
           VALUES (?, ?, ?, ?, ?, 'active')
           ON CONFLICT(session_id) DO UPDATE SET
             parent_session_id = excluded.parent_session_id,
             owner_pid = excluded.owner_pid,
             claimed_at_ms = excluded.claimed_at_ms,
             state = 'active'`,
        )
        .run(sessionId, parentSessionId, ownerPid, claimedAtMs, attempts);
      return this.getClaim(sessionId)!;
    });
    return txn();
  }

  /** Release an active claim cleanly on settlement, resetting per-turn retry budget. */
  releaseClaim(sessionId: string): boolean {
    const res = this.db
      .query(`UPDATE session_execution_claims SET state = 'released', attempts = 0 WHERE session_id = ?`)
      .run(sessionId);
    return res.changes > 0;
  }

  /** Mark a claim as failed, durably incrementing its attempt counter by default. */
  markFailed(sessionId: string, opts: { incrementAttempt?: boolean } = {}): ExecutionClaimRow | undefined {
    const increment = opts.incrementAttempt ?? true;
    const txn = this.db.transaction((): ExecutionClaimRow | undefined => {
      const existing = this.getClaim(sessionId);
      if (!existing) return undefined;
      const nextAttempts = increment ? existing.attempts + 1 : existing.attempts;
      const nextState: ExecutionClaimState = nextAttempts >= this.maxResumeAttempts ? "exhausted" : "failed";
      this.db
        .query(`UPDATE session_execution_claims SET attempts = ?, state = ? WHERE session_id = ?`)
        .run(nextAttempts, nextState, sessionId);
      return this.getClaim(sessionId);
    });
    return txn();
  }

  getClaim(sessionId: string): ExecutionClaimRow | undefined {
    const row = this.db
      .query(
        `SELECT session_id, parent_session_id, owner_pid, claimed_at_ms, attempts, state
         FROM session_execution_claims
         WHERE session_id = ?`,
      )
      .get(sessionId) as ExecutionClaimRow | null;
    return row ?? undefined;
  }

  listClaims(state?: ExecutionClaimState): ExecutionClaimRow[] {
    if (state !== undefined) {
      return this.db
        .query(
          `SELECT session_id, parent_session_id, owner_pid, claimed_at_ms, attempts, state
           FROM session_execution_claims
           WHERE state = ?
           ORDER BY claimed_at_ms ASC, session_id ASC`,
        )
        .all(state) as ExecutionClaimRow[];
    }
    return this.db
      .query(
        `SELECT session_id, parent_session_id, owner_pid, claimed_at_ms, attempts, state
         FROM session_execution_claims
         ORDER BY claimed_at_ms ASC, session_id ASC`,
      )
      .all() as ExecutionClaimRow[];
  }

  /**
   * Sweep all `active` claims whose `owner_pid` is no longer alive.
   * Ordered deepest-first (children before parents) so subagent trees unwind cleanly.
   * Durably increments attempts up to `maxResumeAttempts` (default 10).
   */
  sweepOrphanedClaims(isPidAlive: PidAliveCheck = defaultIsPidAlive): OrphanSweepResult {
    const txn = this.db.transaction((): OrphanSweepResult => {
      const allRows = this.listClaims();
      const parentById = new Map<string, string | null>();
      for (const r of allRows) parentById.set(r.session_id, r.parent_session_id);

      const depthCache = new Map<string, number>();
      const computeDepth = (id: string): number => {
        const cached = depthCache.get(id);
        if (cached !== undefined) return cached;
        let depth = 0;
        let cur: string | null | undefined = parentById.get(id);
        const visited = new Set<string>([id]);
        while (cur && !visited.has(cur)) {
          visited.add(cur);
          depth += 1;
          cur = parentById.get(cur);
        }
        depthCache.set(id, depth);
        return depth;
      };

      const orphaned = allRows
        .filter((row) => row.state === "active" && !isPidAlive(row.owner_pid))
        .map((row) => ({ row, depth: computeDepth(row.session_id) }))
        .sort((a, b) => {
          if (b.depth !== a.depth) return b.depth - a.depth; // deepest-first (children before parents)
          if (a.row.claimed_at_ms !== b.row.claimed_at_ms) return a.row.claimed_at_ms - b.row.claimed_at_ms;
          return a.row.session_id.localeCompare(b.row.session_id);
        });

      const swept: OrphanSweepEntry[] = [];
      const resumable: OrphanSweepEntry[] = [];
      const exhausted: OrphanSweepEntry[] = [];

      const updateStmt = this.db.query(
        `UPDATE session_execution_claims SET attempts = ?, state = ? WHERE session_id = ?`,
      );

      for (const { row, depth } of orphaned) {
        const canStillResume = row.attempts < this.maxResumeAttempts;
        const nextAttempts = canStillResume ? row.attempts + 1 : row.attempts;
        const nextState: ExecutionClaimState = canStillResume ? "orphaned" : "exhausted";
        updateStmt.run(nextAttempts, nextState, row.session_id);
        const entry: OrphanSweepEntry = {
          sessionId: row.session_id,
          parentSessionId: row.parent_session_id,
          ownerPid: row.owner_pid,
          depth,
          attempts: nextAttempts,
          resumable: canStillResume,
          state: nextState,
        };
        swept.push(entry);
        if (canStillResume) resumable.push(entry);
        else exhausted.push(entry);
      }

      return { swept, resumable, exhausted };
    });
    return txn();
  }

  close(): void {
    if (this.ownsDb) {
      this.db.close();
    }
  }
}
