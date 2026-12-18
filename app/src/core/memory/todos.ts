/**
 * todos.ts -- standalone SQLite-backed `open_todos` sidecar lifecycle + measured thresholds (Track D).
 *
 * Stored in `<workspace>/.hz/state/memory-todos.db` (`memory_todos` table) so open
 * todos carry over verbatim on `resumeHandoff` outside similarity ranking even when
 * no handoff exists yet.
 */

import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import * as path from "node:path";
import {
  chmodSqliteFiles,
  ensurePrivateDir,
  ensureWorkspaceStateDir,
  existingWorkspaceStateFile,
  workspaceStateDir,
  workspaceStateFile,
} from "../paths";
import { assertSqliteReconcileBarrierClear } from "../session";

/**
 * Measured similarity threshold for exact/near-exact memory deduplication.
 * Pairs at or above 0.90 are treated as deduplication candidates.
 */
export const DEDUP_SIMILARITY_THRESHOLD = 0.90;

/**
 * Measured similarity threshold for `possible_supersedes` reporting.
 * IMPORTANT: Matches at or above 0.88 are NEVER auto-applied as supersessions;
 * they are reported as non-auto-applied `possible_supersedes` candidates so the
 * caller or agent can review and explicitly confirm supersession.
 */
export const SUPERSESSION_CANDIDATE_THRESHOLD = 0.88;

/**
 * Measured similarity threshold for todo duplicate reporting.
 * `addTodo` reports existing open todos at or above 0.97 as `potential_duplicates`
 * without auto-merging so distinct work items are never silently collapsed.
 */
export const TODO_DUPLICATE_THRESHOLD = 0.97;

export const MEMORY_TODOS_TABLE = "memory_todos";
const TODOS_DB_FILE = "memory-todos.db";

export type MemoryTodoStatus = "open" | "completed" | "dropped";

export interface MemoryTodo {
  id: string;
  branch: string;
  text: string;
  status: MemoryTodoStatus;
  created_at: number;
  closed_at: number | null;
  drop_reason: string | null;
}

export interface TodoDuplicateCandidate {
  id: string;
  text: string;
  similarity: number;
}

export type AddTodoResult =
  | {
      ok: true;
      todo: MemoryTodo;
      potential_duplicates: TodoDuplicateCandidate[];
    }
  | { ok: false; reason: "empty" };

export type CompleteTodoResult =
  | { ok: true; id: string; closed_at: number }
  | { ok: false; reason: "not_found" | "already_closed" };

export type DropTodoResult =
  | { ok: true; id: string; closed_at: number; drop_reason: string }
  | { ok: false; reason: "reason_required" | "not_found" | "already_closed" };

export function memoryTodosDbPath(workspace: string): string {
  return path.join(workspaceStateDir(workspace), TODOS_DB_FILE);
}

function openTodosDb(workspace: string, readonly = false): Database | null {
  const dbPath = readonly
    ? existingWorkspaceStateFile(workspace, TODOS_DB_FILE)
    : workspaceStateFile(workspace, TODOS_DB_FILE);
  if (readonly && !existsSync(dbPath)) return null;
  ensureWorkspaceStateDir(workspace);
  ensurePrivateDir(path.dirname(dbPath));
  const db = new Database(dbPath, readonly ? { readonly: true } : { create: true });
  chmodSqliteFiles(dbPath);
  if (!readonly) {
    db.exec(`
CREATE TABLE IF NOT EXISTS ${MEMORY_TODOS_TABLE} (
  id TEXT PRIMARY KEY,
  branch TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL,
  closed_at INTEGER,
  drop_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_memory_todos_branch_status ON ${MEMORY_TODOS_TABLE}(branch, status);
`);
    chmodSqliteFiles(dbPath);
  }
  return db;
}

function closeTodosDb(db: Database, dbPath: string): void {
  try {
    chmodSqliteFiles(dbPath);
  } finally {
    db.close();
  }
}

function normalizeTodoText(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Normalized Levenshtein similarity in `[0, 1]` over whitespace/case-normalized text.
 * Deterministic and dependency-free; exact duplicates score 1.0 and 1-char typos in
 * typical todo descriptions score >= 0.97 (`TODO_DUPLICATE_THRESHOLD`).
 */
export function todoTextSimilarity(a: string, b: string): number {
  const sa = normalizeTodoText(a);
  const sb = normalizeTodoText(b);
  if (sa === sb) return sa.length === 0 ? 0 : 1;
  const maxLen = Math.max(sa.length, sb.length);
  if (maxLen === 0) return 0;

  const m = sa.length;
  const n = sb.length;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;

  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    const ca = sa.charCodeAt(i - 1);
    for (let j = 1; j <= n; j += 1) {
      const cost = ca === sb.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  const dist = prev[n]!;
  return Math.max(0, 1 - dist / maxLen);
}

function rowToTodo(row: Record<string, unknown>): MemoryTodo {
  return {
    id: String(row.id),
    branch: String(row.branch),
    text: String(row.text),
    status: String(row.status) as MemoryTodoStatus,
    created_at: Number(row.created_at),
    closed_at: row.closed_at != null ? Number(row.closed_at) : null,
    drop_reason: typeof row.drop_reason === "string" ? row.drop_reason : null,
  };
}

/**
 * Add an open todo to the `memory_todos` sidecar.
 * Reports existing open todos with similarity >= `TODO_DUPLICATE_THRESHOLD` (0.97)
 * in `potential_duplicates` without auto-merging.
 */
export function addTodo(
  workspace: string,
  text: string,
  opts?: { branch?: string; id?: string; nowMs?: number },
): AddTodoResult {
  assertSqliteReconcileBarrierClear("memory.todos.addTodo");
  const trimmed = text.trim();
  if (trimmed === "") return { ok: false, reason: "empty" };
  const branch = opts?.branch?.trim() || "default";
  const nowMs = opts?.nowMs ?? Date.now();
  const id = opts?.id?.trim() || `todo_${randomUUID().replace(/-/g, "").slice(0, 12)}`;

  const db = openTodosDb(workspace, false)!;
  const dbPath = memoryTodosDbPath(workspace);
  try {
    const existingRows = db
      .query(
        `SELECT id, text FROM ${MEMORY_TODOS_TABLE} WHERE branch = ? AND status = 'open' AND closed_at IS NULL`,
      )
      .all(branch) as Array<{ id: string; text: string }>;

    const potential_duplicates: TodoDuplicateCandidate[] = [];
    for (const existing of existingRows) {
      const similarity = todoTextSimilarity(trimmed, existing.text);
      if (similarity >= TODO_DUPLICATE_THRESHOLD) {
        potential_duplicates.push({ id: existing.id, text: existing.text, similarity });
      }
    }
    potential_duplicates.sort((a, b) => b.similarity - a.similarity || a.id.localeCompare(b.id));

    db.query(
      `INSERT INTO ${MEMORY_TODOS_TABLE} (id, branch, text, status, created_at, closed_at, drop_reason)
       VALUES (?, ?, ?, 'open', ?, NULL, NULL)`,
    ).run(id, branch, trimmed, nowMs);

    return {
      ok: true,
      todo: {
        id,
        branch,
        text: trimmed,
        status: "open",
        created_at: nowMs,
        closed_at: null,
        drop_reason: null,
      },
      potential_duplicates,
    };
  } finally {
    closeTodosDb(db, dbPath);
  }
}

/** List all open todos for a branch (or all branches when `branch` is omitted). */
export function listOpenTodos(
  workspace: string,
  opts?: { branch?: string },
): MemoryTodo[] {
  const db = openTodosDb(workspace, true);
  if (db === null) return [];
  const dbPath = memoryTodosDbPath(workspace);
  try {
    const branch = opts?.branch?.trim();
    const rows =
      branch !== undefined && branch !== ""
        ? (db
            .query(
              `SELECT * FROM ${MEMORY_TODOS_TABLE} WHERE branch = ? AND status = 'open' AND closed_at IS NULL ORDER BY created_at ASC, id ASC`,
            )
            .all(branch) as Array<Record<string, unknown>>)
        : (db
            .query(
              `SELECT * FROM ${MEMORY_TODOS_TABLE} WHERE status = 'open' AND closed_at IS NULL ORDER BY created_at ASC, id ASC`,
            )
            .all() as Array<Record<string, unknown>>);
    return rows.map(rowToTodo);
  } finally {
    closeTodosDb(db, dbPath);
  }
}

/** Mark an open todo as completed and stamp `closed_at`. */
export function completeTodo(
  workspace: string,
  id: string,
  opts?: { nowMs?: number },
): CompleteTodoResult {
  assertSqliteReconcileBarrierClear("memory.todos.completeTodo");
  const db = openTodosDb(workspace, false)!;
  const dbPath = memoryTodosDbPath(workspace);
  try {
    const row = db
      .query(`SELECT status, closed_at FROM ${MEMORY_TODOS_TABLE} WHERE id = ?`)
      .get(id) as { status: string; closed_at: number | null } | null;
    if (row === null) return { ok: false, reason: "not_found" };
    if (row.status !== "open" || row.closed_at !== null) {
      return { ok: false, reason: "already_closed" };
    }
    const closedAt = opts?.nowMs ?? Date.now();
    db.query(
      `UPDATE ${MEMORY_TODOS_TABLE} SET status = 'completed', closed_at = ? WHERE id = ?`,
    ).run(closedAt, id);
    return { ok: true, id, closed_at: closedAt };
  } finally {
    closeTodosDb(db, dbPath);
  }
}

/** Drop an open todo with a mandatory non-empty reason. */
export function dropTodo(
  workspace: string,
  id: string,
  reason: string,
  opts?: { nowMs?: number },
): DropTodoResult {
  assertSqliteReconcileBarrierClear("memory.todos.dropTodo");
  const trimmedReason = typeof reason === "string" ? reason.trim() : "";
  if (trimmedReason === "") return { ok: false, reason: "reason_required" };

  const db = openTodosDb(workspace, false)!;
  const dbPath = memoryTodosDbPath(workspace);
  try {
    const row = db
      .query(`SELECT status, closed_at FROM ${MEMORY_TODOS_TABLE} WHERE id = ?`)
      .get(id) as { status: string; closed_at: number | null } | null;
    if (row === null) return { ok: false, reason: "not_found" };
    if (row.status !== "open" || row.closed_at !== null) {
      return { ok: false, reason: "already_closed" };
    }
    const closedAt = opts?.nowMs ?? Date.now();
    db.query(
      `UPDATE ${MEMORY_TODOS_TABLE} SET status = 'dropped', closed_at = ?, drop_reason = ? WHERE id = ?`,
    ).run(closedAt, trimmedReason, id);
    return { ok: true, id, closed_at: closedAt, drop_reason: trimmedReason };
  } finally {
    closeTodosDb(db, dbPath);
  }
}

/** Read a single todo row by id (including completed/dropped rows). */
export function getTodo(workspace: string, id: string): MemoryTodo | null {
  const db = openTodosDb(workspace, true);
  if (db === null) return null;
  const dbPath = memoryTodosDbPath(workspace);
  try {
    const row = db
      .query(`SELECT * FROM ${MEMORY_TODOS_TABLE} WHERE id = ?`)
      .get(id) as Record<string, unknown> | null;
    return row ? rowToTodo(row) : null;
  } finally {
    closeTodosDb(db, dbPath);
  }
}
