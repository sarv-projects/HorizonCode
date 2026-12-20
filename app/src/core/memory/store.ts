/**
 * store.ts — SQLite FTS5 recall with partitioned banks (docs/33 §5.4 partial).
 */

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import * as path from "node:path";
import {
  chmodSqliteFiles,
  ensurePrivateDir,
  ensureWorkspaceStateDir,
  stateRoot,
  workspaceStateDir,
  workspaceStateFile,
} from "../paths";
import {
  MEMORY_BANKS,
  PROJECT_BANK,
  SHARED_RECALL_BANKS,
  type MemoryBankId,
  bankStorageKind,
  userMemoryDbPath,
} from "./banks";
import { loadMemoryManifest, loadMemoryTopicBodies } from "./manifest";
import { mmrLiteSelect } from "./mmr-lite";
import { assertSqliteReconcileBarrierClear } from "../session";
import { metricContract } from "../metrics";
import { sha256Hex } from "../canon";
import { maskSecrets } from "../compaction";
import { reciprocalRankFusion } from "./rrf";
import {
  activeStoreDayDecay,
  applyUsageBoost,
  PINNED_SCORE_CAP,
  storeDayDecay,
  utcDayFromMs,
} from "./decay";
import {
  applySupersession,
  factKey,
  redirectSupersededMatches,
  type MemoryFactRow,
  type SupersessionNode,
} from "./supersession";
import {
  ensureTrashTable,
  snapshotExistingFactToTrash,
} from "./trash";

const TABLE = "memory_fts";

export type MemoryHit = {
  bank: MemoryBankId;
  content: string;
  /** Original matched memory id when redirected from a superseded memory to its terminal active successor. */
  matched_via?: string;
};

export type MemorySearchOptions = {
  limit?: number;
  /** When set, search only these banks. Default: `[project]`. */
  banks?: readonly MemoryBankId[];
  /**
   * When true, rerank BM25 candidates with lexical MMR-lite diversity (no embeddings).
   * `sharedMemorySearch` enables this by default.
   */
  diversify?: boolean;
  /** When true, fuse RRF + store-day decay + supersession (opt-in; default false). */
  rank?: boolean;
  /** Optional content→storedAtMs overrides used by ranked decay/supersession. */
  storedAt?: Map<string, number>;
};

export const MEMORY_FACT_MAX_CHARS = 5000;

/** The recall index: `<workspace>/.hz/state/memory.db` (legacy `.hz/` copied on open). */
export function memoryDbPath(workspace: string): string {
  return path.join(workspaceStateDir(workspace), "memory.db");
}

export function memoryDbPathForBank(workspace: string, bank: MemoryBankId, home?: string): string {
  return bankStorageKind(bank) === "workspace" ? memoryDbPath(workspace) : userMemoryDbPath(home);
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

function tableHasBankColumn(db: Database): boolean {
  const row = db
    .query(`SELECT sql FROM sqlite_master WHERE type='table' AND name=?`)
    .get(TABLE) as { sql: string } | null;
  if (row === null) return false;
  return row.sql.includes("bank");
}

function migrateLegacyFtsIfNeeded(db: Database): void {
  if (tableHasBankColumn(db)) return;
  const legacy = db.query(`SELECT content FROM ${TABLE}`).all() as Array<{ content: string }>;
  db.exec(`DROP TABLE ${TABLE};`);
  db.exec(
    `CREATE VIRTUAL TABLE ${TABLE} USING fts5(content, bank UNINDEXED, tokenize='porter');`,
  );
  if (legacy.length === 0) return;
  const insert = db.query(`INSERT INTO ${TABLE}(content, bank) VALUES (?, ?)`);
  const tx = db.transaction((rows: Array<{ content: string }>) => {
    for (const r of rows) {
      const text = r.content.trim();
      if (text !== "") insert.run(text, PROJECT_BANK);
    }
  });
  tx(legacy);
}

function migrateFactMetaColumns(db: Database): void {
  const cols = new Set(
    (db.query(`PRAGMA table_info(memory_fact_meta)`).all() as Array<{ name: string }>).map(
      (c) => c.name,
    ),
  );
  const additions: Array<[string, string]> = [
    ["store_day", "TEXT"],
    ["source", "TEXT NOT NULL DEFAULT 'user'"],
    ["access_count", "INTEGER NOT NULL DEFAULT 0"],
    ["pinned", "INTEGER NOT NULL DEFAULT 0"],
    ["superseded_by", "TEXT"],
    ["dead", "INTEGER NOT NULL DEFAULT 0"],
    ["metadata_json", "TEXT"],
    ["embedding", "BLOB"],
  ];
  for (const [col, def] of additions) {
    if (!cols.has(col)) {
      db.exec(`ALTER TABLE memory_fact_meta ADD COLUMN ${col} ${def};`);
    }
  }
}

function recordStoreDayInDb(db: Database, storedAtIso: string, source?: string): string {
  const parsed = Date.parse(storedAtIso);
  const dayUtc = Number.isNaN(parsed) ? storedAtIso.slice(0, 10) : utcDayFromMs(parsed);
  if (source !== "hook" && dayUtc.length === 10) {
    db.query(`INSERT OR IGNORE INTO memory_store_days (day_utc) VALUES (?)`).run(dayUtc);
  }
  return dayUtc;
}

function countActiveStoreDaysAfter(db: Database, storeDayUtc: string): number {
  const row = db
    .query(`SELECT COUNT(*) AS n FROM memory_store_days WHERE day_utc > ?`)
    .get(storeDayUtc) as { n: number } | null;
  return row ? Number(row.n) : 0;
}

function openDbAt(dbPath: string): Database {
  ensurePrivateDir(path.dirname(dbPath));
  const db = new Database(dbPath, { create: true });
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA busy_timeout = 5000;");
  } catch {
    /* ignore on read-only or unsupported environments */
  }
  chmodSqliteFiles(dbPath);
  const exists = db
    .query(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`)
    .get(TABLE) as { name: string } | null;
  if (exists === null) {
    db.exec(
      `CREATE VIRTUAL TABLE ${TABLE} USING fts5(content, bank UNINDEXED, tokenize='porter');`,
    );
  } else {
    migrateLegacyFtsIfNeeded(db);
  }
  // ADDITIVE (plan Task 24 + Track D): store-day metadata, access count, pinning,
  // supersession pointers, dead flag, optional metadata/embedding blob.
  db.exec(
    `CREATE TABLE IF NOT EXISTS memory_fact_meta (content_sha256 TEXT PRIMARY KEY, stored_at TEXT NOT NULL);`,
  );
  migrateFactMetaColumns(db);
  // Track D: true active store-day clock (only non-hook stores advance this table).
  db.exec(`CREATE TABLE IF NOT EXISTS memory_store_days (day_utc TEXT PRIMARY KEY);`);
  // Track D: transactional trash snapshots with 30-day retention.
  ensureTrashTable(db);
  // V-20: per-bank freshness watermark for a fully rebuilt recall index.
  db.exec(
    `CREATE TABLE IF NOT EXISTS memory_index_meta (bank TEXT PRIMARY KEY, watermark TEXT NOT NULL, model_fingerprint TEXT NOT NULL);`,
  );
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

function openWorkspaceDb(workspace: string): Database {
  ensureWorkspaceStateDir(workspace);
  return openDbAt(workspaceStateFile(workspace, "memory.db"));
}

function openUserDb(home?: string): Database {
  return openDbAt(userMemoryDbPath(home));
}

function dbForBank(workspace: string, bank: MemoryBankId, home?: string): Database {
  return bankStorageKind(bank) === "workspace" ? openWorkspaceDb(workspace) : openUserDb(home);
}

/**
 * V-20: stable fingerprint of the model that produced a recall index. Derived
 * from the active provider/model ids, not a hash of weights (which the runtime
 * cannot observe). Both ids are additive config and may be absent.
 */
export function modelVersionFingerprint(
  provider: string | undefined,
  model: string | undefined,
): string {
  return `${provider?.trim() || "unknown"}:${model?.trim() || "unknown"}`;
}

/** V-20: deterministic watermark of the facts and the model fingerprint. */
export function memoryIndexWatermark(
  facts: readonly string[],
  modelFingerprint: string,
): string {
  const normalized = [...facts].map((f) => f.trim()).filter((f) => f !== "").sort();
  return sha256Hex(JSON.stringify({ facts: normalized, modelFingerprint }));
}

/** V-20: freshness metadata for a bank's rebuilt recall index, or undefined. */
export function memoryIndexMeta(
  workspace: string,
  bank: MemoryBankId = PROJECT_BANK,
  home?: string,
): { watermark: string; modelFingerprint: string } | undefined {
  const dbPath = memoryDbPathForBank(workspace, bank, home);
  const db = dbForBank(workspace, bank, home);
  try {
    const row = db
      .query(`SELECT watermark, model_fingerprint FROM memory_index_meta WHERE bank=?`)
      .get(bank) as { watermark: string; model_fingerprint: string } | null;
    return row === null
      ? undefined
      : { watermark: row.watermark, modelFingerprint: row.model_fingerprint };
  } finally {
    closeDb(db, dbPath);
  }
}

/**
 * V-20 (ruling 930): refresh a bank's watermark once per incremental call,
 * preserving whatever model fingerprint a full rebuild recorded. The rescan is
 * per CALL, not per fact (a per-fact scan was rejected as a perf regression).
 */
function refreshIndexWatermark(db: Database, bank: MemoryBankId): void {
  const meta = db
    .query(`SELECT model_fingerprint FROM memory_index_meta WHERE bank=?`)
    .get(bank) as { model_fingerprint: string } | null;
  const fingerprint = meta?.model_fingerprint ?? "unknown";
  const rows = db
    .query(`SELECT content FROM ${TABLE} WHERE bank=?`)
    .all(bank) as Array<{ content: string }>;
  db.query(
    `INSERT INTO memory_index_meta(bank, watermark, model_fingerprint) VALUES (?, ?, ?)
     ON CONFLICT(bank) DO UPDATE SET watermark=excluded.watermark, model_fingerprint=excluded.model_fingerprint`,
  ).run(bank, memoryIndexWatermark(rows.map((row) => row.content), fingerprint), fingerprint);
}

/** Test hook: replace one bank's facts in the appropriate db file (snapshots replaced rows to trash). */
export function replaceMemoryIndex(
  workspace: string,
  facts: readonly string[],
  bank: MemoryBankId = PROJECT_BANK,
  home?: string,
  opts?: { modelFingerprint?: string; nowMs?: number },
): void {
  assertSqliteReconcileBarrierClear("memory.store.replaceMemoryIndex");
  const dbPath = memoryDbPathForBank(workspace, bank, home);
  const db = dbForBank(workspace, bank, home);
  try {
    const nowMs = opts?.nowMs ?? Date.now();
    const existing = db
      .query(`SELECT content FROM ${TABLE} WHERE bank=?`)
      .all(bank) as Array<{ content: string }>;
    const insert = db.query(`INSERT INTO ${TABLE}(content, bank) VALUES (?, ?)`);
    const delBank = db.query(`DELETE FROM ${TABLE} WHERE bank=?`);
    const fingerprint =
      opts?.modelFingerprint ??
      modelVersionFingerprint(process.env.HZ_PROVIDER, process.env.HZ_MODEL);
    const upsertWatermark = db.query(
      `INSERT INTO memory_index_meta(bank, watermark, model_fingerprint) VALUES (?, ?, ?)
       ON CONFLICT(bank) DO UPDATE SET watermark=excluded.watermark, model_fingerprint=excluded.model_fingerprint`,
    );

    const tx = db.transaction((rows: readonly string[]) => {
      for (const oldRow of existing) {
        const oldText = oldRow.content.trim();
        if (oldText !== "") {
          snapshotExistingFactToTrash(db, bank, oldText, "replace", nowMs);
        }
      }
      delBank.run(bank);
      for (const row of rows) {
        const text = row.trim();
        if (text !== "") insert.run(text, bank);
      }
      upsertWatermark.run(bank, memoryIndexWatermark(rows, fingerprint), fingerprint);
    });
    tx(facts);
  } finally {
    closeDb(db, dbPath);
  }
}

function reindexProjectFromManifestIfEmpty(workspace: string, db: Database): void {
  const row = db
    .query(`SELECT count(*) as n FROM ${TABLE} WHERE bank=?`)
    .get(PROJECT_BANK) as { n: number };
  if (row.n > 0) return;
  const facts: string[] = [];
  const manifest = loadMemoryManifest(workspace);
  if (manifest !== undefined) {
    for (const l of manifest.split(/\r?\n/)) {
      const line = l.replace(/^[-*]\s+/, "").trim();
      if (line.length === 0 || line.startsWith("[") || line.startsWith("> WARNING:")) continue;
      facts.push(line);
    }
  }
  for (const topic of loadMemoryTopicBodies(workspace)) facts.push(topic);
  if (facts.length === 0) return;
  const insert = db.query(`INSERT INTO ${TABLE}(content, bank) VALUES (?, ?)`);
  const tx = db.transaction((rows: string[]) => {
    for (const line of rows) insert.run(line, PROJECT_BANK);
  });
  tx(facts);
}

type ScoredRow = { content: string; bank: string; rank: number };

function searchOneBankScored(
  workspace: string,
  bank: MemoryBankId,
  match: string,
  limit: number,
  home?: string,
): ScoredRow[] {
  const db = dbForBank(workspace, bank, home);
  const dbPath = memoryDbPathForBank(workspace, bank, home);
  try {
    if (bank === PROJECT_BANK) reindexProjectFromManifestIfEmpty(workspace, db);
    const rows = db
      .query(
        `SELECT content, bank, bm25(${TABLE}) AS rank FROM ${TABLE} WHERE bank=? AND ${TABLE} MATCH ? ORDER BY bm25(${TABLE}) LIMIT ?`,
      )
      .all(bank, match, limit) as ScoredRow[];
    return rows;
  } catch {
    return [];
  } finally {
    closeDb(db, dbPath);
  }
}

function searchOneBank(
  workspace: string,
  bank: MemoryBankId,
  match: string,
  limit: number,
  home?: string,
  diversify = false,
): MemoryHit[] {
  const fetchLimit = diversify ? Math.max(limit * 4, limit + 4) : limit;
  const rows = searchOneBankScored(workspace, bank, match, fetchLimit, home);
  const picked = diversify
    ? mmrLiteSelect(
        rows.map((r) => ({ content: r.content, rank: r.rank, bank: r.bank })),
        limit,
      )
    : rows.slice(0, limit);
  return picked.map((r) => ({ bank: bank, content: r.content }));
}

/** BM25-ranked hits from one or more banks (default: project only). */
export function memorySearchHits(
  workspace: string,
  query: string,
  opts: MemorySearchOptions = {},
  home?: string,
): MemoryHit[] {
  const match = ftsQuery(query);
  if (match === undefined) return [];
  const limit = opts.limit ?? 8;
  const banks = opts.banks ?? [PROJECT_BANK];
  const diversify = opts.diversify === true;
  const perBank = Math.max(1, Math.ceil(limit / banks.length));
  const merged: MemoryHit[] = [];
  for (const bank of banks) {
    merged.push(...searchOneBank(workspace, bank, match, perBank, home, diversify));
  }
  return merged.slice(0, limit);
}

type FactMetaRecord = {
  storedAt: string;
  storedAtMs: number;
  storeDay: string;
  source: string;
  accessCount: number;
  pinned: boolean;
  supersededBy: string | null;
  dead: boolean;
};

function loadBankMetaAndNodes(
  workspace: string,
  bank: MemoryBankId,
  home?: string,
): {
  metaByHash: Map<string, FactMetaRecord>;
  nodes: Map<string, SupersessionNode & { bank: MemoryBankId }>;
  storeDaysAfter: (dayUtc: string) => number;
} {
  const dbPath = memoryDbPathForBank(workspace, bank, home);
  const db = dbForBank(workspace, bank, home);
  try {
    const metaByHash = new Map<string, FactMetaRecord>();
    const metaRows = db
      .query(
        `SELECT content_sha256, stored_at, store_day, source, access_count, pinned, superseded_by, dead FROM memory_fact_meta`,
      )
      .all() as Array<{
      content_sha256: string;
      stored_at: string;
      store_day: string | null;
      source: string | null;
      access_count: number | null;
      pinned: number | null;
      superseded_by: string | null;
      dead: number | null;
    }>;
    for (const m of metaRows) {
      const parsed = Date.parse(m.stored_at);
      const storedAtMs = Number.isNaN(parsed) ? 0 : parsed;
      const storeDay =
        m.store_day && m.store_day.length === 10
          ? m.store_day
          : Number.isNaN(parsed)
            ? m.stored_at.slice(0, 10)
            : utcDayFromMs(parsed);
      metaByHash.set(m.content_sha256, {
        storedAt: m.stored_at,
        storedAtMs,
        storeDay,
        source: m.source ?? "user",
        accessCount: Number(m.access_count ?? 0),
        pinned: Number(m.pinned ?? 0) === 1,
        supersededBy: m.superseded_by ?? null,
        dead: Number(m.dead ?? 0) === 1,
      });
    }

    const ftsRows = db
      .query(`SELECT content FROM ${TABLE} WHERE bank=?`)
      .all(bank) as Array<{ content: string }>;
    const nodes = new Map<string, SupersessionNode & { bank: MemoryBankId }>();
    for (const r of ftsRows) {
      const content = r.content.trim();
      if (content === "") continue;
      const id = sha256Hex(content);
      const meta = metaByHash.get(id);
      nodes.set(id, {
        id,
        content,
        bank,
        supersededBy: meta?.supersededBy ?? null,
        dead: meta?.dead ?? false,
        storedAtMs: meta?.storedAtMs ?? 0,
      });
    }

    const allDays = (
      db.query(`SELECT day_utc FROM memory_store_days ORDER BY day_utc ASC`).all() as Array<{
        day_utc: string;
      }>
    ).map((r) => r.day_utc);

    const storeDaysAfter = (dayUtc: string): number => {
      let count = 0;
      for (const d of allDays) {
        if (d > dayUtc) count += 1;
      }
      return count;
    };

    return { metaByHash, nodes, storeDaysAfter };
  } finally {
    closeDb(db, dbPath);
  }
}

/**
 * Opt-in additive ranking (plan Task 24 + Track D): RRF-fuse per-bank BM25 lists,
 * apply active store-day decay + bounded usage boost, redirect superseded matches
 * to their terminal active successor (`matched_via`), drop dead memories, and apply
 * lexical supersession. `rank` absent/false delegates to `memorySearchHits` byte-identically.
 */
export function memorySearchRanked(
  workspace: string,
  query: string,
  opts: MemorySearchOptions & { nowMs?: number } = {},
  home?: string,
): MemoryHit[] {
  if (opts.rank !== true) return memorySearchHits(workspace, query, opts, home);
  const match = ftsQuery(query);
  if (match === undefined) return [];
  const limit = opts.limit ?? 8;
  const banks = opts.banks ?? [PROJECT_BANK];
  const perBank = Math.max(1, Math.ceil(limit / banks.length));

  const rankings: string[][] = [];
  const bankByContent = new Map<string, MemoryBankId>();
  const bankState = new Map<MemoryBankId, ReturnType<typeof loadBankMetaAndNodes>>();
  const allNodes = new Map<string, SupersessionNode & { bank: MemoryBankId }>();

  for (const bank of banks) {
    const rows = searchOneBankScored(workspace, bank, match, perBank, home);
    rankings.push(rows.map((r) => r.content));
    for (const row of rows) {
      if (!bankByContent.has(row.content)) bankByContent.set(row.content, bank);
    }
    const state = loadBankMetaAndNodes(workspace, bank, home);
    bankState.set(bank, state);
    for (const [id, node] of state.nodes) {
      if (!allNodes.has(id)) allNodes.set(id, node);
    }
  }

  const scored = reciprocalRankFusion(rankings)
    .map((fused) => {
      const content = fused.id;
      const factId = sha256Hex(content);
      const bank = bankByContent.get(content) ?? PROJECT_BANK;
      const state = bankState.get(bank);
      const meta = state?.metaByHash.get(factId);
      const overrideMs = opts.storedAt?.get(content);
      const storedAtMs = overrideMs ?? meta?.storedAtMs;
      const storeDay =
        overrideMs !== undefined
          ? utcDayFromMs(overrideMs)
          : meta?.storeDay;
      const activeDays =
        storeDay !== undefined && state !== undefined
          ? state.storeDaysAfter(storeDay)
          : 0;

      const decayed = activeStoreDayDecay(fused.score, activeDays);
      const pinned = meta?.pinned === true;
      const boosted = pinned
        ? PINNED_SCORE_CAP
        : applyUsageBoost(decayed, meta?.accessCount ?? 0, activeDays, { pinned: false });

      if (!allNodes.has(factId)) {
        allNodes.set(factId, {
          id: factId,
          content,
          bank,
          supersededBy: meta?.supersededBy ?? null,
          dead: meta?.dead ?? false,
          storedAtMs: storedAtMs ?? 0,
        });
      }

      return { id: factId, content, bank, score: boosted, storedAtMs: storedAtMs ?? 0, pinned };
    })
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.score - a.score || a.id.localeCompare(b.id));

  // Track D: redirect superseded matches to terminal active successor, drop dead/cycles, deduplicate.
  const redirected = redirectSupersededMatches(scored, allNodes);

  // Build lexical supersession input while retaining redirected terminal metadata.
  const metaByTerminalId = new Map<
    string,
    { bank: MemoryBankId; matched_via?: string; score: number }
  >();
  const factRows: MemoryFactRow[] = [];
  for (const item of redirected) {
    const termId = item.node.id;
    const termNode = allNodes.get(termId);
    const termBank = termNode?.bank ?? item.originalMatch.bank;
    const termStoredAtMs =
      opts.storedAt?.get(item.node.content) ??
      termNode?.storedAtMs ??
      item.originalMatch.storedAtMs;
    metaByTerminalId.set(termId, {
      bank: termBank,
      ...(item.matched_via !== undefined ? { matched_via: item.matched_via } : {}),
      score: item.score,
    });
    factRows.push({
      id: termId,
      content: item.node.content,
      storedAtMs: termStoredAtMs,
    });
  }

  const { active } = applySupersession(factRows);
  const top = active.slice(0, limit);

  // Best-effort access_count bump on recalled active facts.
  const hitsByBank = new Map<MemoryBankId, string[]>();
  const results: MemoryHit[] = top.map((fact) => {
    const info = metaByTerminalId.get(fact.id);
    const bank = info?.bank ?? PROJECT_BANK;
    const list = hitsByBank.get(bank);
    if (list) list.push(fact.id);
    else hitsByBank.set(bank, [fact.id]);
    return {
      bank,
      content: fact.content,
      ...(info?.matched_via !== undefined ? { matched_via: info.matched_via } : {}),
    };
  });

  for (const [bank, ids] of hitsByBank) {
    try {
      const dbPath = memoryDbPathForBank(workspace, bank, home);
      const db = dbForBank(workspace, bank, home);
      try {
        const bump = db.query(
          `UPDATE memory_fact_meta SET access_count = access_count + 1 WHERE content_sha256 = ?`,
        );
        db.transaction((hashes: string[]) => {
          for (const h of hashes) bump.run(h);
        })(ids);
      } finally {
        closeDb(db, dbPath);
      }
    } catch {
      /* best-effort access count update */
    }
  }

  return results;
}

/** Back-compat: content strings only (project bank). */
export function memorySearch(workspace: string, query: string, limit = 8): string[] {
  return memorySearchHits(workspace, query, { limit, banks: [PROJECT_BANK] }).map((h) => h.content);
}

/** mnemopi `shared_*` HorizonCode implementation: recall across project + user + shared with bank labels. */
export function sharedMemorySearch(
  workspace: string,
  query: string,
  limit = 8,
  home?: string,
): MemoryHit[] {
  return memorySearchHits(
    workspace,
    query,
    { limit, banks: SHARED_RECALL_BANKS, diversify: true },
    home,
  );
}

export interface RememberMemoryOptions {
  /** Origin of the memory (e.g. "user", "agent", "hook"). `"hook"` captures do NOT advance `memory_store_days`. */
  source?: string;
  /** Optional ISO-8601 timestamp to store in `memory_fact_meta` (defaults to now). */
  storedAt?: string;
  /** Whether the memory is pinned (capped at 1.0; never outranked by usage boost). */
  pinned?: boolean;
  /** Optional structured metadata (edges, tags, etc.) preserved in trash snapshots. */
  metadata?: Record<string, unknown>;
  /** Optional embedding blob preserved in trash snapshots. */
  embedding?: Uint8Array | null;
}

export type RememberMemoryResult =
  | { ok: true; bank: MemoryBankId; memoryIndex?: "appended" | "duplicate" | "skipped" }
  | { ok: false; reason: "empty" | "too_long" | "duplicate" };

/** Append one fact to a bank's FTS partition (does not edit MEMORY.md). */
export function rememberMemoryFact(
  workspace: string,
  content: string,
  bank: MemoryBankId = PROJECT_BANK,
  home?: string,
  opts?: RememberMemoryOptions,
): RememberMemoryResult {
  assertSqliteReconcileBarrierClear("memory.store.rememberMemoryFact");
  const text = maskSecrets(content.trim());
  if (text === "") return { ok: false, reason: "empty" };
  if ([...text].length > MEMORY_FACT_MAX_CHARS) return { ok: false, reason: "too_long" };
  const db = dbForBank(workspace, bank, home);
  try {
    const dupe = db
      .query(`SELECT 1 AS n FROM ${TABLE} WHERE bank=? AND content=? LIMIT 1`)
      .get(bank, text) as { n: number } | null;
    if (dupe !== null) return { ok: false, reason: "duplicate" };

    const storedAtIso = opts?.storedAt ?? new Date().toISOString();
    const source = opts?.source ?? "user";
    const pinned = opts?.pinned ? 1 : 0;
    const metadataJson = opts?.metadata !== undefined ? JSON.stringify(opts.metadata) : null;
    const embedding = opts?.embedding ?? null;

    db.transaction(() => {
      db.query(`INSERT INTO ${TABLE}(content, bank) VALUES (?, ?)`).run(text, bank);
      const storeDay = recordStoreDayInDb(db, storedAtIso, source);
      db.query(
        `INSERT INTO memory_fact_meta (
          content_sha256, stored_at, store_day, source, access_count,
          pinned, superseded_by, dead, metadata_json, embedding
        ) VALUES (?, ?, ?, ?, 0, ?, NULL, 0, ?, ?)
        ON CONFLICT(content_sha256) DO UPDATE SET
          stored_at = excluded.stored_at,
          store_day = excluded.store_day,
          source = excluded.source,
          pinned = excluded.pinned,
          metadata_json = excluded.metadata_json,
          embedding = excluded.embedding`,
      ).run(sha256Hex(text), storedAtIso, storeDay, source, pinned, metadataJson, embedding);
    })();
    refreshIndexWatermark(db, bank);
    // MEMORY.md sync is opt-in and must be Guard-admitted by the tool layer
    // (`memory_remember`) — never append from the store path.
    return { ok: true, bank, memoryIndex: "skipped" as const };
  } finally {
    closeDb(db, memoryDbPathForBank(workspace, bank, home));
  }
}

export type ForgetMemoryResult = { deleted: number; removed: string[]; trashIds?: string[] };

/** Remove facts by exact content and/or BM25 query (default limit 8 per call), snapshotting to `memory_trash`. */
export function forgetMemoryFacts(
  workspace: string,
  opts: { bank?: MemoryBankId; query?: string; content?: string; limit?: number; reason?: string; nowMs?: number },
  home?: string,
): ForgetMemoryResult {
  assertSqliteReconcileBarrierClear("memory.store.forgetMemoryFacts");
  const bank = opts.bank ?? PROJECT_BANK;
  const limit = opts.limit ?? 8;
  const exact = opts.content?.trim() ?? "";
  const q = opts.query?.trim() ?? "";
  if (exact === "" && q === "") return { deleted: 0, removed: [], trashIds: [] };

  const toDelete = new Set<string>();
  if (exact !== "") toDelete.add(exact);
  if (q !== "") {
    const match = ftsQuery(q);
    if (match !== undefined) {
      for (const row of searchOneBankScored(workspace, bank, match, limit, home)) {
        toDelete.add(row.content);
      }
    }
  }
  if (toDelete.size === 0) return { deleted: 0, removed: [], trashIds: [] };

  const nowMs = opts.nowMs ?? Date.now();
  const reason = opts.reason?.trim() || "delete";
  const db = dbForBank(workspace, bank, home);
  try {
    const existsStmt = db.query(`SELECT 1 AS n FROM ${TABLE} WHERE bank=? AND content=? LIMIT 1`);
    const del = db.query(`DELETE FROM ${TABLE} WHERE bank=? AND content=?`);
    const delMeta = db.query(`DELETE FROM memory_fact_meta WHERE content_sha256=?`);
    const removed: string[] = [];
    const trashIds: string[] = [];
    let deleted = 0;
    const tx = db.transaction((contents: string[]) => {
      for (const c of contents) {
        const exists = existsStmt.get(bank, c) as { n: number } | null;
        if (exists === null) continue;
        const tid = snapshotExistingFactToTrash(db, bank, c, reason, nowMs);
        const r = del.run(bank, c);
        if (r.changes > 0) {
          delMeta.run(sha256Hex(c));
          deleted += 1;
          removed.push(c);
          trashIds.push(tid);
        }
      }
    });
    tx([...toDelete]);
    if (deleted > 0) refreshIndexWatermark(db, bank);
    return { deleted, removed, trashIds };
  } finally {
    closeDb(db, memoryDbPathForBank(workspace, bank, home));
  }
}

/** Transactionally prune facts matching `predicate` from a bank, snapshotting each removed row to `memory_trash`. */
export function pruneMemoryFacts(
  workspace: string,
  predicate: (fact: StoredMemoryFact) => boolean,
  opts: { bank?: MemoryBankId; home?: string; reason?: string; nowMs?: number } = {},
): { pruned: number; removed: string[]; trashIds: string[] } {
  assertSqliteReconcileBarrierClear("memory.store.pruneMemoryFacts");
  const bank = opts.bank ?? PROJECT_BANK;
  const nowMs = opts.nowMs ?? Date.now();
  const reason = opts.reason?.trim() || "prune";
  const all = listMemoryFacts(workspace, bank, opts.home);
  const targets = all.filter(predicate).map((f) => f.content);
  if (targets.length === 0) return { pruned: 0, removed: [], trashIds: [] };

  const dbPath = memoryDbPathForBank(workspace, bank, opts.home);
  const db = dbForBank(workspace, bank, opts.home);
  try {
    const del = db.query(`DELETE FROM ${TABLE} WHERE bank=? AND content=?`);
    const delMeta = db.query(`DELETE FROM memory_fact_meta WHERE content_sha256=?`);
    const removed: string[] = [];
    const trashIds: string[] = [];
    let pruned = 0;
    const tx = db.transaction((contents: string[]) => {
      for (const c of contents) {
        const tid = snapshotExistingFactToTrash(db, bank, c, reason, nowMs);
        const r = del.run(bank, c);
        if (r.changes > 0) {
          delMeta.run(sha256Hex(c));
          pruned += 1;
          removed.push(c);
          trashIds.push(tid);
        }
      }
    });
    tx(targets);
    if (pruned > 0) refreshIndexWatermark(db, bank);
    return { pruned, removed, trashIds };
  } finally {
    closeDb(db, dbPath);
  }
}

/** Transactionally wipe all facts in a bank, snapshotting every row to `memory_trash`. */
export function wipeMemoryBank(
  workspace: string,
  opts: { bank?: MemoryBankId; home?: string; reason?: string; nowMs?: number } = {},
): { wiped: number; trashIds: string[] } {
  assertSqliteReconcileBarrierClear("memory.store.wipeMemoryBank");
  const bank = opts.bank ?? PROJECT_BANK;
  const nowMs = opts.nowMs ?? Date.now();
  const reason = opts.reason?.trim() || "wipe";
  const dbPath = memoryDbPathForBank(workspace, bank, opts.home);
  const db = dbForBank(workspace, bank, opts.home);
  try {
    const rows = db
      .query(`SELECT content FROM ${TABLE} WHERE bank=?`)
      .all(bank) as Array<{ content: string }>;
    if (rows.length === 0) return { wiped: 0, trashIds: [] };

    const del = db.query(`DELETE FROM ${TABLE} WHERE bank=?`);
    const delMeta = db.query(`DELETE FROM memory_fact_meta WHERE content_sha256=?`);
    const trashIds: string[] = [];
    const tx = db.transaction(() => {
      for (const r of rows) {
        const c = r.content.trim();
        if (c === "") continue;
        trashIds.push(snapshotExistingFactToTrash(db, bank, c, reason, nowMs));
        delMeta.run(sha256Hex(c));
      }
      del.run(bank);
    });
    tx();
    refreshIndexWatermark(db, bank);
    return { wiped: trashIds.length, trashIds };
  } finally {
    closeDb(db, dbPath);
  }
}

function resolveFactHash(db: Database, bank: MemoryBankId, contentOrId: string): string | null {
  const trimmed = contentOrId.trim();
  if (trimmed === "") return null;
  if (/^[0-9a-f]{64}$/i.test(trimmed)) return trimmed.toLowerCase();
  const exists = db
    .query(`SELECT 1 AS n FROM ${TABLE} WHERE bank=? AND content=? LIMIT 1`)
    .get(bank, trimmed) as { n: number } | null;
  if (exists !== null) return sha256Hex(trimmed);
  return sha256Hex(trimmed);
}

/** Mark an existing memory as superseded by another memory (explicit supersession edge). */
export function markMemorySuperseded(
  workspace: string,
  oldContentOrId: string,
  newContentOrId: string,
  opts: { bank?: MemoryBankId; home?: string } = {},
): boolean {
  assertSqliteReconcileBarrierClear("memory.store.markMemorySuperseded");
  const bank = opts.bank ?? PROJECT_BANK;
  const dbPath = memoryDbPathForBank(workspace, bank, opts.home);
  const db = dbForBank(workspace, bank, opts.home);
  try {
    const oldHash = resolveFactHash(db, bank, oldContentOrId);
    const newHash = resolveFactHash(db, bank, newContentOrId);
    if (!oldHash || !newHash) return false;
    const nowIso = new Date().toISOString();
    db.query(
      `INSERT INTO memory_fact_meta (content_sha256, stored_at, store_day, superseded_by)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(content_sha256) DO UPDATE SET superseded_by = excluded.superseded_by`,
    ).run(oldHash, nowIso, nowIso.slice(0, 10), newHash);
    return true;
  } finally {
    closeDb(db, dbPath);
  }
}

/** Mark an existing memory as dead (excluded from recall and drops chains terminating in it). */
export function markMemoryDead(
  workspace: string,
  contentOrId: string,
  opts: { bank?: MemoryBankId; home?: string } = {},
): boolean {
  assertSqliteReconcileBarrierClear("memory.store.markMemoryDead");
  const bank = opts.bank ?? PROJECT_BANK;
  const dbPath = memoryDbPathForBank(workspace, bank, opts.home);
  const db = dbForBank(workspace, bank, opts.home);
  try {
    const hash = resolveFactHash(db, bank, contentOrId);
    if (!hash) return false;
    const nowIso = new Date().toISOString();
    db.query(
      `INSERT INTO memory_fact_meta (content_sha256, stored_at, store_day, dead)
       VALUES (?, ?, ?, 1)
       ON CONFLICT(content_sha256) DO UPDATE SET dead = 1`,
    ).run(hash, nowIso, nowIso.slice(0, 10));
    return true;
  } finally {
    closeDb(db, dbPath);
  }
}

/** Count distinct non-hook active store-days recorded for a bank. */
export function countStoreDays(
  workspace: string,
  bank: MemoryBankId = PROJECT_BANK,
  home?: string,
): number {
  const dbPath = memoryDbPathForBank(workspace, bank, home);
  if (!existsSync(dbPath)) return 0;
  const db = dbForBank(workspace, bank, home);
  try {
    const row = db
      .query(`SELECT COUNT(*) AS n FROM memory_store_days`)
      .get() as { n: number } | null;
    return row ? Number(row.n) : 0;
  } finally {
    closeDb(db, dbPath);
  }
}

/** Count distinct active store-days strictly after a given UTC day (`YYYY-MM-DD`). */
export function activeStoreDaysElapsed(
  workspace: string,
  storeDayUtc: string,
  bank: MemoryBankId = PROJECT_BANK,
  home?: string,
): number {
  const dbPath = memoryDbPathForBank(workspace, bank, home);
  if (!existsSync(dbPath)) return 0;
  const db = dbForBank(workspace, bank, home);
  try {
    return countActiveStoreDaysAfter(db, storeDayUtc);
  } finally {
    closeDb(db, dbPath);
  }
}

/** Paths that must be readable for a given search scope (guard helper). */
export function memorySearchReadTargets(
  workspace: string,
  banks: readonly MemoryBankId[],
): string[] {
  const targets = new Set<string>();
  for (const bank of banks) {
    if (bankStorageKind(bank) === "workspace") {
      targets.add(memoryDbPath(workspace));
      targets.add(path.join(stateRoot(workspace), "MEMORY.md"));
    } else {
      targets.add(userMemoryDbPath());
    }
  }
  return [...targets];
}

export type MemoryBankFactCount =
  | { bank: MemoryBankId; status: "missing" }
  | { bank: MemoryBankId; status: "unreadable" }
  | { bank: MemoryBankId; status: "ok"; facts: number };

/** Shared inspect for doctor human + H-7 publication. */
export function inspectMemoryBanks(workspace: string, home?: string): MemoryBankFactCount[] {
  const out: MemoryBankFactCount[] = [];
  for (const bank of MEMORY_BANKS) {
    const dbPath =
      bankStorageKind(bank) === "workspace"
        ? workspaceStateFile(workspace, "memory.db")
        : userMemoryDbPath(home);
    if (!existsSync(dbPath)) {
      out.push({ bank, status: "missing" });
      continue;
    }
    let db: Database | undefined;
    try {
      db = dbForBank(workspace, bank, home);
      const row = db.query(`SELECT count(*) as n FROM ${TABLE} WHERE bank=?`).get(bank) as { n: number };
      out.push({ bank, status: "ok", facts: row.n });
    } catch {
      out.push({ bank, status: "unreadable" });
    } finally {
      if (db) closeDb(db, dbPath);
    }
  }
  return out;
}

/** Doctor / status: per-bank FTS row counts (mnemopi partitions). */
export function summarizeMemoryBanks(workspace: string, home?: string): string {
  return inspectMemoryBanks(workspace, home)
    .map((row) => {
      if (row.status === "missing") return `${row.bank}: (no db)`;
      if (row.status === "unreadable") return `${row.bank}: unreadable`;
      return `${row.bank}: ${row.facts} facts`;
    })
    .join("; ");
}

/**
 * H-7 parallel surface for memory bank fact counts (ruling 546).
 * Human `summarizeMemoryBanks` stays byte-identical.
 */
export function memoryBanksPublication(workspace: string, home?: string): string[] {
  const rows = inspectMemoryBanks(workspace, home);
  const anchor = "none — first memory-banks inspect (no prior report of this workspace to compare against)";
  const population = `memory FTS banks for workspace ${workspace}`;
  const excludes = "missing/unreadable banks report status rather than a fact count; nothing discarded from the bank list";
  const blocks: string[] = [
    metricContract({
      metric: "memory banks inspected",
      anchor,
      population,
      excludes,
      value: rows.length,
    }),
  ];
  for (const row of rows) {
    if (row.status === "ok") {
      blocks.push(
        metricContract({
          metric: `memory bank ${row.bank} facts`,
          anchor,
          population,
          excludes,
          value: row.facts,
        }),
      );
    } else {
      blocks.push(
        metricContract({
          metric: `memory bank ${row.bank} status`,
          anchor,
          population,
          excludes,
          value: row.status,
        }),
      );
    }
  }
  return blocks;
}

export interface StoredMemoryFact {
  /** Stable SHA-256 content identifier. */
  id: string;
  bank: MemoryBankId;
  content: string;
  storedAt?: string;
  storedAtMs: number;
}

/** Read all indexed facts (with optional store-day timestamps) for a bank. */
export function listMemoryFacts(
  workspace: string,
  bank: MemoryBankId = PROJECT_BANK,
  home?: string,
): StoredMemoryFact[] {
  const dbPath = memoryDbPathForBank(workspace, bank, home);
  if (!existsSync(dbPath)) return [];
  const db = dbForBank(workspace, bank, home);
  try {
    const rows = db
      .query(`SELECT content FROM ${TABLE} WHERE bank=?`)
      .all(bank) as Array<{ content: string }>;
    const metaRows = db
      .query(`SELECT content_sha256, stored_at FROM memory_fact_meta`)
      .all() as Array<{ content_sha256: string; stored_at: string }>;
    const metaByHash = new Map<string, string>();
    for (const m of metaRows) metaByHash.set(m.content_sha256, m.stored_at);
    return rows
      .map((r) => r.content.trim())
      .filter((c) => c.length > 0)
      .map((content) => {
        const id = sha256Hex(content);
        const storedAt = metaByHash.get(id);
        const parsed = storedAt !== undefined ? Date.parse(storedAt) : Number.NaN;
        return {
          id,
          bank,
          content,
          ...(storedAt !== undefined ? { storedAt } : {}),
          storedAtMs: Number.isNaN(parsed) ? 0 : parsed,
        };
      });
  } finally {
    closeDb(db, dbPath);
  }
}

export type MemoryDeltaOp = "UPSERT" | "SUPERSEDE" | "DELETE";

export interface MemoryDelta {
  op: MemoryDeltaOp;
  /** Optional content SHA-256 id (or exact content) of the target fact. */
  id?: string;
  /** Normalized lexical key (from `factKey`). */
  key: string;
  /** Fact content (new text for UPSERT/SUPERSEDE, target text for DELETE). */
  text: string;
  /** Human-readable reason for emitting this delta. */
  reason: string;
  /** Optional previous content being replaced by SUPERSEDE. */
  replaces?: string;
  /** Optional ISO-8601 timestamp to store in `memory_fact_meta`. */
  storedAt?: string;
  /** Optional source tag; `"hook"` does not advance `memory_store_days`. */
  source?: string;
}

export interface ApplyMemoryDeltasResult {
  applied: number;
  upserted: number;
  superseded: number;
  deleted: number;
  skipped: number;
  trashIds?: string[];
}

/**
 * Apply itemized SQLite memory deltas (`UPSERT` | `SUPERSEDE` | `DELETE`)
 * atomically in a single transaction, respecting `HZ_R170_SQLITE_BARRIER=1`.
 * Snapshots replaced/deleted rows into `memory_trash`. Never rewrites monolithic Markdown files.
 */
export function applyMemoryDeltas(
  workspace: string,
  deltas: readonly MemoryDelta[],
  opts: { bank?: MemoryBankId; home?: string; nowIso?: string; nowMs?: number } = {},
): ApplyMemoryDeltasResult {
  assertSqliteReconcileBarrierClear("memory.store.applyMemoryDeltas");
  if (deltas.length === 0) {
    return { applied: 0, upserted: 0, superseded: 0, deleted: 0, skipped: 0, trashIds: [] };
  }
  const bank = opts.bank ?? PROJECT_BANK;
  const nowIso = opts.nowIso ?? new Date().toISOString();
  const nowMs = opts.nowMs ?? (Number.isNaN(Date.parse(nowIso)) ? Date.now() : Date.parse(nowIso));
  const dbPath = memoryDbPathForBank(workspace, bank, opts.home);
  const db = dbForBank(workspace, bank, opts.home);

  try {
    const selectAll = db.query(`SELECT content FROM ${TABLE} WHERE bank=?`);
    const existsStmt = db.query(`SELECT 1 AS n FROM ${TABLE} WHERE bank=? AND content=? LIMIT 1`);
    const insertFts = db.query(`INSERT INTO ${TABLE}(content, bank) VALUES (?, ?)`);
    const deleteFts = db.query(`DELETE FROM ${TABLE} WHERE bank=? AND content=?`);
    const upsertMeta = db.query(
      `INSERT INTO memory_fact_meta (content_sha256, stored_at, store_day, source) VALUES (?, ?, ?, ?)
       ON CONFLICT(content_sha256) DO UPDATE SET stored_at=excluded.stored_at, store_day=excluded.store_day, source=excluded.source`,
    );
    const deleteMeta = db.query(`DELETE FROM memory_fact_meta WHERE content_sha256=?`);

    let applied = 0;
    let upserted = 0;
    let superseded = 0;
    let deleted = 0;
    let skipped = 0;
    const trashIds: string[] = [];

    const findById = (id: string): string[] => {
      const rows = selectAll.all(bank) as Array<{ content: string }>;
      return rows
        .map((r) => r.content)
        .filter((c) => c === id || sha256Hex(c) === id);
    };

    const findByKey = (key: string): string[] => {
      if (key === "") return [];
      const rows = selectAll.all(bank) as Array<{ content: string }>;
      return rows.map((r) => r.content).filter((c) => factKey(c) === key);
    };

    const tx = db.transaction((items: readonly MemoryDelta[]) => {
      for (const delta of items) {
        const text = delta.op === "DELETE" ? delta.text.trim() : maskSecrets(delta.text.trim());
        const ts = delta.storedAt ?? nowIso;
        const source = delta.source ?? "user";

        if (delta.op === "UPSERT") {
          if (text === "" || [...text].length > MEMORY_FACT_MAX_CHARS) {
            skipped += 1;
            continue;
          }
          const dupe = existsStmt.get(bank, text) as { n: number } | null;
          if (dupe !== null) {
            skipped += 1;
            continue;
          }
          insertFts.run(text, bank);
          const storeDay = recordStoreDayInDb(db, ts, source);
          upsertMeta.run(sha256Hex(text), ts, storeDay, source);
          upserted += 1;
          applied += 1;
          continue;
        }

        if (delta.op === "SUPERSEDE") {
          if (text === "" || [...text].length > MEMORY_FACT_MAX_CHARS) {
            skipped += 1;
            continue;
          }
          const targets = new Set<string>();
          if (delta.replaces && delta.replaces.trim() !== "") {
            targets.add(delta.replaces.trim());
          } else if (delta.id && delta.id.trim() !== "") {
            for (const c of findById(delta.id.trim())) targets.add(c);
          } else if (delta.key.trim() !== "") {
            for (const c of findByKey(delta.key.trim())) targets.add(c);
          }
          for (const oldContent of targets) {
            if (oldContent === text) continue;
            const existsOld = existsStmt.get(bank, oldContent) as { n: number } | null;
            if (existsOld !== null) {
              trashIds.push(
                snapshotExistingFactToTrash(db, bank, oldContent, delta.reason || "merge", nowMs),
              );
            }
            deleteFts.run(bank, oldContent);
            deleteMeta.run(sha256Hex(oldContent));
          }
          const dupe = existsStmt.get(bank, text) as { n: number } | null;
          if (dupe === null) {
            insertFts.run(text, bank);
          }
          const storeDay = recordStoreDayInDb(db, ts, source);
          upsertMeta.run(sha256Hex(text), ts, storeDay, source);
          superseded += 1;
          applied += 1;
          continue;
        }

        if (delta.op === "DELETE") {
          const targets = new Set<string>();
          if (text !== "") targets.add(text);
          if (delta.id && delta.id.trim() !== "") {
            for (const c of findById(delta.id.trim())) targets.add(c);
          }
          let removedHere = 0;
          for (const target of targets) {
            const existsTarget = existsStmt.get(bank, target) as { n: number } | null;
            if (existsTarget === null) continue;
            const tid = snapshotExistingFactToTrash(db, bank, target, delta.reason || "delete", nowMs);
            const res = deleteFts.run(bank, target);
            if (res.changes > 0) {
              removedHere += 1;
              trashIds.push(tid);
              deleteMeta.run(sha256Hex(target));
            }
          }
          if (removedHere > 0) {
            deleted += removedHere;
            applied += 1;
          } else {
            skipped += 1;
          }
        }
      }
    });

    tx(deltas);
    if (applied > 0) refreshIndexWatermark(db, bank);
    return { applied, upserted, superseded, deleted, skipped, trashIds };
  } finally {
    closeDb(db, dbPath);
  }
}

export {
  listTrash,
  restoreFromTrash,
  sweepExpiredTrash,
  TRASH_RETENTION_DAYS,
  TRASH_RETENTION_MS,
  type MemoryTrashRow,
  type RestoreFromTrashResult,
  type SweepTrashResult,
} from "./trash";

export {
  buildStartupMemoryMap,
  maybeScheduleAutoDream,
  runAutoDream,
  shouldRunAutoDream,
  type AutoDreamGateDecision,
  type AutoDreamHandle,
  type AutoDreamRunOptions,
  type AutoDreamRunResult,
  type AutoDreamScheduleOptions,
  type StartupMemoryMapOptions,
  type StartupMemoryMapResult,
} from "./auto-dream";
