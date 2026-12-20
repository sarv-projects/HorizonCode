/**
 * rpm-pacer.ts — Adaptive per-provider RPM learner & pacer.
 *
 * Automatically learns a provider's requests-per-minute (RPM) ceiling from:
 *   1. Response rate-limit headers (`x-ratelimit-limit-requests`,
 *      `x-ratelimit-remaining-requests`, `x-ratelimit-reset-requests`,
 *      `ratelimit-limit`, `ratelimit-remaining`, `retry-after`).
 *   2. Observed HTTP 429 responses via AIMD (multiplicative decrease on 429,
 *      gradual additive recovery after consecutive clean 2xx calls).
 *   3. Optional `HZ_PROVIDER_RPM` env ceiling.
 *
 * Keeps long-running multi-step agent sessions smoothly paced below the
 * provider's actual RPM (e.g. NVIDIA 40 RPM) instead of triggering repeated
 * 429 retry storms.
 */

export interface RpmRouteSnapshot {
  readonly route: string;
  readonly learnedRpm: number | null;
  readonly recentRequests60s: number;
  readonly cooldownUntilMs: number;
  readonly consecutive429s: number;
  readonly consecutiveSuccesses: number;
}

interface RouteState {
  timestamps: number[];
  learnedRpm: number | null;
  cooldownUntilMs: number;
  consecutive429s: number;
  consecutiveSuccesses: number;
  lastHeaderRemaining: number | null;
}

const WINDOW_MS = 60_000;
const MIN_LEARNED_RPM = 4;
const SAFETY_HEADROOM = 0.9; // target 90% of learned ceiling to avoid edge 429s

function parsePositiveNumber(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseNonNegativeNumber(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function parseResetDurationMs(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  if (s === "") return null;
  // Formats like "1.5s", "500ms", "1m30s", or plain seconds "12"
  let totalMs = 0;
  const tokenRe = /(\d+(?:\.\d+)?)\s*(ms|s|m|h)?/g;
  let matched = false;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(s)) !== null) {
    const val = Number(m[1]);
    if (!Number.isFinite(val)) continue;
    matched = true;
    const unit = m[2] ?? "s";
    if (unit === "ms") totalMs += val;
    else if (unit === "s") totalMs += val * 1000;
    else if (unit === "m") totalMs += val * 60_000;
    else if (unit === "h") totalMs += val * 3_600_000;
  }
  return matched && totalMs > 0 ? Math.min(totalMs, 120_000) : null;
}

export function routeKeyForUrl(url: string, explicitRoute?: string): string {
  if (explicitRoute && explicitRoute.trim() !== "") return explicitRoute.trim().toLowerCase();
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return "default";
  }
}

export class AdaptiveRpmPacer {
  private readonly routes = new Map<string, RouteState>();

  private stateFor(route: string): RouteState {
    let st = this.routes.get(route);
    if (!st) {
      const envRpm = parsePositiveNumber(process.env.HZ_PROVIDER_RPM);
      st = {
        timestamps: [],
        learnedRpm: envRpm,
        cooldownUntilMs: 0,
        consecutive429s: 0,
        consecutiveSuccesses: 0,
        lastHeaderRemaining: null,
      };
      this.routes.set(route, st);
    }
    return st;
  }

  private prune(st: RouteState, now: number): void {
    const cutoff = now - WINDOW_MS;
    while (st.timestamps.length > 0 && st.timestamps[0]! < cutoff) {
      st.timestamps.shift();
    }
  }

  /** Compute how many ms to wait before sending the next request on `route`. */
  computeWaitMs(route: string, now = Date.now()): number {
    const st = this.stateFor(route);
    this.prune(st, now);

    let waitMs = 0;
    if (st.cooldownUntilMs > now) {
      waitMs = Math.max(waitMs, st.cooldownUntilMs - now);
    }

    if (st.learnedRpm !== null && st.learnedRpm > 0) {
      const effectiveCap = Math.max(MIN_LEARNED_RPM, Math.floor(st.learnedRpm * SAFETY_HEADROOM));
      // 1. Sliding window cap: if we already hit effectiveCap in the last 60s, wait until oldest expires
      if (st.timestamps.length >= effectiveCap) {
        const oldest = st.timestamps[0]!;
        const untilExpire = oldest + WINDOW_MS - now + 50;
        if (untilExpire > 0) waitMs = Math.max(waitMs, untilExpire);
      }
      // 2. Smooth spacing when we have observed 429s or are above 50% of the window budget
      if (st.timestamps.length > 0 && (st.consecutive429s > 0 || st.timestamps.length >= Math.floor(effectiveCap * 0.5))) {
        const minSpacingMs = Math.ceil(WINDOW_MS / effectiveCap);
        const sinceLast = now - st.timestamps[st.timestamps.length - 1]!;
        if (sinceLast < minSpacingMs) {
          waitMs = Math.max(waitMs, minSpacingMs - sinceLast);
        }
      }
    }

    return Math.min(waitMs, 60_000);
  }

  /** Wait if needed and record the outgoing request timestamp. */
  async acquire(route: string, signal?: AbortSignal): Promise<number> {
    const waitMs = this.computeWaitMs(route);
    if (waitMs > 0) {
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
          return;
        }
        const onAbort = (): void => {
          clearTimeout(timer);
          reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, waitMs);
        (timer as { unref?: () => void }).unref?.();
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    const now = Date.now();
    const st = this.stateFor(route);
    this.prune(st, now);
    st.timestamps.push(now);
    return waitMs;
  }

  /** Learn from a response's status and rate-limit headers. */
  observeResponse(route: string, status: number, headers?: Headers | null, now = Date.now()): void {
    const st = this.stateFor(route);
    this.prune(st, now);

    if (headers) {
      const limitHeader =
        parsePositiveNumber(headers.get("x-ratelimit-limit-requests")) ??
        parsePositiveNumber(headers.get("ratelimit-limit")) ??
        parsePositiveNumber(headers.get("x-ratelimit-limit"));
      if (limitHeader !== null) {
        st.learnedRpm = st.learnedRpm === null ? limitHeader : Math.min(st.learnedRpm, limitHeader);
      }
      const remHeader =
        parseNonNegativeNumber(headers.get("x-ratelimit-remaining-requests")) ??
        parseNonNegativeNumber(headers.get("ratelimit-remaining"));
      if (remHeader !== null) {
        st.lastHeaderRemaining = remHeader;
        if (remHeader === 0) {
          const resetMs =
            parseResetDurationMs(headers.get("x-ratelimit-reset-requests")) ??
            parseResetDurationMs(headers.get("ratelimit-reset")) ??
            2_000;
          st.cooldownUntilMs = Math.max(st.cooldownUntilMs, now + resetMs);
        }
      }
    }

    if (status === 429) {
      st.consecutive429s += 1;
      st.consecutiveSuccesses = 0;
      const observed = Math.max(MIN_LEARNED_RPM, st.timestamps.length);
      if (st.learnedRpm === null) {
        // First 429 teaches us the ceiling: conservatively drop below observed burst rate
        st.learnedRpm = Math.max(MIN_LEARNED_RPM, Math.floor(observed * 0.75));
      } else {
        // Multiplicative decrease on repeated 429s
        st.learnedRpm = Math.max(MIN_LEARNED_RPM, Math.floor(Math.min(st.learnedRpm, observed) * 0.75));
      }
      const retryAfterMs = headers ? parseResetDurationMs(headers.get("retry-after")) : null;
      const cooldown = retryAfterMs ?? Math.min(30_000, 2_000 * st.consecutive429s);
      st.cooldownUntilMs = Math.max(st.cooldownUntilMs, now + cooldown);
    } else if (status >= 200 && status < 300) {
      st.consecutive429s = 0;
      st.consecutiveSuccesses += 1;
      // Gentle additive recovery after 15 consecutive clean requests
      if (st.learnedRpm !== null && st.consecutiveSuccesses >= 15) {
        st.learnedRpm += 1;
        st.consecutiveSuccesses = 0;
      }
    }
  }

  /** Suggest a safe max parallel tool/subagent turn burst based on learned RPM. */
  recommendedBatchCap(route: string): number {
    const st = this.routes.get(route);
    if (!st || st.learnedRpm === null) return 8;
    if (st.learnedRpm <= 10) return 1;
    if (st.learnedRpm <= 25) return 2;
    if (st.learnedRpm <= 45) return 4;
    return 8;
  }

  snapshot(route: string, now = Date.now()): RpmRouteSnapshot {
    const st = this.stateFor(route);
    this.prune(st, now);
    return {
      route,
      learnedRpm: st.learnedRpm,
      recentRequests60s: st.timestamps.length,
      cooldownUntilMs: st.cooldownUntilMs,
      consecutive429s: st.consecutive429s,
      consecutiveSuccesses: st.consecutiveSuccesses,
    };
  }

  clear(): void {
    this.routes.clear();
  }
}

export const sharedRpmPacer = new AdaptiveRpmPacer();
