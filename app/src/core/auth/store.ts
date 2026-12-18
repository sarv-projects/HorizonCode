/**
 * auth/store.ts — OAuth token storage (docs/33 §5.6 reduced v1).
 *
 * Tokens live in user-config SQLite (`credentials.db`, mode 0600) with legacy
 * JSON import; refresh serialization uses `oauth-lock.ts` (HorizonCode flock HorizonCode implementation);
 * cross-process revision broadcast uses `oauth-refresh-notify.ts`.
 */

import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import type { Credential } from "../../contracts";
import { effectHostKernelMode } from "../effect-kernel-mutation-route";
import { userConfigDir } from "../paths";
import {
  deleteOAuthTokenDb,
  deleteOAuthTokenDbViaKernel,
  migrateLegacyOAuthJsonFiles,
  oauthCredentialsDbPath,
  readOAuthTokenDb,
  writeOAuthTokenDb,
  writeOAuthTokenDbViaKernel,
  type StoredOAuthToken,
} from "./credential-db";
import type { HomeWriteRouteOpts } from "../home-write-route";
import type { KernelClient } from "../kernel-client";
import { withOAuthRefreshLock } from "./oauth-lock";
import {
  bumpOAuthRefreshGeneration,
  bumpOAuthRefreshGenerationViaKernel,
  readOAuthRefreshGeneration,
} from "./oauth-refresh-notify";

export type { StoredOAuthToken };

/** Legacy per-provider JSON path (import source only after SQLite store). */
export function oauthTokenPath(provider: string, home: string = homedir()): string {
  const safe = provider.replace(/[^a-zA-Z0-9._-]+/g, "_");
  return path.join(userConfigDir(home), "oauth", `${safe}.json`);
}

export function credentialsDbPath(home: string = homedir()): string {
  return oauthCredentialsDbPath(home);
}

/**
 * Under-admission (ruling 597): Guard `fs.write` on credentials.db before SQLite
 * upsert. Refresh.gen is admitted separately by bump (596).
 */
export async function admitOAuthCredentialsDbWrite(home: string = homedir()): Promise<string | undefined> {
  const { admitPredsOutWrite } = await import("../preds-writer");
  const refused = await admitPredsOutWrite(credentialsDbPath(home), home);
  if (refused === undefined) return undefined;
  return refused
    .replace(/^preds write refused:/, "oauth-credentials refused:")
    .replace(/^preds write denied/, "oauth-credentials denied")
    .replace(/^preds fs\.write requires approval/, "oauth-credentials fs.write requires approval");
}

export async function writeOAuthToken(token: StoredOAuthToken, home: string = homedir()): Promise<string | undefined> {
  // Ruling 1199: refuse before ambient legacy-dir mkdir under EffectHost-on
  // (writeOAuthTokenDb already throws — **1180** — but mkdir ran first).
  if (effectHostKernelMode(process.env) !== "off") {
    throw new Error(
      "[effect-host-kernel] writeOAuthToken refused: ambient Bun write blocked under EffectHost",
    );
  }
  const refused = await admitOAuthCredentialsDbWrite(home);
  if (refused !== undefined) return refused;
  const legacyDir = path.dirname(oauthTokenPath(token.provider, home));
  if (!existsSync(legacyDir)) mkdirSync(legacyDir, { recursive: true, mode: 0o700 });
  writeOAuthTokenDb(token, home);
  await bumpOAuthRefreshGeneration(token.provider, home);
  try {
    unlinkSync(oauthTokenPath(token.provider, home));
  } catch {
    /* migrated away from flat files */
  }
  try {
    chmodSync(oauthCredentialsDbPath(home), 0o600);
  } catch {
    /* */
  }
  return undefined;
}

/**
 * Kernel-routed sibling of `writeOAuthToken` (ruling **1302**): db lands via
 * `home.write` bytes (ruling 1300), the refresh generation via the home
 * text route, legacy flat JSON cleared. The home route runs its own guard
 * check, so no separate preds admission. Returns a refusal string or
 * undefined (sync shape); db-route failures throw like the sync writer.
 */
export async function writeOAuthTokenViaKernel(
  kernel: KernelClient,
  token: StoredOAuthToken,
  home: string = homedir(),
  opts: HomeWriteRouteOpts = {},
): Promise<string | undefined> {
  await writeOAuthTokenDbViaKernel(kernel, token, home, opts);
  await bumpOAuthRefreshGenerationViaKernel(kernel, token.provider, home, opts);
  try {
    unlinkSync(oauthTokenPath(token.provider, home));
  } catch {
    /* migrated away from flat files */
  }
  try {
    chmodSync(oauthCredentialsDbPath(home), 0o600);
  } catch {
    /* */
  }
  return undefined;
}

/** Kernel-routed sibling of `deleteOAuthToken` (ruling **1302**), serialized with OAuth refresh (A-18). */
export async function deleteOAuthTokenViaKernel(
  kernel: KernelClient,
  provider: string,
  home: string = homedir(),
  opts: HomeWriteRouteOpts = {},
): Promise<boolean> {
  return withOAuthRefreshLock(provider, home, async () => {
    const removed = await deleteOAuthTokenDbViaKernel(kernel, provider, home, opts);
    try {
      unlinkSync(oauthTokenPath(provider, home));
    } catch {
      /* */
    }
    return removed;
  });
}

export function readOAuthToken(provider: string, home: string = homedir()): StoredOAuthToken | undefined {
  migrateLegacyOAuthJsonFiles(home);
  return readOAuthTokenDb(provider, home);
}

export function deleteOAuthToken(provider: string, home: string = homedir()): boolean {
  const removed = deleteOAuthTokenDb(provider, home);
  try {
    unlinkSync(oauthTokenPath(provider, home));
  } catch {
    /* */
  }
  return removed;
}

/** Async OAuth token delete serialized with `withOAuthRefreshLock` (A-18). */
export async function deleteOAuthTokenAsync(provider: string, home: string = homedir()): Promise<boolean> {
  return withOAuthRefreshLock(provider, home, async () => deleteOAuthToken(provider, home));
}

export function credentialFromStore(provider: string, home: string = homedir()): Credential | undefined {
  const tok = readOAuthToken(provider, home);
  if (!tok) return undefined;
  return {
    kind: "oauth",
    accessToken: tok.accessToken,
    refreshToken: tok.refreshToken,
    expiresAt: tok.expiresAt,
    accountId: tok.accountId,
    credentialPinHash: tok.credentialPinHash,
  };
}

/**
 * In-process OAuth credential cache keyed off `oauth-refresh-notify` generation.
 * Models a second hzcode process polling the store after another refreshes.
 */
export class OAuthCredentialHandle {
  private lastGeneration = -1;
  private cached: Credential | undefined;

  constructor(
    readonly provider: string,
    readonly home: string = homedir(),
  ) {}

  bindCredential(credential: Credential | undefined): void {
    this.cached = credential;
    this.lastGeneration = readOAuthRefreshGeneration(this.provider, this.home);
  }

  /** Reload from SQLite when another process bumped the refresh generation. */
  pollCredential(): Credential | undefined {
    const gen = readOAuthRefreshGeneration(this.provider, this.home);
    if (gen !== this.lastGeneration) {
      this.lastGeneration = gen;
      this.cached = credentialFromStore(this.provider, this.home);
    }
    return this.cached;
  }
}
