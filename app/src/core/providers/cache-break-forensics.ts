/**
 * cache-break-forensics.ts — 12-signal prompt-cache break forensics
 * (adapted from Claude Code's `promptCacheBreakDetection.ts`).
 *
 * Two-phase tracker:
 *   1. `recordPromptState(req)` (pre-call) captures request fingerprints and
 *      stores raw tool specs for lazy per-tool schema hashing.
 *   2. `checkResponseForCacheBreak(usage, nowMs)` (post-call) compares the
 *      returned `cacheReadInputTokens` against the prior baseline; when both
 *      percentage drop (> 5%) and absolute drop (>= 2,000 tokens) cross the
 *      threshold, produces a `CacheBreakReport` pinpointing every drifted
 *      signal and exact changed tool name(s).
 */

import type { ChatMsg, ToolSpec, Usage } from "../../contracts";
import { canonicalJson, sha256Hex } from "../canon";

export const CACHE_BREAK_DROP_PCT_THRESHOLD = 0.05;
export const CACHE_BREAK_DROP_TOKENS_THRESHOLD = 2_000;
export const CACHE_TTL_5M_MS = 5 * 60 * 1_000;
export const CACHE_TTL_1H_MS = 60 * 60 * 1_000;

export type CacheTtlTier = "5m" | "1h";

export type CacheBreakSignal =
  | "systemHash"
  | "toolsHash"
  | "toolHashes"
  | "cacheControlHash"
  | "messagesPrefixHash"
  | "model"
  | "effort"
  | "thinkingBudget"
  | "betasHash"
  | "extraBodyHash"
  | "ttlExpired"
  | "serverEviction";

export interface PromptCacheForensicsOptions {
  /** Cache TTL tier ("5m" or "1h"); overridden by explicit `ttlMs`. Default: "5m". */
  ttlTier?: CacheTtlTier;
  /** Explicit cache TTL in milliseconds. Overrides `ttlTier`. */
  ttlMs?: number;
  /** Fractional cache-read drop required to trigger (strictly greater). Default: 0.05. */
  minDropPct?: number;
  /** Absolute cache-read token drop required to trigger (>=). Default: 2000. */
  minDropTokens?: number;
}

export interface ForensicsToolSpec extends ToolSpec {
  [key: string]: unknown;
}

export interface PromptForensicsRequest {
  model: string;
  system?: string | unknown;
  tools?: readonly ForensicsToolSpec[];
  messages?: readonly ChatMsg[];
  cacheControl?: unknown;
  effort?: string | null;
  reasoningEffort?: string | null;
  thinkingBudget?: number | null;
  betas?: readonly string[];
  extraBody?: Record<string, unknown> | null;
}

export interface PromptStateSnapshot {
  systemHash: string;
  toolsHash: string;
  cacheControlHash: string;
  messagesPrefixHash: string;
  messageCount: number;
  model: string;
  effort: string | null;
  thinkingBudget: number | null;
  betasHash: string;
  extraBodyHash: string;
}

export interface CacheBreakReport {
  previousCacheReadTokens: number;
  currentCacheReadTokens: number;
  cacheReadDropTokens: number;
  cacheReadDropPct: number;
  elapsedMs: number;
  ttlMs: number;
  changedSignals: CacheBreakSignal[];
  changedTools: string[];
  addedTools: string[];
  removedTools: string[];
  modifiedTools: string[];
  serverEviction: boolean;
  ttlExpired: boolean;
  previousState: PromptStateSnapshot;
  currentState: PromptStateSnapshot;
}

interface InternalPromptState {
  snapshot: PromptStateSnapshot;
  /** Rolling prefix hashes: `prefixHashes[i]` hashes `messages[0..i]`. */
  prefixHashes: string[];
  /** Retained raw tools for lazy per-tool hashing on `toolsHash` drift. */
  rawTools: readonly ForensicsToolSpec[];
  /** Lazily populated map of `tool.name -> sha256(canonicalJson(tool))`. */
  lazyToolHashes?: Map<string, string>;
}

function safeCanonicalHash(value: unknown): string {
  try {
    return sha256Hex(canonicalJson(value ?? null));
  } catch {
    return sha256Hex(JSON.stringify(value ?? null) ?? "null");
  }
}

function buildMessagePrefixHashes(messages: readonly ChatMsg[]): {
  prefixHashes: string[];
  fullHash: string;
} {
  if (messages.length === 0) {
    return { prefixHashes: [], fullHash: safeCanonicalHash([]) };
  }
  const prefixHashes: string[] = [];
  let rolling = "prefix:v1";
  for (const msg of messages) {
    const msgHash = safeCanonicalHash(msg);
    rolling = sha256Hex(`${rolling}|${msgHash}`);
    prefixHashes.push(rolling);
  }
  return { prefixHashes, fullHash: rolling };
}

function getLazyToolHashes(state: InternalPromptState): Map<string, string> {
  if (state.lazyToolHashes !== undefined) return state.lazyToolHashes;
  const map = new Map<string, string>();
  for (const tool of state.rawTools) {
    map.set(tool.name, safeCanonicalHash(tool));
  }
  state.lazyToolHashes = map;
  return map;
}

function diffTools(
  prev: InternalPromptState,
  curr: InternalPromptState,
): {
  changedTools: string[];
  addedTools: string[];
  removedTools: string[];
  modifiedTools: string[];
} {
  const prevMap = getLazyToolHashes(prev);
  const currMap = getLazyToolHashes(curr);

  const addedTools: string[] = [];
  const removedTools: string[] = [];
  const modifiedTools: string[] = [];

  for (const [name, hash] of currMap) {
    const oldHash = prevMap.get(name);
    if (oldHash === undefined) {
      addedTools.push(name);
    } else if (oldHash !== hash) {
      modifiedTools.push(name);
    }
  }
  for (const name of prevMap.keys()) {
    if (!currMap.has(name)) {
      removedTools.push(name);
    }
  }

  addedTools.sort();
  removedTools.sort();
  modifiedTools.sort();
  const changedTools = [...new Set([...modifiedTools, ...addedTools, ...removedTools])].sort();
  return { changedTools, addedTools, removedTools, modifiedTools };
}

function resolveTtlMs(opts: PromptCacheForensicsOptions): number {
  if (typeof opts.ttlMs === "number" && Number.isFinite(opts.ttlMs) && opts.ttlMs > 0) {
    return opts.ttlMs;
  }
  return opts.ttlTier === "1h" ? CACHE_TTL_1H_MS : CACHE_TTL_5M_MS;
}

export class PromptCacheForensics {
  private readonly ttlMs: number;
  private readonly minDropPct: number;
  private readonly minDropTokens: number;

  private previousState: InternalPromptState | undefined;
  private pendingState: InternalPromptState | undefined;
  private previousCacheReadTokens: number | undefined;
  private previousResponseAtMs: number | undefined;

  constructor(opts: PromptCacheForensicsOptions = {}) {
    this.ttlMs = resolveTtlMs(opts);
    this.minDropPct =
      typeof opts.minDropPct === "number" && Number.isFinite(opts.minDropPct)
        ? Math.max(0, opts.minDropPct)
        : CACHE_BREAK_DROP_PCT_THRESHOLD;
    this.minDropTokens =
      typeof opts.minDropTokens === "number" && Number.isFinite(opts.minDropTokens)
        ? Math.max(0, Math.floor(opts.minDropTokens))
        : CACHE_BREAK_DROP_TOKENS_THRESHOLD;
  }

  /**
   * Phase 1 (pre-call): record the outgoing request's cache-relevant signals.
   * Per-tool schema hashes (`toolHashes`) are NOT computed eagerly — they are
   * materialized lazily only if `toolsHash` drifts on a detected cache break.
   */
  recordPromptState(req: PromptForensicsRequest): PromptStateSnapshot {
    const tools = Array.isArray(req.tools) ? req.tools.slice() : [];
    const messages = Array.isArray(req.messages) ? req.messages : [];
    const betas = Array.isArray(req.betas) ? [...req.betas].sort() : [];
    const { prefixHashes, fullHash } = buildMessagePrefixHashes(messages);

    const snapshot: PromptStateSnapshot = {
      systemHash: safeCanonicalHash(req.system ?? ""),
      toolsHash: safeCanonicalHash(tools),
      cacheControlHash: safeCanonicalHash(req.cacheControl ?? null),
      messagesPrefixHash: fullHash,
      messageCount: messages.length,
      model: req.model,
      effort: req.effort ?? req.reasoningEffort ?? null,
      thinkingBudget:
        typeof req.thinkingBudget === "number" && Number.isFinite(req.thinkingBudget)
          ? req.thinkingBudget
          : null,
      betasHash: safeCanonicalHash(betas),
      extraBodyHash: safeCanonicalHash(req.extraBody ?? null),
    };

    this.pendingState = {
      snapshot,
      prefixHashes,
      rawTools: tools,
    };
    return snapshot;
  }

  /**
   * Phase 2 (post-call): evaluate provider usage against the previous baseline.
   * Returns a `CacheBreakReport` when `cacheReadDropPct > minDropPct` AND
   * `cacheReadDropTokens >= minDropTokens`; otherwise returns `null`.
   */
  checkResponseForCacheBreak(usage: Usage | undefined, nowMs: number = Date.now()): CacheBreakReport | null {
    const current = this.pendingState;
    if (current === undefined) return null;

    const currentCacheRead = Math.max(0, Math.floor(usage?.cacheReadInputTokens ?? 0));
    const prev = this.previousState;
    const prevCacheRead = this.previousCacheReadTokens;
    const prevAt = this.previousResponseAtMs;

    let report: CacheBreakReport | null = null;

    if (prev !== undefined && prevCacheRead !== undefined && prevCacheRead > 0) {
      const dropTokens = prevCacheRead - currentCacheRead;
      const dropPct = dropTokens / prevCacheRead;

      if (dropPct > this.minDropPct && dropTokens >= this.minDropTokens) {
        const elapsedMs = prevAt !== undefined ? Math.max(0, nowMs - prevAt) : 0;
        const ttlExpired = prevAt !== undefined && elapsedMs >= this.ttlMs;

        const changedSignals: CacheBreakSignal[] = [];
        let changedTools: string[] = [];
        let addedTools: string[] = [];
        let removedTools: string[] = [];
        let modifiedTools: string[] = [];

        if (current.snapshot.systemHash !== prev.snapshot.systemHash) {
          changedSignals.push("systemHash");
        }
        if (current.snapshot.toolsHash !== prev.snapshot.toolsHash) {
          changedSignals.push("toolsHash");
          const toolDiff = diffTools(prev, currOrThrow(current));
          changedTools = toolDiff.changedTools;
          addedTools = toolDiff.addedTools;
          removedTools = toolDiff.removedTools;
          modifiedTools = toolDiff.modifiedTools;
          if (changedTools.length > 0) {
            changedSignals.push("toolHashes");
          }
        }
        if (current.snapshot.cacheControlHash !== prev.snapshot.cacheControlHash) {
          changedSignals.push("cacheControlHash");
        }
        if (didMessagesPrefixChange(prev, current)) {
          changedSignals.push("messagesPrefixHash");
        }
        if (current.snapshot.model !== prev.snapshot.model) {
          changedSignals.push("model");
        }
        if (current.snapshot.effort !== prev.snapshot.effort) {
          changedSignals.push("effort");
        }
        if (current.snapshot.thinkingBudget !== prev.snapshot.thinkingBudget) {
          changedSignals.push("thinkingBudget");
        }
        if (current.snapshot.betasHash !== prev.snapshot.betasHash) {
          changedSignals.push("betasHash");
        }
        if (current.snapshot.extraBodyHash !== prev.snapshot.extraBodyHash) {
          changedSignals.push("extraBodyHash");
        }

        const hasClientDiff = changedSignals.length > 0;
        if (ttlExpired) {
          changedSignals.push("ttlExpired");
        }
        const serverEviction = !hasClientDiff && !ttlExpired;
        if (serverEviction) {
          changedSignals.push("serverEviction");
        }

        report = {
          previousCacheReadTokens: prevCacheRead,
          currentCacheReadTokens: currentCacheRead,
          cacheReadDropTokens: dropTokens,
          cacheReadDropPct: dropPct,
          elapsedMs,
          ttlMs: this.ttlMs,
          changedSignals,
          changedTools,
          addedTools,
          removedTools,
          modifiedTools,
          serverEviction,
          ttlExpired,
          previousState: prev.snapshot,
          currentState: current.snapshot,
        };
      }
    }

    this.previousState = current;
    this.pendingState = undefined;
    this.previousCacheReadTokens = currentCacheRead;
    this.previousResponseAtMs = nowMs;

    return report;
  }

  /** Diagnostic helper: whether lazy per-tool hashes were computed on the last baseline. */
  hasComputedToolHashes(): boolean {
    return this.previousState?.lazyToolHashes !== undefined;
  }

  reset(): void {
    this.previousState = undefined;
    this.pendingState = undefined;
    this.previousCacheReadTokens = undefined;
    this.previousResponseAtMs = undefined;
  }
}

function currOrThrow(state: InternalPromptState): InternalPromptState {
  return state;
}

function didMessagesPrefixChange(prev: InternalPromptState, curr: InternalPromptState): boolean {
  const prevLen = prev.prefixHashes.length;
  if (prevLen === 0) return false;
  if (curr.prefixHashes.length < prevLen) return true;
  return curr.prefixHashes[prevLen - 1] !== prev.prefixHashes[prevLen - 1];
}
