/**
 * credential-db.ts — SQLite credential store (per HorizonCode credential/sql.ts).
 *
 * OAuth tokens live in the user config dir; the db file is mode 0600.
 */

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { canonicalJson } from "../canon";
import { withEffectR170BunMutationFenceSync } from "../effect-r170-bun-mutation-fence";
import { effectHostKernelMode } from "../effect-kernel-mutation-route";
import { withFileLockSync, acquireLockSync } from "../file-lock";
import { tryKernelHomeWriteRouteBytes, type HomeWriteRouteOpts } from "../home-write-route";
import type { KernelClient } from "../kernel-client";
import { userConfigDir } from "../paths";
import {
  deleteOAuthSecretFromKeyring,
  KEYRING_SENTINEL,
  readOAuthSecretFromKeyring,
  writeOAuthSecretToKeyring,
} from "./os-keyring";
export interface StoredOAuthToken {
  provider: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
  obtainedAt: string;
  /** V-19: stable provider/account identity when the IdP supplies one. */
  accountId?: string;
  /** Stable opaque identity derived from provider + accountId, not bearer tokens. */
  credentialPinHash?: string;
}

const SCHEMA_VERSION = 1;

export function oauthCredentialPinHash(provider: string, accountId: string): string | undefined {
  const normalizedProvider = provider.trim();
  const normalizedAccountId = accountId.trim();
  if (!normalizedProvider || !normalizedAccountId) return undefined;
  return createHash("sha256").update(JSON.stringify([normalizedProvider, normalizedAccountId]), "utf8").digest("hex");
}

export function oauthCredentialsDbPath(home: string = homedir()): string {
  return path.join(userConfigDir(home), "credentials.db");
}

export function oauthCredentialsLockPath(home: string = homedir()): string {
  return path.join(userConfigDir(home), "credentials.db.lock");
}

function ensureDbMode0600(dbPath: string): void {
  try {
    chmodSync(dbPath, 0o600);
  } catch {
    /* best effort */
  }
}

function ensureSchema(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  const row = db.query(`SELECT value FROM meta WHERE key='schema_version'`).get() as { value: string } | null;
  if (row === null) {
    db.prepare(`INSERT INTO meta(key, value) VALUES ('schema_version', ?)`).run(String(SCHEMA_VERSION));
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS oauth_token (
      provider TEXT PRIMARY KEY NOT NULL,
      access_token TEXT NOT NULL,
      refresh_token TEXT,
      expires_at TEXT,
      obtained_at TEXT NOT NULL,
      payload TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}

function openCredentialsDb(home: string): Database {
  const dbPath = oauthCredentialsDbPath(home);
  const dir = path.dirname(dbPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!existsSync(dbPath)) {
    // Pre-create with 0600 before SQLite opens it to avoid a Unix umask window.
    const fd = openSync(dbPath, "a", 0o600);
    closeSync(fd);
  }
  const db = new Database(dbPath, { create: true });
  ensureSchema(db);
  ensureDbMode0600(dbPath);
  return db;
}

function rowToToken(row: {
  provider: string;
  access_token: string;
  refresh_token: string | null;
  expires_at: string | null;
  obtained_at: string;
  payload?: string | null;
}): StoredOAuthToken {
  const tok: StoredOAuthToken = {
    provider: row.provider,
    accessToken: row.access_token,
    obtainedAt: row.obtained_at,
  };
  if (row.refresh_token) tok.refreshToken = row.refresh_token;
  if (row.expires_at) tok.expiresAt = row.expires_at;
  // V-19: account identity rides the existing canonical payload — no schema
  // migration for a field the IdPs may not supply.
  if (typeof row.payload === "string" && row.payload !== "") {
    try {
      const payload = JSON.parse(row.payload) as { accountId?: unknown };
      if (typeof payload.accountId === "string" && payload.accountId !== "") {
        tok.accountId = payload.accountId;
        tok.credentialPinHash = oauthCredentialPinHash(row.provider, payload.accountId);
      }
    } catch {
      /* legacy payload — no account identity */
    }
  }
  return tok;
}

function legacyOauthDir(home: string): string {
  return path.join(userConfigDir(home), "oauth");
}

/** Import flat `oauth/<provider>.json` files when the row is absent. */
export function migrateLegacyOAuthJsonFiles(home: string): number {
  // Ruling 1180: under EffectHost-on skip ambient Bun home-path credential migrate.
  if (effectHostKernelMode(process.env) !== "off") return 0;
  const dir = legacyOauthDir(home);
  if (!existsSync(dir)) return 0;
  let imported = 0;
  const resolvedHome = path.resolve(home);
  // P0-3/1048: Bun R170 fence keyed on home around OAuth credential SQLite migrate (EffectHost off only).
  withEffectR170BunMutationFenceSync(resolvedHome, () => {
    withFileLockSync(oauthCredentialsLockPath(resolvedHome), () => {
      const db = openCredentialsDb(resolvedHome);
      try {
        const insert = db.prepare(`
          INSERT OR IGNORE INTO oauth_token(
            provider, access_token, refresh_token, expires_at, obtained_at, payload, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `);
        for (const name of readdirSync(dir)) {
          if (!name.endsWith(".json") || name.endsWith(".tmp")) continue;
          const provider = name.slice(0, -".json".length);
          if (provider === "") continue;
          const exists = db.query(`SELECT 1 FROM oauth_token WHERE provider=?`).get(provider);
          if (exists) continue;
          try {
            const raw = readFileSync(path.join(dir, name), "utf8");
            const parsed = JSON.parse(raw) as StoredOAuthToken;
            if (typeof parsed.accessToken !== "string" || parsed.accessToken === "") continue;
            const now = new Date().toISOString();
            const payload = canonicalJson({
              provider: parsed.provider || provider,
              accessToken: parsed.accessToken,
              refreshToken: parsed.refreshToken,
              expiresAt: parsed.expiresAt,
              obtainedAt: parsed.obtainedAt || now,
              accountId: parsed.accountId,
              credentialPinHash: parsed.accountId ? oauthCredentialPinHash(parsed.provider || provider, parsed.accountId) : undefined,
            });
            insert.run(
              parsed.provider || provider,
              parsed.accessToken,
              parsed.refreshToken ?? null,
              parsed.expiresAt ?? null,
              parsed.obtainedAt || now,
              payload,
              now,
            );
            imported += 1;
          } catch {
            /* corrupt legacy file — skip */
          }
        }
      } finally {
        db.close();
        ensureDbMode0600(oauthCredentialsDbPath(resolvedHome));
      }
    });
  });
  return imported;
}

export function readOAuthTokenDb(provider: string, home: string): StoredOAuthToken | undefined {
  migrateLegacyOAuthJsonFiles(home);
  return withFileLockSync(oauthCredentialsLockPath(home), () => {
    const db = openCredentialsDb(home);
    try {
      const row = db
        .query(
          `SELECT provider, access_token, refresh_token, expires_at, obtained_at, payload
           FROM oauth_token WHERE provider=?`,
        )
        .get(provider) as
        | {
            provider: string;
            access_token: string;
            refresh_token: string | null;
            expires_at: string | null;
            obtained_at: string;
            payload: string | null;
          }
        | null;
      if (row === null) return undefined;
      if (row.access_token === KEYRING_SENTINEL) {
        const secret = readOAuthSecretFromKeyring(provider, home);
        if (!secret) return undefined;
        return rowToToken({
          ...row,
          access_token: secret.accessToken,
          refresh_token: secret.refreshToken ?? null,
        });
      }
      return rowToToken(row);
    } finally {
      db.close();
    }
  });
}

export function writeOAuthTokenDb(token: StoredOAuthToken, home: string): void {
  // Ruling 1180: under EffectHost-on refuse ambient Bun home-path credential write (OwnerLog home route OPEN).
  if (effectHostKernelMode(process.env) !== "off") {
    throw new Error(
      "[effect-host-kernel] writeOAuthTokenDb refused: ambient Bun write blocked under EffectHost",
    );
  }
  const resolvedHome = path.resolve(home);
  // P0-3/1048: Bun R170 fence keyed on home around OAuth credential SQLite write (EffectHost off only).
  withEffectR170BunMutationFenceSync(resolvedHome, () => {
    withFileLockSync(oauthCredentialsLockPath(resolvedHome), () => {
      const db = openCredentialsDb(resolvedHome);
      try {
        const now = new Date().toISOString();
        const storedInKeyring = writeOAuthSecretToKeyring(
          token.provider,
          {
            accessToken: token.accessToken,
            ...(token.refreshToken ? { refreshToken: token.refreshToken } : {}),
          },
          resolvedHome,
        );
        const payload = canonicalJson({
          provider: token.provider,
          accessToken: storedInKeyring ? KEYRING_SENTINEL : token.accessToken,
          refreshToken: storedInKeyring ? undefined : token.refreshToken,
          expiresAt: token.expiresAt,
          obtainedAt: token.obtainedAt,
          accountId: token.accountId,
          credentialPinHash: token.accountId ? oauthCredentialPinHash(token.provider, token.accountId) : undefined,
          ...(storedInKeyring ? { storage: "os-keyring" } : {}),
        });
        db.prepare(
          `INSERT INTO oauth_token(
            provider, access_token, refresh_token, expires_at, obtained_at, payload, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(provider) DO UPDATE SET
            access_token=excluded.access_token,
            refresh_token=excluded.refresh_token,
            expires_at=excluded.expires_at,
            obtained_at=excluded.obtained_at,
            payload=excluded.payload,
            updated_at=excluded.updated_at`,
        ).run(
          token.provider,
          storedInKeyring ? KEYRING_SENTINEL : token.accessToken,
          storedInKeyring ? null : (token.refreshToken ?? null),
          token.expiresAt ?? null,
          token.obtainedAt,
          payload,
          now,
        );
      } finally {
        db.close();
        ensureDbMode0600(oauthCredentialsDbPath(resolvedHome));
      }
    });
  });
}

/**
 * Shared temp-copy mutate + land for kernel-routed credential writes
 * (rulings 1300 and 1301): mutate a temp copy of the db under the
 * credentials lock, then land the whole file through the `home.write`
 * OwnerLog route (ruling 1293; bytes payload). Whole-file replace is safe
 * here because every credential reader/writer takes the same lock and the
 * db runs in rollback-journal mode (no WAL sidecars to strand). Returns the
 * mutate closure's change count.
 */
async function landMutatedCredentialsDb(
  kernel: KernelClient,
  home: string,
  effectId: string,
  mutate: (db: Database) => number,
  opts: HomeWriteRouteOpts,
): Promise<number> {
  const resolvedHome = path.resolve(home);
  const dbPath = oauthCredentialsDbPath(resolvedHome);
  const dir = path.dirname(dbPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${dbPath}.tmp-${process.pid}`;
  const release = acquireLockSync(oauthCredentialsLockPath(resolvedHome));
  try {
    const preimageDigest = existsSync(dbPath)
      ? createHash("sha256").update(readFileSync(dbPath)).digest("hex")
      : null;
    if (existsSync(dbPath)) {
      copyFileSync(dbPath, tmpPath);
    } else {
      const fd = openSync(tmpPath, "a", 0o600);
      closeSync(fd);
    }
    ensureDbMode0600(tmpPath);
    const db = new Database(tmpPath, { create: true });
    let changes = 0;
    try {
      ensureSchema(db);
      changes = mutate(db);
    } finally {
      db.close();
    }
    const bytes = readFileSync(tmpPath);
    const outcome = await tryKernelHomeWriteRouteBytes(
      kernel,
      {
        relPath: "credentials.db",
        bytes,
        effectId,
        expectedPreimageDigest: preimageDigest,
      },
      opts,
    );
    if (!outcome.ok) {
      throw new Error(outcome.error ?? "home.write credential db refused");
    }
    ensureDbMode0600(dbPath);
    return changes;
  } finally {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      /* best-effort temp cleanup */
    }
    release();
  }
}

export async function writeOAuthTokenDbViaKernel(
  kernel: KernelClient,
  token: StoredOAuthToken,
  home: string,
  opts: HomeWriteRouteOpts = {},
): Promise<void> {
  const prevSecret = readOAuthSecretFromKeyring(token.provider, home);
  const storedInKeyring = writeOAuthSecretToKeyring(
    token.provider,
    {
      accessToken: token.accessToken,
      ...(token.refreshToken ? { refreshToken: token.refreshToken } : {}),
    },
    home,
  );
  try {
    await landMutatedCredentialsDb(
      kernel,
      home,
      `oauth-cred-${token.provider}`,
      (db) => {
        const now = new Date().toISOString();
        const payload = canonicalJson({
          provider: token.provider,
          accessToken: storedInKeyring ? KEYRING_SENTINEL : token.accessToken,
          refreshToken: storedInKeyring ? undefined : token.refreshToken,
          expiresAt: token.expiresAt,
          obtainedAt: token.obtainedAt,
          accountId: token.accountId,
          credentialPinHash: token.accountId ? oauthCredentialPinHash(token.provider, token.accountId) : undefined,
          ...(storedInKeyring ? { storage: "os-keyring" } : {}),
        });
        db.prepare(
          `INSERT INTO oauth_token(
            provider, access_token, refresh_token, expires_at, obtained_at, payload, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(provider) DO UPDATE SET
            access_token=excluded.access_token,
            refresh_token=excluded.refresh_token,
            expires_at=excluded.expires_at,
            obtained_at=excluded.obtained_at,
            payload=excluded.payload,
            updated_at=excluded.updated_at`,
        ).run(
          token.provider,
          storedInKeyring ? KEYRING_SENTINEL : token.accessToken,
          storedInKeyring ? null : (token.refreshToken ?? null),
          token.expiresAt ?? null,
          token.obtainedAt,
          payload,
          now,
        );
        return 1;
      },
      opts,
    );
  } catch (err) {
    if (storedInKeyring) {
      if (prevSecret) {
        writeOAuthSecretToKeyring(token.provider, prevSecret, home);
      } else {
        deleteOAuthSecretFromKeyring(token.provider, home);
      }
    }
    throw err;
  }
}

/** Kernel-routed credential delete (ruling **1301**); false when no row matched. */
export async function deleteOAuthTokenDbViaKernel(
  kernel: KernelClient,
  provider: string,
  home: string,
  opts: HomeWriteRouteOpts = {},
): Promise<boolean> {
  const changes = await landMutatedCredentialsDb(
    kernel,
    home,
    `oauth-cred-delete-${provider}`,
    (db) => db.prepare(`DELETE FROM oauth_token WHERE provider=?`).run(provider).changes,
    opts,
  );
  if (changes > 0) {
    deleteOAuthSecretFromKeyring(provider, home);
  }
  return changes > 0;
}

export function deleteOAuthTokenDb(provider: string, home: string): boolean {
  // Ruling 1180: under EffectHost-on refuse ambient Bun home-path credential delete.
  if (effectHostKernelMode(process.env) !== "off") return false;
  const resolvedHome = path.resolve(home);
  const deleted = withEffectR170BunMutationFenceSync(resolvedHome, () =>
    withFileLockSync(oauthCredentialsLockPath(resolvedHome), () => {
      const db = openCredentialsDb(resolvedHome);
      try {
        const info = db.prepare(`DELETE FROM oauth_token WHERE provider=?`).run(provider);
        return info.changes > 0;
      } finally {
        db.close();
      }
    }),
  );
  if (deleted) {
    deleteOAuthSecretFromKeyring(provider, resolvedHome);
  }
  return deleted;
}
