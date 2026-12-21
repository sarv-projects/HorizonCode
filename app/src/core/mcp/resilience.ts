/**
 * resilience.ts — MCP reconnect backoff scheduler & saved tool-listing cache
 * (per HorizonCode `core/src/mcp/resilience.ts`).
 *
 * Zero runtime deps:
 *  - Split retry backoff: fast exponential (1s -> 10s) for previously connected
 *    servers that dropped, vs. wider cold-start backoff (2s, 8s, 32s, 128s,
 *    512s, 2048s, max 6 attempts) for servers that never connected.
 *  - Canonical config-hashed cache key (`savedMcpToolsKey`) hashing ONLY fields
 *    that affect which tools/instructions/skills a server returns (ignoring
 *    timeouts, protocol, or OAuth transport settings), with 30-day TTL.
 */

import { canonicalJson, sha256Hex } from "../canon";

export interface McpRetryState {
  readonly failures: number;
  readonly retryAt: number;
}

export const MCP_DROP_BACKOFF_MS = 1_000;
export const MCP_DROP_MAX_BACKOFF_MS = 10_000;
export const MCP_COLD_START_BACKOFF_MS = 2_000;
export const MCP_COLD_START_MAX_RETRIES = 6;
export const MCP_SAVED_KEY_PREFIX = "mcp/tools/";
export const MCP_SAVED_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Exponential backoff for a connected MCP server that dropped: 1s, 2s, 4s, 8s, 10s... */
export function nextMcpDropRetry(previous: McpRetryState | undefined, now: number): McpRetryState {
  const failures = (previous?.failures ?? 0) + 1;
  return {
    failures,
    retryAt: now + Math.min(MCP_DROP_BACKOFF_MS * 2 ** (failures - 1), MCP_DROP_MAX_BACKOFF_MS),
  };
}

/** Backoff for a server that never connected: 2s, 8s, 32s, 128s, 512s, 2048s, then stop. */
export function nextMcpColdStartRetry(
  previous: McpRetryState | undefined,
  now: number,
): McpRetryState | undefined {
  const failures = (previous?.failures ?? 0) + 1;
  if (failures > MCP_COLD_START_MAX_RETRIES) return undefined;
  return {
    failures,
    retryAt: now + MCP_COLD_START_BACKOFF_MS * 4 ** (failures - 1),
  };
}

export type McpServerCacheKeyInput =
  | {
      type: "remote";
      workspaceId?: string;
      url: string;
      credential?: string;
      headers?: Readonly<Record<string, string>>;
      codemode?: boolean;
    }
  | {
      type: "local";
      workspaceId?: string;
      command: readonly string[];
      cwd?: string;
      environment?: Readonly<Record<string, string>>;
    };

function nonEmptyRecord(map: Readonly<Record<string, string>> | undefined): Record<string, string> | null {
  if (!map) return null;
  const keys = Object.keys(map).sort();
  if (keys.length === 0) return null;
  const out: Record<string, string> = {};
  for (const k of keys) out[k] = map[k]!;
  return out;
}

/**
 * Deterministic cache key for a server's saved tool listing. Hashes only fields
 * that affect which tools/instructions a server returns (transport timeouts and
 * OAuth settings are excluded).
 */
export function savedMcpToolsKey(input: McpServerCacheKeyInput): string {
  const normalized =
    input.type === "remote"
      ? {
          workspaceId: input.workspaceId ?? null,
          type: "remote",
          url: input.url,
          credential: input.credential ?? null,
          headers: nonEmptyRecord(input.headers),
          codemode: input.codemode !== false,
        }
      : {
          workspaceId: input.workspaceId ?? null,
          type: "local",
          command: [...input.command],
          cwd: input.cwd ?? null,
          environment: nonEmptyRecord(input.environment),
        };
  return `${MCP_SAVED_KEY_PREFIX}${sha256Hex(canonicalJson(normalized))}`;
}

export interface SavedMcpToolEntry {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
}

export interface SavedMcpListing {
  updated: number;
  instructions?: string;
  tools: SavedMcpToolEntry[];
}

/** True when a cached MCP listing is still within its TTL window. */
export function isSavedMcpListingFresh(
  listing: SavedMcpListing,
  now: number,
  ttlMs: number = MCP_SAVED_TTL_MS,
): boolean {
  return Number.isFinite(listing.updated) && now - listing.updated >= 0 && now - listing.updated <= ttlMs;
}

/** In-memory bounded MCP listing cache (pure data layer; caller decides persistence route). */
export class McpResilienceCache {
  private readonly entries = new Map<string, SavedMcpListing>();
  private readonly retryState = new Map<string, McpRetryState>();
  private readonly exhausted = new Set<string>();

  constructor(private readonly maxEntries: number = 128) {}

  getListing(key: string, now: number = Date.now()): SavedMcpListing | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    if (!isSavedMcpListingFresh(hit, now)) {
      this.entries.delete(key);
      return undefined;
    }
    return hit;
  }

  setListing(key: string, listing: SavedMcpListing): void {
    if (!this.entries.has(key) && this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, listing);
  }

  recordFailure(serverKey: string, mode: "drop" | "cold-start", now: number = Date.now()): McpRetryState | undefined {
    if (mode === "cold-start" && this.exhausted.has(serverKey)) {
      return undefined;
    }
    const prev = this.retryState.get(serverKey);
    const next = mode === "drop" ? nextMcpDropRetry(prev, now) : nextMcpColdStartRetry(prev, now);
    if (next === undefined) {
      this.retryState.delete(serverKey);
      this.exhausted.add(serverKey);
      return undefined;
    }
    this.exhausted.delete(serverKey);
    this.retryState.set(serverKey, next);
    return next;
  }

  recordSuccess(serverKey: string): void {
    this.retryState.delete(serverKey);
    this.exhausted.delete(serverKey);
  }

  canRetryNow(serverKey: string, now: number = Date.now()): boolean {
    if (this.exhausted.has(serverKey)) return false;
    const state = this.retryState.get(serverKey);
    return state === undefined || now >= state.retryAt;
  }
}
