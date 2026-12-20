/**
 * Optional Anthropic prompt-cache keep-alive scheduler (B-4 reduced).
 *
 * Off unless `HZ_ANTHROPIC_CACHE_KEEPALIVE_MS` is a positive integer (min 60s).
 * Without a `ping` callback a tick only emits a no-op notice (legacy stub).
 * When the caller wires `ping` (see `buildAnthropicCacheKeepalivePing`, ruling
 * **1274** — HorizonCode's 1-token cache-warming re-send), each tick performs one
 * live 1-token re-send of the cacheable prefix instead.
 */

import type { ChatMsg, Provider, ToolSpec } from "../../contracts";
import { CacheWarmerCap } from "../orphan-hangup";

export { CacheWarmerCap };

/** One live warming attempt; `undefined` = skipped silently (guard refused). */
export type CacheKeepalivePing = () => Promise<string | undefined>;

export type AnthropicCacheKeepaliveStop = () => void;

export type KeepaliveIntervalHandle = {
  unref?: () => void;
};

export type KeepaliveScheduler = {
  setInterval: (fn: () => void, ms: number) => KeepaliveIntervalHandle;
  clearInterval: (handle: KeepaliveIntervalHandle) => void;
};

const defaultScheduler: KeepaliveScheduler = {
  setInterval: (fn, ms) => {
    const handle = setInterval(fn, ms);
    handle.unref?.();
    return handle;
  },
  clearInterval: (handle) => {
    clearInterval(handle as ReturnType<typeof setInterval>);
  },
};

export function parseAnthropicCacheKeepaliveMs(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>,
): number | undefined {
  const raw =
    typeof env.HZ_ANTHROPIC_CACHE_KEEPALIVE_MS === "string"
      ? env.HZ_ANTHROPIC_CACHE_KEEPALIVE_MS.trim()
      : "";
  if (raw === "") return undefined;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 60_000) return undefined;
  return n;
}

/**
 * Optional cap on live pings (HorizonCode `num_cache_warming_pings` reduced).
 * Absent/invalid = unbounded; `0` = never ping; positive = at most that many.
 */
export function parseAnthropicCacheKeepaliveMaxPings(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>,
): number | undefined {
  const raw =
    typeof env.HZ_ANTHROPIC_CACHE_KEEPALIVE_MAX_PINGS === "string"
      ? env.HZ_ANTHROPIC_CACHE_KEEPALIVE_MAX_PINGS.trim()
      : "";
  if (raw === "") return undefined;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return n;
}

/**
 * Build the live 1-token warming ping (ruling **1274**): re-sends the current
 * system+tools+messages with `maxTokens: 1` and `toolChoice: "none"` so only
 * the cached prefix is re-read and one token is generated (HorizonCode semantics).
 * `canPing` gates the attempt (idle-only, spend-limit refusal at the wiring
 * site); a false gate resolves `undefined` without touching the provider.
 * Resolves a detail suffix (cache-read tokens when the provider reports
 * them); provider error events reject so the scheduler can notice-and-continue.
 */
export function buildAnthropicCacheKeepalivePing(deps: {
  provider: () => Provider;
  model: () => string;
  system: () => string;
  messages: () => ChatMsg[];
  tools: () => ToolSpec[];
  canPing?: () => boolean;
  timeoutMs?: number;
}): CacheKeepalivePing {
  const timeoutMs = deps.timeoutMs ?? 30_000;
  return async (): Promise<string | undefined> => {
    if (deps.canPing !== undefined && !deps.canPing()) return undefined;
    const messages = deps.messages();
    if (messages.length === 0) return undefined;
    const controller = new AbortController();
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            controller.abort();
          }, timeoutMs)
        : undefined;
    try {
      let cacheRead: number | undefined;
      for await (const event of deps.provider().stream({
        model: deps.model(),
        system: deps.system(),
        messages,
        tools: deps.tools(),
        toolChoice: "none",
        maxTokens: 1,
        signal: controller.signal,
      })) {
        if (event.type === "error") throw new Error(event.message);
        if (event.type === "done") {
          cacheRead = event.usage?.cacheReadInputTokens;
          break;
        }
      }
      return cacheRead !== undefined ? `; cache-read ${cacheRead} tokens` : "; no cache-read usage reported";
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}

/**
 * Start periodic keep-alive ticks when enabled. Returns `stop()`; no-op
 * when disabled. Injectable `scheduler` supports hermetic fake-timer tests.
 * With `ping` wired, a tick runs one live attempt (overlapping ticks skip,
 * failures notice and continue, `maxPings` caps attempts); without it, a
 * tick emits the legacy no-op notice.
 */
export function formatAnthropicCacheKeepaliveNotice(measureLine?: string): string {
  const base =
    "anthropic cache keep-alive: scheduled no-op ping (stub — no API call; enable breakpoints separately)";
  if (measureLine !== undefined && measureLine.trim() !== "") return `${base}; ${measureLine.trim()}`;
  return base;
}

export function startAnthropicCacheKeepalive(opts: {
  intervalMs?: number;
  onNotice?: (message: string) => void;
  /** Local prefix measure line (ruling 282); never calls the provider. */
  onMeasure?: () => string | undefined;
  /** Live 1-token warming attempt (ruling **1274**); absent = legacy no-op notice. */
  ping?: CacheKeepalivePing;
  /** Cap on live ping attempts; absent = unbounded. Ignored without `ping`. */
  maxPings?: number;
  scheduler?: KeepaliveScheduler;
} = {}): AnthropicCacheKeepaliveStop {
  const intervalMs = opts.intervalMs ?? parseAnthropicCacheKeepaliveMs();
  if (intervalMs === undefined) return () => undefined;
  const scheduler = opts.scheduler ?? defaultScheduler;
  let stopped = false;
  let inFlight = false;
  const pingCap = opts.maxPings !== undefined ? new CacheWarmerCap(opts.maxPings) : undefined;
  const runTick = async (): Promise<void> => {
    if (stopped || inFlight) return;
    if (opts.ping === undefined) {
      opts.onNotice?.(formatAnthropicCacheKeepaliveNotice(opts.onMeasure?.()));
      return;
    }
    if (pingCap !== undefined && !pingCap.tryConsume()) return;
    inFlight = true;
    try {
      const detail = await opts.ping();
      if (stopped || detail === undefined) return;
      opts.onNotice?.(`anthropic cache keep-alive: pinged (1-token re-send)${detail}`);
    } catch (err) {
      if (stopped) return;
      opts.onNotice?.(
        `anthropic cache keep-alive ping failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      inFlight = false;
    }
  };
  const tick = (): void => {
    void runTick();
  };
  const handle = scheduler.setInterval(tick, intervalMs);
  return () => {
    stopped = true;
    scheduler.clearInterval(handle);
  };
}
