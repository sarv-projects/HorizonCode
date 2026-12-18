/**
 * OAuth access-token refresh (docs/33 §5.6 partial).
 *
 * Store commits bump `oauth-refresh-notify` generation (`store.writeOAuthToken`).
 */

import { homedir } from "node:os";
import * as path from "node:path";
import { extractOAuthAccountId } from "./account-identity";
import type { Credential } from "../../contracts";
import type { ProviderOAuthEndpoints } from "../config";
import { appendOAuthClientAuth } from "./oauth-params";
import { withOAuthRefreshLock } from "./oauth-lock";
import type { KernelClient } from "../kernel-client";
import {
  credentialFromStore,
  readOAuthToken,
  writeOAuthToken,
  writeOAuthTokenViaKernel,
  type StoredOAuthToken,
} from "./store";

const pendingByProvider = new Map<string, Promise<Credential | undefined>>();

/** Listeners notified after a successful OAuth access-token write (ruling 449). */
export type OAuthAccountRotatedInfo = {
  providerId: string;
  reason: "retryable_failures" | "invalid_credentials" | "user_command";
};
type OAuthAccountRotatedListener = (info: OAuthAccountRotatedInfo) => void;
const accountRotatedListeners = new Set<OAuthAccountRotatedListener>();

/** Subscribe to successful OAuth refreshes; returns unsubscribe. */
export function onOAuthAccountRotated(listener: OAuthAccountRotatedListener): () => void {
  accountRotatedListeners.add(listener);
  return () => {
    accountRotatedListeners.delete(listener);
  };
}

function notifyOAuthAccountRotated(info: OAuthAccountRotatedInfo): void {
  for (const listener of accountRotatedListeners) {
    try {
      listener(info);
    } catch {
      /* a listener failure must never block refresh */
    }
  }
}

/** Margin before `expiresAt` when a proactive refresh is worthwhile. */
export const OAUTH_REFRESH_MARGIN_MS = 5 * 60 * 1000;

export function oauthAccessExpiring(stored: StoredOAuthToken, now = Date.now()): boolean {
  if (!stored.expiresAt) return false;
  const at = Date.parse(stored.expiresAt);
  if (!Number.isFinite(at)) return false;
  return at <= now + OAUTH_REFRESH_MARGIN_MS;
}

async function refreshOAuthAccessTokenLocked(
  provider: string,
  endpoints: ProviderOAuthEndpoints,
  home: string,
  fetcher: typeof fetch,
  kernel?: KernelClient,
): Promise<Credential | undefined> {
  return withOAuthRefreshLock(provider, home, async () => {
    const stored = readOAuthToken(provider, home);
    if (!stored?.refreshToken) return undefined;
    // Re-check after acquiring the cross-process lock: if another process already
    // refreshed the token with a fresh expiry, return it without a redundant exchange.
    if (stored.expiresAt !== undefined && !oauthAccessExpiring(stored)) {
      return credentialFromStore(provider, home);
    }
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: stored.refreshToken,
      client_id: endpoints.clientId,
    });
    appendOAuthClientAuth(body, endpoints);
    const signal =
      typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(30_000)
        : undefined;
    const res = await fetcher(endpoints.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: body.toString(),
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) return undefined;
    let tok: { access_token?: string; refresh_token?: string; expires_in?: number };
    try {
      tok = (await res.json()) as typeof tok;
    } catch {
      return undefined;
    }
    if (typeof tok.access_token !== "string" || tok.access_token === "") return undefined;
    const latest = readOAuthToken(provider, home);
    // A-18: If logout deleted the token mid-flight, abort and do not resurrect it.
    if (!latest) return undefined;
    if (
      latest.accessToken !== stored.accessToken ||
      latest.refreshToken !== stored.refreshToken
    ) {
      return credentialFromStore(provider, home);
    }
    const next: StoredOAuthToken = {
      provider,
      accessToken: tok.access_token,
      obtainedAt: new Date().toISOString(),
      refreshToken: typeof tok.refresh_token === "string" ? tok.refresh_token : stored.refreshToken,
    };
    const accountId = extractOAuthAccountId(tok.access_token);
    if (stored.accountId && accountId && stored.accountId !== accountId) return undefined;
    if (accountId) next.accountId = accountId;
    else if (stored.accountId !== undefined) next.accountId = stored.accountId;
    if (typeof tok.expires_in === "number" && Number.isFinite(tok.expires_in)) {
      next.expiresAt = new Date(Date.now() + tok.expires_in * 1000).toISOString();
    } else if (stored.expiresAt) {
      next.expiresAt = stored.expiresAt;
    }
    // Ruling **1302**: with a kernel client the commit lands via the OwnerLog
    // home route; without one the sync writer keeps its ruling-1180 refusal.
    const refused =
      kernel !== undefined
        ? await writeOAuthTokenViaKernel(kernel, next, home)
        : await writeOAuthToken(next, home);
    if (refused !== undefined) throw new Error(refused);
    notifyOAuthAccountRotated({ providerId: provider, reason: "retryable_failures" });
    return credentialFromStore(provider, home);
  });
}

export async function refreshOAuthAccessToken(
  provider: string,
  endpoints: ProviderOAuthEndpoints,
  home: string = homedir(),
  fetcher: typeof fetch = fetch,
  /** Kernel client for OwnerLog-routed persistence (ruling **1302**); additive. */
  kernel?: KernelClient,
): Promise<Credential | undefined> {
  const key = `${path.resolve(home)}\0${provider}`;
  const inFlight = pendingByProvider.get(key);
  if (inFlight) return inFlight;
  const work = refreshOAuthAccessTokenLocked(provider, endpoints, home, fetcher, kernel);
  pendingByProvider.set(key, work);
  try {
    return await work;
  } finally {
    if (pendingByProvider.get(key) === work) pendingByProvider.delete(key);
  }
}
