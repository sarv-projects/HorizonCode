/**
 * saved-allows-sql.ts — workspace-scoped SQLite rows (HorizonCode permission/sql HorizonCode implementation).
 *
 * Primary store: `saved_allows` in `sessionDbPath(workspace)` (project = workspace).
 * `saved-allows.json` remains a 0600 export mirror for inspection and legacy tooling.
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import type { KernelClient } from "./kernel-client";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import type { GuardKind } from "../contracts";
import { withEffectR170BunMutationFenceSync } from "./effect-r170-bun-mutation-fence";
import { effectHostKernelMode } from "./effect-kernel-mutation-route";
import { withFileLock, withFileLockSync } from "./file-lock";
import { migrateSessionDb } from "./session-migrate";
import { chmodSqliteFiles, sessionDbPath } from "./paths";
import { assertSqliteReconcileBarrierClear } from "./session";
import type { SavedAllowRow } from "./saved-allows";

const SAVE_LOCK_SUFFIX = ".saved-allows.lock";

function openSavedAllowsDb(workspace: string, readonly = false): Database | null {
  const dbPath = sessionDbPath(workspace);
  const dir = path.dirname(dbPath);
  // A presentation/doctor read must never create `.hz/state` (or fail on a
  // read-only workspace). Only a writer creates the directory and schema.
  if (readonly && (!existsSync(dir) || !existsSync(dbPath))) return null;
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const db = new Database(dbPath, readonly ? { readonly: true } : { create: true });
  if (!readonly) {
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA synchronous = FULL;");
    } catch {
      /* best effort */
    }
    migrateSessionDb(db);
  }
  return db;
}

function rowFromSql(row: {
  kind: string;
  target: string;
  action: string | null;
  saved_at: string;
}): SavedAllowRow | null {
  const kind = row.kind?.trim() ?? "";
  const target = row.target?.trim() ?? "";
  if (kind === "" || target === "" || target.endsWith("*")) return null;
  const out: SavedAllowRow = { kind: kind as GuardKind, target, savedAt: row.saved_at };
  if (typeof row.action === "string" && row.action !== "") out.action = row.action;
  return out;
}

/** Load rows from SQLite (newest `saved_at` first). */
export function loadSavedAllowsSql(workspace: string): SavedAllowRow[] {
  const db = openSavedAllowsDb(workspace, true);
  if (db === null) return [];
  try {
    const raw = db
      .query(
        `SELECT kind, target, action, saved_at FROM saved_allows ORDER BY saved_at DESC, kind, target`,
      )
      .all() as Array<{ kind: string; target: string; action: string | null; saved_at: string }>;
    return raw.map(rowFromSql).filter((r): r is SavedAllowRow => r !== null);
  } finally {
    db.close();
  }
}

function enforceCap(db: Database, cap: number): void {
  db.run(
  `DELETE FROM saved_allows WHERE rowid NOT IN (
    SELECT rowid FROM saved_allows ORDER BY saved_at DESC LIMIT ?
  )`,
    [cap],
  );
}

/**
 * Kernel route registration (ruling 1393): set by createRuntime when a
 * KernelClient exists. Sync SQL writes delegate to a serialized async
 * chain over the kernel `sqlite.exec` dispatch (ruling 1392).
 */
let savedAllowsRoute: { kernel: KernelClient; workspace: string } | undefined;
let savedAllowsWriteChain: Promise<void> = Promise.resolve();

export function setSavedAllowsRoute(kernel: KernelClient, workspace: string): void {
  savedAllowsRoute = { kernel, workspace };
}

export function clearSavedAllowsRouteForTests(): void {
  savedAllowsRoute = undefined;
}

/** Enqueue a best-effort routed write on the shared chain (mirror route). */
export function enqueueSavedAllowsWrite(task: () => Promise<void>): void {
  savedAllowsWriteChain = savedAllowsWriteChain.then(async () => {
    try {
      await task();
    } catch {
      /* best effort */
    }
  });
}

/** Drain pending routed saved-allows writes (tests / shutdown). */
export function flushSavedAllowsWrites(): Promise<void> {
  return savedAllowsWriteChain;
}

export function trustedSavedAllowsRoute(workspace: string): { kernel: KernelClient; workspace: string } | undefined {
  return savedAllowsRoute !== undefined &&
    savedAllowsRoute.kernel.mode === "trusted" &&
    effectHostKernelMode(process.env) !== "off" &&
    path.resolve(savedAllowsRoute.workspace) === path.resolve(workspace)
    ? savedAllowsRoute
    : undefined;
}

const SAVED_ALLOWS_DDL: Array<{ sql: string; params: unknown[] }> = [
  {
    sql: "CREATE TABLE IF NOT EXISTS saved_allows (kind TEXT NOT NULL, target TEXT NOT NULL, action TEXT, saved_at TEXT NOT NULL, PRIMARY KEY (kind, target))",
    params: [],
  },
  { sql: "CREATE INDEX IF NOT EXISTS idx_saved_allows_saved_at ON saved_allows(saved_at)", params: [] },
];

type SqliteStatement = { sql: string; params: unknown[] };

async function executeSavedAllowsStatementsUnlocked(
  kernel: KernelClient,
  workspace: string,
  statements: SqliteStatement[],
): Promise<void> {
  const dbPath = sessionDbPath(workspace);
  const rel = path.relative(path.resolve(workspace), path.resolve(dbPath));
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("[effect-host-kernel] saved-allows sqlite refused: database outside workspace");
  }
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const current = existsSync(dbPath) ? readFileSync(dbPath) : null;
  const result = await kernel.executeEffect({
    effectId: `saved-allows-sql-${randomBytes(8).toString("hex")}`,
    sandboxRoot: workspace,
    dispatch: {
      kind: "sqlite.exec",
      spec: {
        path: rel,
        statements,
        expectedPreimageDigest: current !== null ? createHash("sha256").update(current).digest("hex") : null,
      },
    },
  });
  if (result.verdict !== "settled") {
    throw new Error(`[effect-host-kernel] saved-allows kernel write not settled (${result.verdict})`);
  }
  try {
    chmodSqliteFiles(dbPath);
  } catch {
    /* best effort */
  }
}

async function executeSavedAllowsStatements(
  kernel: KernelClient,
  workspace: string,
  statements: SqliteStatement[],
): Promise<void> {
  const dbPath = sessionDbPath(workspace);
  await withFileLock(`${dbPath}${SAVE_LOCK_SUFFIX}`, async () => {
    await executeSavedAllowsStatementsUnlocked(kernel, workspace, statements);
  });
}

/** Kernel-routed saved-allows upsert (ruling 1393, closes 1189 SQL OPEN). */
export async function upsertSavedAllowsSqlGuarded(
  kernel: KernelClient,
  workspace: string,
  rows: SavedAllowRow[],
  cap: number,
): Promise<void> {
  assertSqliteReconcileBarrierClear("saved-allows-sql.upsertSavedAllowsSqlGuarded");
  const statements: SqliteStatement[] = [...SAVED_ALLOWS_DDL];
  for (const row of rows) {
    if (row.target === "" || row.target.endsWith("*")) continue;
    statements.push({
      sql: "INSERT INTO saved_allows (kind, target, action, saved_at) VALUES (?, ?, ?, ?) ON CONFLICT(kind, target) DO UPDATE SET action = excluded.action, saved_at = excluded.saved_at",
      params: [row.kind, row.target, row.action ?? null, row.savedAt],
    });
  }
  statements.push({
    sql: "DELETE FROM saved_allows WHERE rowid NOT IN (SELECT rowid FROM saved_allows ORDER BY saved_at DESC LIMIT ?)",
    params: [cap],
  });
  await executeSavedAllowsStatements(kernel, workspace, statements);
}

/** Kernel-routed JSON import when SQL empty (ruling 1393). */
export async function importJsonIntoSqlIfEmptyGuarded(
  kernel: KernelClient,
  workspace: string,
  jsonRows: SavedAllowRow[],
  cap: number,
): Promise<boolean> {
  if (jsonRows.length === 0) return false;
  assertSqliteReconcileBarrierClear("saved-allows-sql.importJsonIntoSqlIfEmptyGuarded");
  const dbPath = sessionDbPath(workspace);
  let imported = false;
  await withFileLock(`${dbPath}${SAVE_LOCK_SUFFIX}`, async () => {
    if (loadSavedAllowsSql(workspace).length > 0) return;
    const statements: SqliteStatement[] = [...SAVED_ALLOWS_DDL];
    for (const row of jsonRows.slice(-cap)) {
      if (row.target === "" || row.target.endsWith("*")) continue;
      statements.push({
        sql: "INSERT OR REPLACE INTO saved_allows (kind, target, action, saved_at) VALUES (?, ?, ?, ?)",
        params: [row.kind, row.target, row.action ?? null, row.savedAt],
      });
    }
    await executeSavedAllowsStatementsUnlocked(kernel, workspace, statements);
    imported = true;
  });
  return imported;
}
/** Upsert one row and enforce cap inside Bun R170 fence + file lock + transaction. */
export function upsertSavedAllowsSql(workspace: string, rows: SavedAllowRow[], cap: number): void {
  // Ruling 1393: trusted registered kernel lands via serialized sqlite.exec chain.
  const route = trustedSavedAllowsRoute(workspace);
  if (route !== undefined) {
    const k = route.kernel;
    const ws = route.workspace;
    const rw = rows;
    savedAllowsWriteChain = savedAllowsWriteChain.then(async () => {
      try {
        await upsertSavedAllowsSqlGuarded(k, ws, rw, cap);
      } catch {
        /* best effort: durable recall retries on next save */
      }
    });
    return;
  }
  // Ruling 1189: under EffectHost-on refuse ambient Bun saved-allows SQLite mutate (OwnerLog route OPEN).
  if (effectHostKernelMode(process.env) !== "off") {
    throw new Error(
      "[effect-host-kernel] upsertSavedAllowsSql refused: ambient Bun write blocked under EffectHost",
    );
  }
  assertSqliteReconcileBarrierClear("saved-allows-sql.upsertSavedAllowsSql");
  const dbPath = sessionDbPath(workspace);
  // P0-3/1002: serialize saved-allows SQLite writes with workspace Bun mutations (EffectHost off only).
  withEffectR170BunMutationFenceSync(workspace, () => {
    withFileLockSync(`${dbPath}${SAVE_LOCK_SUFFIX}`, () => {
      const db = openSavedAllowsDb(workspace);
      if (db === null) throw new Error("saved-allows: cannot open the workspace database for writing");
      try {
        const run = db.transaction(() => {
          const upsert = db.prepare(
            `INSERT INTO saved_allows (kind, target, action, saved_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(kind, target) DO UPDATE SET action = excluded.action, saved_at = excluded.saved_at`,
          );
          for (const row of rows) {
            if (row.target === "" || row.target.endsWith("*")) continue;
            upsert.run(row.kind, row.target, row.action ?? null, row.savedAt);
          }
          enforceCap(db, cap);
        });
        run();
      } finally {
        db.close();
      }
    });
  });
}

/** Import JSON rows when the SQL table is empty (legacy workspaces). */
export function importJsonIntoSqlIfEmpty(workspace: string, jsonRows: SavedAllowRow[], cap: number): boolean {
  if (jsonRows.length === 0) return false;
  // Ruling 1393: trusted registered kernel imports via serialized chain (this call reports not-yet-imported; next load sees rows).
  const route = trustedSavedAllowsRoute(workspace);
  if (route !== undefined) {
    const k = route.kernel;
    const ws = route.workspace;
    const jr = jsonRows;
    savedAllowsWriteChain = savedAllowsWriteChain.then(async () => {
      try {
        await importJsonIntoSqlIfEmptyGuarded(k, ws, jr, cap);
      } catch {
        /* best effort */
      }
    });
    return false;
  }
  // Ruling 1189: under EffectHost-on skip ambient Bun saved-allows import.
  if (effectHostKernelMode(process.env) !== "off") return false;
  assertSqliteReconcileBarrierClear("saved-allows-sql.importJsonIntoSqlIfEmpty");
  const dbPath = sessionDbPath(workspace);
  let imported = false;
  withEffectR170BunMutationFenceSync(workspace, () => {
    withFileLockSync(`${dbPath}${SAVE_LOCK_SUFFIX}`, () => {
      const db = openSavedAllowsDb(workspace);
      if (db === null) throw new Error("saved-allows: cannot open the workspace database for import");
      try {
        const count = (db.query("SELECT COUNT(*) AS c FROM saved_allows").get() as { c: number }).c;
        if (count > 0) return;
        const run = db.transaction(() => {
          for (const row of jsonRows.slice(-cap)) {
            if (row.target === "" || row.target.endsWith("*")) continue;
            db.run(
              `INSERT OR REPLACE INTO saved_allows (kind, target, action, saved_at) VALUES (?, ?, ?, ?)`,
              [row.kind, row.target, row.action ?? null, row.savedAt],
            );
          }
        });
        run();
        imported = true;
      } finally {
        db.close();
      }
    });
  });
  return imported;
}