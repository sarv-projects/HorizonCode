/**
 * builtin-oauth.ts — Built-in OAuth / Device-Flow provider definitions for `/connect`.
 *
 * Bridges HorizonCode's existing `core/auth/device.ts` (RFC 8628 device code) and
 * `core/auth/login.ts` (OAuth 2.0 PKCE loopback) into the interactive `/connect`
 * modal so users can sign in with subscription/OAuth providers alongside API keys.
 */

import { spawn } from "node:child_process";
import type { ProviderOAuthEndpoints, ProviderRegistryEntry } from "../config";
import { isFreeModelsDisabled } from "../catalog/catalog";
import { existsSync, statSync } from "node:fs";
import { credentialsDbPath, readOAuthToken } from "./store";

export type ConnectMethodKind = "device" | "pkce" | "free" | "key" | "local" | "disconnect";

export interface ProviderConnectMethod {
  readonly id: string;
  readonly kind: ConnectMethodKind;
  readonly label: string;
  readonly description: string;
  /** True when the method can run immediately without extra client-id setup. */
  readonly ready: boolean;
  /** Hint shown when `ready` is false (e.g. which env var to set). */
  readonly setupHint?: string;
  /** Resolved OAuth registry entry for `device` or `pkce` methods. */
  readonly oauthEntry?: ProviderRegistryEntry & { oauth: ProviderOAuthEndpoints };
}

interface BuiltinOAuthSpec {
  readonly providerId: string;
  readonly kind: "device" | "pkce";
  readonly label: string;
  readonly description: string;
  readonly defaultClientId?: string;
  readonly clientIdEnvVar: string;
  readonly clientSecretEnvVar?: string;
  readonly authorizeUrl: string;
  readonly deviceAuthorizationUrl?: string;
  readonly tokenUrl: string;
  readonly scopes: readonly string[];
  readonly callbackPath?: string;
}

/**
 * Built-in OAuth/device-flow specs for major providers.
 * - GitHub Copilot uses the standard public OAuth device-flow client ID (no client secret).
 * - Google, OpenAI, and Anthropic expose PKCE OAuth hooks configurable via env vars or
 *   `~/.config/horizon/config.json` `providers[].oauth` without embedding third-party secrets.
 */
export const BUILTIN_OAUTH_SPECS: readonly BuiltinOAuthSpec[] = [
  {
    providerId: "github-copilot",
    kind: "device",
    label: "Sign in with GitHub Copilot",
    description: "OAuth device code (browser sign-in, no manual token)",
    defaultClientId: "Ov23li8tweQw6odWQebz",
    clientIdEnvVar: "HZ_GITHUB_COPILOT_CLIENT_ID",
    authorizeUrl: "https://github.com/login/oauth/authorize",
    deviceAuthorizationUrl: "https://github.com/login/device/code",
    tokenUrl: "https://github.com/login/oauth/access_token",
    scopes: ["read:user"],
  },
  {
    providerId: "google",
    kind: "pkce",
    label: "Sign in with Google (OAuth PKCE)",
    description: "Browser OAuth sign-in for Gemini / Google AI",
    clientIdEnvVar: "HZ_GOOGLE_OAUTH_CLIENT_ID",
    clientSecretEnvVar: "HZ_GOOGLE_OAUTH_CLIENT_SECRET",
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    scopes: ["https://www.googleapis.com/auth/generative-language.peruserquota", "openid", "email"],
    callbackPath: "/callback",
  },
  {
    providerId: "openai",
    kind: "pkce",
    label: "Sign in with OpenAI (OAuth PKCE)",
    description: "Browser OAuth sign-in via OpenAI auth",
    clientIdEnvVar: "HZ_OPENAI_OAUTH_CLIENT_ID",
    clientSecretEnvVar: "HZ_OPENAI_OAUTH_CLIENT_SECRET",
    authorizeUrl: "https://auth.openai.com/oauth/authorize",
    tokenUrl: "https://auth.openai.com/oauth/token",
    scopes: ["openid", "profile", "email", "offline_access"],
    callbackPath: "/callback",
  },
  {
    providerId: "anthropic",
    kind: "pkce",
    label: "Sign in with Anthropic (OAuth PKCE)",
    description: "Browser OAuth sign-in for Claude",
    clientIdEnvVar: "HZ_ANTHROPIC_OAUTH_CLIENT_ID",
    clientSecretEnvVar: "HZ_ANTHROPIC_OAUTH_CLIENT_SECRET",
    authorizeUrl: "https://claude.ai/oauth/authorize",
    tokenUrl: "https://console.anthropic.com/v1/oauth/token",
    scopes: ["org:create_api_key", "user:profile", "user:inference"],
    callbackPath: "/callback",
  },
];

/** Safely check whether a provider has a non-empty OAuth access token in `credentials.db`. */
const oauthTokenCache = new Map<string, { mtimeMs: number; token: string | undefined }>();

export function readStoredOAuthAccessToken(providerId: string, home?: string): string | undefined {
  try {
    const dbPath = credentialsDbPath(home);
    if (!existsSync(dbPath)) return undefined;
    const mtimeMs = statSync(dbPath).mtimeMs;
    const cacheKey = `${dbPath}\0${providerId.toLowerCase()}`;
    const hit = oauthTokenCache.get(cacheKey);
    if (hit && hit.mtimeMs === mtimeMs) return hit.token;
    const tok = readOAuthToken(providerId, home);
    const val = tok?.accessToken?.trim() || undefined;
    oauthTokenCache.set(cacheKey, { mtimeMs, token: val });
    return val;
  } catch {
    return undefined;
  }
}

/** True when a provider has a stored OAuth token in `credentials.db`. */
export function hasStoredOAuthToken(providerId: string, home?: string): boolean {
  return readStoredOAuthAccessToken(providerId, home) !== undefined;
}

/**
 * Resolve all available connection methods for a provider in `/connect`.
 * Always keeps API key (or local Ollama) available alongside OAuth / free methods.
 */
export function resolveProviderConnectMethods(
  provider: { id: string; name: string; envVar: string },
  opts?: {
    env?: NodeJS.ProcessEnv;
    home?: string;
    configProviders?: readonly ProviderRegistryEntry[];
  },
): ProviderConnectMethod[] {
  const env = opts?.env ?? process.env;
  const id = provider.id.toLowerCase();
  const methods: ProviderConnectMethod[] = [];

  // 1. User-configured OAuth entry in config.json takes highest precedence
  const cfgEntry = opts?.configProviders?.find((p) => p.id.toLowerCase() === id && p.oauth?.clientId);
  if (cfgEntry?.oauth) {
    const isDevice = Boolean(cfgEntry.oauth.deviceAuthorizationUrl);
    methods.push({
      id: `${id}:config-oauth`,
      kind: isDevice ? "device" : "pkce",
      label: isDevice ? `Sign in with ${provider.name} (device code)` : `Sign in with ${provider.name} (OAuth PKCE)`,
      description: "Configured in ~/.config/horizon/config.json",
      ready: true,
      oauthEntry: cfgEntry as ProviderRegistryEntry & { oauth: ProviderOAuthEndpoints },
    });
  } else {
    // 2. Built-in OAuth/device-flow spec
    const spec = BUILTIN_OAUTH_SPECS.find((s) => s.providerId === id);
    if (spec) {
      const clientId = (env[spec.clientIdEnvVar]?.trim() || spec.defaultClientId || "").trim();
      const clientSecret = spec.clientSecretEnvVar ? env[spec.clientSecretEnvVar]?.trim() : undefined;
      const ready = clientId.length > 0;
      const oauth: ProviderOAuthEndpoints = {
        clientId,
        ...(clientSecret ? { clientSecret } : {}),
        authorizeUrl: spec.authorizeUrl,
        ...(spec.deviceAuthorizationUrl ? { deviceAuthorizationUrl: spec.deviceAuthorizationUrl } : {}),
        tokenUrl: spec.tokenUrl,
        scopes: [...spec.scopes],
        ...(spec.callbackPath ? { callbackPath: spec.callbackPath } : {}),
      };
      methods.push({
        id: `${id}:${spec.kind}`,
        kind: spec.kind,
        label: spec.label,
        description: ready ? spec.description : `Set ${spec.clientIdEnvVar} or config.json providers[].oauth`,
        ready,
        ...(ready ? {} : { setupHint: `Set ${spec.clientIdEnvVar} (or configure providers[].oauth in config.json)` }),
        oauthEntry: {
          id: provider.id,
          baseUrl: "",
          protocol: "openai-chat",
          oauth,
        },
      });
    }
  }

  // 3. OpenCode zero-key free models option
  if (id === "opencode" && !isFreeModelsDisabled(env)) {
    methods.push({
      id: "opencode:free",
      kind: "free",
      label: "Use OpenCode Free models (no key)",
      description: "Public zero-cost models via opencode.ai/inference (daily IP limit applies)",
      ready: true,
    });
  }

  // 4. Local keyless vs. API key
  if (id === "ollama") {
    methods.push({
      id: "ollama:local",
      kind: "local",
      label: "Connect local Ollama",
      description: "http://127.0.0.1:11434 (no API key required)",
      ready: true,
    });
  } else {
    methods.push({
      id: `${id}:key`,
      kind: "key",
      label: `Enter API key ($${provider.envVar})`,
      description: "Saved to ~/.config/horizon/env (0600) & hot-swapped live",
      ready: true,
    });
  }

  // 5. Disconnect existing OAuth token if present
  if (hasStoredOAuthToken(provider.id, opts?.home)) {
    methods.push({
      id: `${id}:disconnect`,
      kind: "disconnect",
      label: "Disconnect stored OAuth token",
      description: "Remove saved OAuth credentials from credentials.db",
      ready: true,
    });
  }

  return methods;
}

/**
 * Best-effort non-blocking browser opener for OAuth URLs.
 * Validates scheme (https:// or http:// loopback) before spawning.
 */
export function openUrlInBrowser(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
      return false;
    }
    const safeUrl = parsed.toString();
    let child;
    if (process.platform === "win32") {
      child = spawn("rundll32.exe", ["url.dll,FileProtocolHandler", safeUrl], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
    } else if (process.platform === "darwin") {
      child = spawn("open", [safeUrl], { detached: true, stdio: "ignore" });
    } else {
      child = spawn("xdg-open", [safeUrl], { detached: true, stdio: "ignore" });
    }
    child.unref();
    return true;
  } catch {
    return false;
  }
}
