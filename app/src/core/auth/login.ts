/**
 * OAuth PKCE login/logout (docs/33 §5.6 reduced form).
 */

import { homedir } from "node:os";
import { extractOAuthAccountId } from "./account-identity";
import type { ProviderOAuthEndpoints, ProviderRegistryEntry } from "../config";
import { startOAuthCallbackListener } from "./callback-server";
import { createPkcePair, newOAuthState } from "./pkce";
import { appendOAuthClientAuth } from "./oauth-params";
import type { HomeWriteRouteOpts } from "../home-write-route";
import type { KernelClient } from "../kernel-client";
import {
  credentialsDbPath,
  deleteOAuthTokenAsync,
  deleteOAuthTokenViaKernel,
  writeOAuthToken,
  writeOAuthTokenViaKernel,
  type StoredOAuthToken,
} from "./store";

export function providerHasOAuth(entry: ProviderRegistryEntry): entry is ProviderRegistryEntry & { oauth: ProviderOAuthEndpoints } {
  return entry.oauth !== undefined && entry.oauth.clientId !== "" && entry.oauth.authorizeUrl !== "" && entry.oauth.tokenUrl !== "";
}

export async function runPkceLogin(
  entry: ProviderRegistryEntry & { oauth: ProviderOAuthEndpoints },
  home: string = homedir(),
  opts: {
    fetcher?: typeof fetch;
    signal?: AbortSignal;
    /** Optional UI hook to display the authorize URL inside a TUI modal instead of stderr. */
    onAuthorizeUrl?: (info: { url: string; redirectUri: string }) => void;
    /** Kernel client for OwnerLog-routed token commit (ruling **1306**). */
    kernel?: KernelClient;
    approve?: HomeWriteRouteOpts["approve"];
  } = {},
): Promise<void> {
  const fetcher = opts.fetcher ?? fetch;
  const { verifier, challenge, method } = createPkcePair();
  const state = newOAuthState();
  const callbackPath = entry.oauth.callbackPath ?? "/callback";
  const listener = startOAuthCallbackListener({ state, path: callbackPath });
  const onAbort = () => listener.stop();
  opts.signal?.addEventListener("abort", onAbort, { once: true });

  const assertSafeOAuthUrl = (raw: string, label: string): URL => {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
      throw new Error(`oauth: ${label} must use https:// (got ${parsed.protocol})`);
    }
    return parsed;
  };
  let cb: Awaited<typeof listener.result>;
  try {
    const authUrl = assertSafeOAuthUrl(entry.oauth.authorizeUrl, "authorizeUrl");
    assertSafeOAuthUrl(entry.oauth.tokenUrl, "tokenUrl");
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", entry.oauth.clientId);
    authUrl.searchParams.set("redirect_uri", listener.redirectUri);
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", method);
    if (entry.oauth.scopes?.length) authUrl.searchParams.set("scope", entry.oauth.scopes.join(" "));

    if (opts.onAuthorizeUrl) {
      opts.onAuthorizeUrl({ url: authUrl.toString(), redirectUri: listener.redirectUri });
    } else {
      process.stderr.write(`Open this URL to authorize:\n${authUrl.toString()}\nWaiting for callback on ${listener.redirectUri} …\n`);
    }

    cb = await listener.result;
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    listener.stop();
  }
  if (cb.error) throw new Error(`oauth error: ${cb.error}${cb.errorDescription ? ` — ${cb.errorDescription}` : ""}`);
  if (!cb.code) throw new Error("oauth: no authorization code");

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: entry.oauth.clientId,
    code: cb.code,
    redirect_uri: listener.redirectUri,
    code_verifier: verifier,
  });
  appendOAuthClientAuth(body, entry.oauth);
  const signal =
    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(30_000)
      : undefined;
  const tokenRes = await fetcher(entry.oauth.tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: body.toString(),
    ...(signal ? { signal } : {}),
  });
  if (!tokenRes.ok) {
    const text = await tokenRes.text();
    throw new Error(`token exchange failed: HTTP ${tokenRes.status} ${text.slice(0, 200)}`);
  }
  const tok = (await tokenRes.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (typeof tok.access_token !== "string" || tok.access_token === "") throw new Error("token response missing access_token");
  const stored: StoredOAuthToken = {
    provider: entry.id,
    accessToken: tok.access_token,
    obtainedAt: new Date().toISOString(),
  };
  if (typeof tok.refresh_token === "string") stored.refreshToken = tok.refresh_token;
  const accountId = extractOAuthAccountId(tok.access_token);
  if (accountId) stored.accountId = accountId;
  if (typeof tok.expires_in === "number" && Number.isFinite(tok.expires_in)) {
    stored.expiresAt = new Date(Date.now() + tok.expires_in * 1000).toISOString();
  }
  const refused =
    opts.kernel !== undefined
      ? await writeOAuthTokenViaKernel(opts.kernel, stored, home, { approve: opts.approve })
      : await writeOAuthToken(stored, home);
  if (refused !== undefined) throw new Error(refused);
  process.stderr.write(`Stored oauth token for ${entry.id} (${credentialsDbPath(home)})\n`);
}

/** Kernel-routed logout (ruling **1306**); throws like the sync form. */
export async function runOAuthLogoutViaKernel(
  kernel: KernelClient,
  provider: string,
  home: string = homedir(),
  opts: HomeWriteRouteOpts = {},
): Promise<void> {
  if (!(await deleteOAuthTokenViaKernel(kernel, provider, home, opts))) {
    throw new Error(`no oauth token for ${provider}`);
  }
  process.stderr.write(`Removed oauth token for ${provider} from ${credentialsDbPath(home)}\n`);
}

export async function runOAuthLogout(provider: string, home: string = homedir()): Promise<void> {
  if (!(await deleteOAuthTokenAsync(provider, home))) {
    throw new Error(`no oauth token for ${provider}`);
  }
  process.stderr.write(`Removed oauth token for ${provider} from ${credentialsDbPath(home)}\n`);
}
