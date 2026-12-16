/**
 * session-search.ts — FTS5 sidecar over session titles + user prompts (docs/12 F8).
 *
 * Adapted from Grok `xai-grok-session-search` (sidecar SQLite, title+content BM25,
 * content_hash skip) and HorizonCode/omp resume-picker list+filter UX. Rebuildable
 * cache only — authority remains `session.ts`. Schema shape matches
 * `memory/store.ts` (single fts5 virtual table; no external-content triggers).
 */

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, renameSync } from "node:fs";
import * as path from "node:path";
import { withFileLockSync } from "./file-lock";
import { chmodSqliteFiles, ensurePrivateDir, ensureWorkspaceStateDir, workspaceStateDir, workspaceStateFile } from "./paths";
import { assertSqliteReconcileBarrierClear } from "./session";

const FTS = "session_search_fts";
const META = "session_search_meta";

export interface SessionSearchDoc {
  sessionId: string;
  title: string;
  updated: string;
  /** Concatenated user prompts (searchable body). */
  content: string;
}

export interface SessionSearchHit {
  sessionId: string;
  title: string;
  updated: string;
  score: number;
  snippet: string;
}

/** The FTS sidecar: `<workspace>/.hz/state/session_search.db` (legacy `.hz/` copied on open). */
export function sessionSearchDbPath(workspace: string): string {
  return path.join(workspaceStateDir(workspace), "session_search.db");
}

/* ------------------- corruption heal (ruling 1282) ------------------- *
 * Grok `xai-grok-session-search` recovery parity: classify -> reprobe ->
 * quarantine under a cross-process lock -> recreate empty -> bump epoch.
 * The sidecar is a rebuildable cache, so healing never loses authority
 * (session.ts remains the source of truth; reindexSessionSearch refills).
 */

/** Bumped each time the sidecar is quarantined and recreated (ruling **1282**). */
let cacheEpoch = 0;

export function sessionSearchCacheEpoch(): number {
  return cacheEpoch;
}

/**
 * True when an error means the on-disk db is unusable (corrupt / not a
 * database). Specific phrases only — a bare "malformed" would also match a
 * bad FTS MATCH query, which must never trigger a heal.
 */
export function isUnusableSessionSearchDbError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const lower = msg.toLowerCase();
  return (
    lower.includes("disk image is malformed") ||
    lower.includes("malformed database schema") ||
    lower.includes("is not a database")
  );
}

type DbProbe = "healthy" | "unusable" | "inconclusive";

function probeSessionSearchDb(dbPath: string): DbProbe {
  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true });
    const rows = db.query("PRAGMA integrity_check").all() as Array<Record<string, unknown>>;
    const healthy =
      rows.length > 0 && rows.every((r) => Object.values(r).every((v) => v === "ok"));
    return healthy ? "healthy" : "unusable";
  } catch (err) {
    return isUnusableSessionSearchDbError(err) ? "unusable" : "inconclusive";
  } finally {
    try {
      db?.close();
    } catch {
      /* probe close best-effort */
    }
  }
}

/**
 * Move the sidecar db (+ `-wal`/`-shm`/`-journal` sidecars) aside to
 * `<name>.corrupt.<ts>` siblings. Returns the quarantined main path, or
 * undefined when the main file was absent or could not be renamed.
 */
export function quarantineSessionSearchDb(workspace: string): string | undefined {
  const dbPath = sessionSearchDbPath(workspace);
  const suffix = `.corrupt.${Date.now()}`;
  for (const side of ["-wal", "-shm", "-journal"]) {
    const sidePath = `${dbPath}${side}`;
    if (!existsSync(sidePath)) continue;
    try {
      renameSync(sidePath, `${sidePath}${suffix}`);
    } catch {
      /* sidecar left in place (HorizonCode: debug-log and continue) */
    }
  }
  if (!existsSync(dbPath)) return undefined;
  const dest = `${dbPath}${suffix}`;
  try {
    renameSync(dbPath, dest);
    return dest;
  } catch {
    return undefined;
  }
}

/**
 * Quarantine + recreate an unusable sidecar under the heal lock. Reprobes
 * first (a concurrent healer may already have fixed it). Returns true when
 * the on-disk index was replaced (epoch bumped).
 */
export function healSessionSearchDb(workspace: string): boolean {
  const dbPath = sessionSearchDbPath(workspace);
  ensureWorkspaceStateDir(workspace);
  ensurePrivateDir(path.dirname(dbPath));
  let healed = false;
  try {
    withFileLockSync(`${dbPath}.lock`, () => {
      if (probeSessionSearchDb(dbPath) !== "unusable") return;
      const quarantined = quarantineSessionSearchDb(workspace);
      // Recreate empty: openDb lays down the schema on a fresh path.
      const fresh = openDb(workspace);
      closeDb(fresh, dbPath);
      cacheEpoch += 1;
      healed = true;
      void quarantined;
    });
  } catch {
    return false; // heal lock unavailable: skip quarantine (Grok parity)
  }
  return healed;
}

function escapeFtsToken(token: string): string {
  return token.replace(/["'*]/g, " ").trim();
}

function ftsQuery(userQuery: string): string | undefined {
  const terms = userQuery
    .split(/\s+/)
    .map(escapeFtsToken)
    .filter((t) => t.length > 0);
  if (terms.length === 0) return undefined;
  return terms.map((t) => `"${t}"`).join(" AND ");
}

function contentHash(title: string, content: string): string {
  return createHash("sha256").update(title).update("\0").update(content).digest("hex");
}

function openDb(workspace: string): Database {
  ensureWorkspaceStateDir(workspace);
  const dbPath = workspaceStateFile(workspace, "session_search.db");
  ensurePrivateDir(path.dirname(dbPath));
  const db = new Database(dbPath, { create: true });
  chmodSqliteFiles(dbPath);
  try {
    db.exec(`
CREATE TABLE IF NOT EXISTS ${META} (
  session_id TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS ${FTS} USING fts5(
  session_id UNINDEXED,
  title,
  content,
  updated UNINDEXED,
  tokenize='porter'
);
`);
  } catch (err) {
    // Close before propagating: a leaked handle blocks the heal quarantine
    // rename on Windows (ruling **1282**).
    try {
      db.close();
    } catch {
      /* close best-effort */
    }
    throw err;
  }
  chmodSqliteFiles(dbPath);
  return db;
}

function closeDb(db: Database, dbPath: string): void {
  try {
    chmodSqliteFiles(dbPath);
  } finally {
    db.close();
  }
}

/** Upsert one session document; no-op when title+content hash unchanged. */
export function upsertSessionSearch(workspace: string, doc: SessionSearchDoc): void {
  assertSqliteReconcileBarrierClear("session-search.upsertSessionSearch");
  try {
    upsertSessionSearchOnce(workspace, doc);
  } catch (err) {
    // Corrupt sidecar (ruling **1282**): quarantine + recreate, retry once.
    if (isUnusableSessionSearchDbError(err) && healSessionSearchDb(workspace)) {
      upsertSessionSearchOnce(workspace, doc);
      return;
    }
    throw err;
  }
}

function upsertSessionSearchOnce(workspace: string, doc: SessionSearchDoc): void {
  const hash = contentHash(doc.title, doc.content);
  const db = openDb(workspace);
  try {
    const prev = db
      .query(`SELECT content_hash FROM ${META} WHERE session_id = ?`)
      .get(doc.sessionId) as { content_hash: string } | null;
    if (prev?.content_hash === hash) return;
    db.transaction(() => {
      db.run(`DELETE FROM ${FTS} WHERE session_id = ?`, [doc.sessionId]);
      db.run(`INSERT INTO ${FTS} (session_id, title, content, updated) VALUES (?, ?, ?, ?)`, [
        doc.sessionId,
        doc.title,
        doc.content,
        doc.updated,
      ]);
      db.run(
        `INSERT INTO ${META} (session_id, content_hash) VALUES (?, ?)
         ON CONFLICT(session_id) DO UPDATE SET content_hash = excluded.content_hash`,
        [doc.sessionId, hash],
      );
    })();
  } finally {
    closeDb(db, sessionSearchDbPath(workspace));
  }
}

export function removeSessionSearch(workspace: string, sessionId: string): void {
  assertSqliteReconcileBarrierClear("session-search.removeSessionSearch");
  try {
    removeSessionSearchOnce(workspace, sessionId);
  } catch (err) {
    if (isUnusableSessionSearchDbError(err) && healSessionSearchDb(workspace)) {
      removeSessionSearchOnce(workspace, sessionId);
      return;
    }
    throw err;
  }
}

function removeSessionSearchOnce(workspace: string, sessionId: string): void {
  const db = openDb(workspace);
  try {
    db.transaction(() => {
      db.run(`DELETE FROM ${FTS} WHERE session_id = ?`, [sessionId]);
      db.run(`DELETE FROM ${META} WHERE session_id = ?`, [sessionId]);
    })();
  } finally {
    closeDb(db, sessionSearchDbPath(workspace));
  }
}

/** BM25 rank score with a small recency boost (lower = better, HorizonCode implementation ruling **273**). */
export function sessionSearchRankScore(bm25Score: number, updatedIso: string, nowMs = Date.now()): number {
  const updated = Date.parse(updatedIso);
  if (!Number.isFinite(updated)) return bm25Score;
  const ageMs = Math.max(0, nowMs - updated);
  const halfLifeMs = 7 * 86_400_000;
  const recency = 0.12 * Math.exp(-ageMs / halfLifeMs);
  return bm25Score - recency;
}

function snippetFor(content: string, query: string, max = 120): string {
  const flat = content.replace(/\s+/g, " ").trim();
  if (flat === "") return "";
  const first = query.trim().split(/\s+/).find((t) => t.length > 0)?.toLowerCase();
  if (first) {
    const idx = flat.toLowerCase().indexOf(first);
    if (idx >= 0) {
      const start = Math.max(0, idx - 24);
      const slice = flat.slice(start, start + max);
      return (start > 0 ? "…" : "") + slice + (start + max < flat.length ? "…" : "");
    }
  }
  return flat.length <= max ? flat : flat.slice(0, max) + "…";
}

/** BM25-ranked sessions matching `query` against title + user-prompt body. */
export function searchSessions(workspace: string, query: string, limit = 20): SessionSearchHit[] {
  const match = ftsQuery(query);
  if (match === undefined) return [];
  try {
    return searchSessionsOnce(workspace, query, limit, match);
  } catch (err) {
    // Corrupt sidecar (ruling **1282**): heal once, then retry on the fresh index.
    if (isUnusableSessionSearchDbError(err) && healSessionSearchDb(workspace)) {
      try {
        return searchSessionsOnce(workspace, query, limit, match);
      } catch {
        return [];
      }
    }
    return [];
  }
}

function searchSessionsOnce(
  workspace: string,
  query: string,
  limit: number,
  match: string,
): SessionSearchHit[] {
  const db = openDb(workspace);
  try {
    const rows = db
      .query(
        `SELECT session_id, title, content, updated, bm25(${FTS}) AS score
         FROM ${FTS}
         WHERE ${FTS} MATCH ?
         ORDER BY score
         LIMIT ?`,
      )
      .all(match, Math.max(1, limit)) as Array<{
      session_id: string;
      title: string;
      content: string;
      updated: string;
      score: number;
    }>;
    const nowMs = Date.now();
    const ranked = rows
      .map((r) => ({
        sessionId: r.session_id,
        title: r.title,
        updated: r.updated,
        score: Number(r.score),
        snippet: snippetFor(r.content, query),
        rank: sessionSearchRankScore(Number(r.score), r.updated, nowMs),
      }))
      .sort(
        (a, b) =>
          a.rank - b.rank || Date.parse(b.updated) - Date.parse(a.updated) || a.sessionId.localeCompare(b.sessionId),
      );
    return ranked.map(({ rank: _rank, ...hit }) => hit);
  } finally {
    closeDb(db, sessionSearchDbPath(workspace));
  }
}

/** Rebuild from a listing + per-session user-prompt extractor (bootstrap / heal). */
export function reindexSessionSearch(
  workspace: string,
  sessions: ReadonlyArray<{ id: string; title: string; updated: string }>,
  userContentFor: (sessionId: string) => string,
): number {
  let n = 0;
  for (const s of sessions) {
    upsertSessionSearch(workspace, {
      sessionId: s.id,
      title: s.title,
      updated: s.updated,
      content: userContentFor(s.id),
    });
    n += 1;
  }
  return n;
}
