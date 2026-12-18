/**
 * trash.ts -- transactional trash snapshots, restore, and 30-day retention sweep (Track D).
 *
 * Every destructive memory operation (`delete`, `prune`, `wipe`, `merge`/replace)
 * snapshots the full row (content, metadata, edges/tags, embedding blob if present,
 * reason, deleted_at_ms, expires_at_ms = +30d) inside the same SQLite transaction.
 */

import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { sha256Hex } from "../canon";
import {
  chmodSqliteFiles,
  ensurePrivateDir,
  ensureWorkspaceStateDir,
  workspaceStateFile,
} from "../paths";
import { assertSqliteReconcileBarrierClear } from "../session";
import {
  PROJECT_BANK,
  bankStorageKind,
  type MemoryBankId,
  userMemoryDbPath,
} from "./banks";

export const TRASH_TABLE = "memory_trash";
export const TRASH_RETENTION_DAYS = 30;
export const TRASH_RETENTION_MS = TRASH_RETENTION_DAYS * 86_400_000;

export interface MemoryTrashRow {
  trash_id: string;
  bank: MemoryBankId;
  content_sha256: string;
  content: string;
  stored_at: string | null;
  store_day: string | null;
  source: string | null;
  access_count: number;
  pinned: boolean;
  superseded_by: string | null;
  dead: boolean;
  metadata_json: string | null;
  embedding: Uint8Array | null;
  reason: string;
  deleted_at_ms: number;
  expires_at_ms: number;
}

export interface TrashSnapshotInput {
  bank: MemoryBankId;
  content: string;
  contentSha256?: string;
  storedAt?: string | null;
  storeDay?: string | null;
  source?: string | null;
  accessCount?: number;
  pinned?: boolean;
  supersededBy?: string | null;
  dead?: boolean;
  metadataJson?: string | null;
  embedding?: Uint8Array | null;
  reason: string;
  deletedAtMs?: number;
  expiresAtMs?: number;
}

export type RestoreFromTrashResult =
  | {
      restored: true;
      trashId: string;
      bank: MemoryBankId;
      content: string;
      contentSha256: string;
    }
  | { restored: false; reason: "not_found" };

export interface SweepTrashResult {
  swept: number;
  trashIds: string[];
}

export function ensureTrashTable(db: Database): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS ${TRASH_TABLE} (
  trash_id TEXT PRIMARY KEY,
  bank TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  content TEXT NOT NULL,
  stored_at TEXT,
  store_day TEXT,
  source TEXT,
  access_count INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  superseded_by TEXT,
  dead INTEGER NOT NULL DEFAULT 0,
  metadata_json TEXT,
  embedding BLOB,
  reason TEXT NOT NULL,
  deleted_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_trash_expires ON ${TRASH_TABLE}(expires_at_ms);
`);
}

/** Insert a trash snapshot row into `memory_trash` (caller owns the transaction). */
export function snapshotToTrash(
  db: Database,
  input: TrashSnapshotInput,
  nowMs = Date.now(),
): string {
  ensureTrashTable(db);
  const trashId = `tr_${randomUUID().replace(/-/g, "")}`;
  const deletedAtMs = input.deletedAtMs ?? nowMs;
  const expiresAtMs = input.expiresAtMs ?? deletedAtMs + TRASH_RETENTION_MS;
  const contentSha256 = input.contentSha256 ?? sha256Hex(input.content);
  db.query(
    `INSERT INTO ${TRASH_TABLE} (
      trash_id, bank, content_sha256, content, stored_at, store_day, source,
      access_count, pinned, superseded_by, dead, metadata_json, embedding,
      reason, deleted_at_ms, expires_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    trashId,
    input.bank,
    contentSha256,
    input.content,
    input.storedAt ?? null,
    input.storeDay ?? null,
    input.source ?? null,
    input.accessCount ?? 0,
    input.pinned ? 1 : 0,
    input.supersededBy ?? null,
    input.dead ? 1 : 0,
    input.metadataJson ?? null,
    input.embedding ?? null,
    input.reason,
    deletedAtMs,
    expiresAtMs,
  );
  return trashId;
}

/**
 * Snapshot a row currently stored in `memory_fts` + `memory_fact_meta` into
 * `memory_trash` inside the caller's active SQLite transaction.
 */
export function snapshotExistingFactToTrash(
  db: Database,
  bank: MemoryBankId,
  content: string,
  reason: string,
  nowMs = Date.now(),
): string {
  const hash = sha256Hex(content);
  let meta: Record<string, unknown> | null = null;
  try {
    meta = db
      .query(`SELECT * FROM memory_fact_meta WHERE content_sha256 = ?`)
      .get(hash) as Record<string, unknown> | null;
  } catch {
    meta = null;
  }
  const embeddingRaw = meta?.embedding;
  const embedding =
    embeddingRaw instanceof Uint8Array
      ? embeddingRaw
      : embeddingRaw instanceof ArrayBuffer
        ? new Uint8Array(embeddingRaw)
        : null;

  return snapshotToTrash(
    db,
    {
      bank,
      content,
      contentSha256: hash,
      storedAt: typeof meta?.stored_at === "string" ? meta.stored_at : null,
      storeDay: typeof meta?.store_day === "string" ? meta.store_day : null,
      source: typeof meta?.source === "string" ? meta.source : null,
      accessCount: typeof meta?.access_count === "number" ? meta.access_count : 0,
      pinned: Number(meta?.pinned ?? 0) === 1,
      supersededBy: typeof meta?.superseded_by === "string" ? meta.superseded_by : null,
      dead: Number(meta?.dead ?? 0) === 1,
      metadataJson: typeof meta?.metadata_json === "string" ? meta.metadata_json : null,
      embedding,
      reason,
    },
    nowMs,
  );
}

function dbPathForBank(workspace: string, bank: MemoryBankId, home?: string): string {
  return bankStorageKind(bank) === "workspace"
    ? workspaceStateFile(workspace, "memory.db")
    : userMemoryDbPath(home);
}

function openTrashDb(workspace: string, bank: MemoryBankId, home?: string): { db: Database; dbPath: string } {
  if (bankStorageKind(bank) === "workspace") ensureWorkspaceStateDir(workspace);
  const dbPath = dbPathForBank(workspace, bank, home);
  ensurePrivateDir(path.dirname(dbPath));
  const db = new Database(dbPath, { create: true });
  chmodSqliteFiles(dbPath);
  ensureTrashTable(db);
  return { db, dbPath };
}

function mapTrashRow(row: Record<string, unknown>): MemoryTrashRow {
  const emb = row.embedding;
  const embedding =
    emb instanceof Uint8Array
      ? emb
      : emb instanceof ArrayBuffer
        ? new Uint8Array(emb)
        : null;
  return {
    trash_id: String(row.trash_id),
    bank: String(row.bank) as MemoryBankId,
    content_sha256: String(row.content_sha256),
    content: String(row.content),
    stored_at: typeof row.stored_at === "string" ? row.stored_at : null,
    store_day: typeof row.store_day === "string" ? row.store_day : null,
    source: typeof row.source === "string" ? row.source : null,
    access_count: Number(row.access_count ?? 0),
    pinned: Number(row.pinned ?? 0) === 1,
    superseded_by: typeof row.superseded_by === "string" ? row.superseded_by : null,
    dead: Number(row.dead ?? 0) === 1,
    metadata_json: typeof row.metadata_json === "string" ? row.metadata_json : null,
    embedding,
    reason: String(row.reason),
    deleted_at_ms: Number(row.deleted_at_ms),
    expires_at_ms: Number(row.expires_at_ms),
  };
}

/** Restore a trashed memory row into `memory_fts` and `memory_fact_meta` atomically. */
export function restoreFromTrashInDb(db: Database, trashId: string): RestoreFromTrashResult {
  ensureTrashTable(db);
  const raw = db
    .query(`SELECT * FROM ${TRASH_TABLE} WHERE trash_id = ?`)
    .get(trashId) as Record<string, unknown> | null;
  if (raw === null) return { restored: false, reason: "not_found" };

  const row = mapTrashRow(raw);
  const tx = db.transaction(() => {
    const exists = db
      .query(`SELECT 1 AS n FROM memory_fts WHERE bank = ? AND content = ? LIMIT 1`)
      .get(row.bank, row.content) as { n: number } | null;
    if (exists === null) {
      db.query(`INSERT INTO memory_fts(content, bank) VALUES (?, ?)`).run(row.content, row.bank);
    }
    const storedAt = row.stored_at ?? new Date(row.deleted_at_ms).toISOString();
    const storeDay = row.store_day ?? storedAt.slice(0, 10);
    db.query(
      `INSERT INTO memory_fact_meta (
        content_sha256, stored_at, store_day, source, access_count,
        pinned, superseded_by, dead, metadata_json, embedding
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(content_sha256) DO UPDATE SET
        stored_at = excluded.stored_at,
        store_day = excluded.store_day,
        source = excluded.source,
        access_count = excluded.access_count,
        pinned = excluded.pinned,
        superseded_by = excluded.superseded_by,
        dead = excluded.dead,
        metadata_json = excluded.metadata_json,
        embedding = excluded.embedding`,
    ).run(
      row.content_sha256,
      storedAt,
      storeDay,
      row.source ?? "user",
      row.access_count,
      row.pinned ? 1 : 0,
      row.superseded_by,
      row.dead ? 1 : 0,
      row.metadata_json,
      row.embedding,
    );
    db.query(`DELETE FROM ${TRASH_TABLE} WHERE trash_id = ?`).run(trashId);
  });
  tx();

  return {
    restored: true,
    trashId: row.trash_id,
    bank: row.bank,
    content: row.content,
    contentSha256: row.content_sha256,
  };
}

/** Restore a trashed memory by `trashId` into the searchable store. */
export function restoreFromTrash(
  workspace: string,
  trashId: string,
  opts: { bank?: MemoryBankId; home?: string } = {},
): RestoreFromTrashResult {
  assertSqliteReconcileBarrierClear("memory.trash.restoreFromTrash");
  const bank = opts.bank ?? PROJECT_BANK;
  const dbPath = dbPathForBank(workspace, bank, opts.home);
  if (!existsSync(dbPath)) return { restored: false, reason: "not_found" };
  const { db } = openTrashDb(workspace, bank, opts.home);
  try {
    return restoreFromTrashInDb(db, trashId);
  } finally {
    try {
      chmodSqliteFiles(dbPath);
    } finally {
      db.close();
    }
  }
}

/** Delete expired trash entries (`expires_at_ms <= nowMs`) in a transaction. */
export function sweepExpiredTrashInDb(db: Database, nowMs = Date.now()): SweepTrashResult {
  ensureTrashTable(db);
  const rows = db
    .query(`SELECT trash_id FROM ${TRASH_TABLE} WHERE expires_at_ms <= ?`)
    .all(nowMs) as Array<{ trash_id: string }>;
  if (rows.length === 0) return { swept: 0, trashIds: [] };

  const trashIds = rows.map((r) => r.trash_id);
  const tx = db.transaction(() => {
    db.query(`DELETE FROM ${TRASH_TABLE} WHERE expires_at_ms <= ?`).run(nowMs);
  });
  tx();
  return { swept: trashIds.length, trashIds };
}

/** Permanently sweep trash entries past their 30-day retention window. */
export function sweepExpiredTrash(
  workspace: string,
  nowMs = Date.now(),
  opts: { bank?: MemoryBankId; home?: string } = {},
): SweepTrashResult {
  assertSqliteReconcileBarrierClear("memory.trash.sweepExpiredTrash");
  const bank = opts.bank ?? PROJECT_BANK;
  const dbPath = dbPathForBank(workspace, bank, opts.home);
  if (!existsSync(dbPath)) return { swept: 0, trashIds: [] };
  const { db } = openTrashDb(workspace, bank, opts.home);
  try {
    return sweepExpiredTrashInDb(db, nowMs);
  } finally {
    try {
      chmodSqliteFiles(dbPath);
    } finally {
      db.close();
    }
  }
}

/** List current trash snapshots (newest first). */
export function listTrash(
  workspace: string,
  opts: { bank?: MemoryBankId; home?: string } = {},
): MemoryTrashRow[] {
  const bank = opts.bank ?? PROJECT_BANK;
  const dbPath = dbPathForBank(workspace, bank, opts.home);
  if (!existsSync(dbPath)) return [];
  const { db } = openTrashDb(workspace, bank, opts.home);
  try {
    const rows = db
      .query(`SELECT * FROM ${TRASH_TABLE} ORDER BY deleted_at_ms DESC, trash_id DESC`)
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapTrashRow);
  } finally {
    try {
      chmodSqliteFiles(dbPath);
    } finally {
      db.close();
    }
  }
}
