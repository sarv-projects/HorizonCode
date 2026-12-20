/**
 * subagent-concurrency.ts — resizable AbortSignal-aware semaphore and
 * soft-request-budget wind-down policy for subagent & provider concurrency.
 */

export const SOFT_REQUEST_BUDGET_WARN_RATIO = 1.0;
export const SOFT_REQUEST_BUDGET_HARD_RATIO = 1.5;
export const MAX_YIELD_RETRIES = 3;

export type SoftBudgetState = "ok" | "wind_down" | "hard_stop";

/**
 * Evaluate subagent request budget:
 * - `< 1.0×` soft budget -> `"ok"`
 * - `>= 1.0×` and `< 1.5×` -> `"wind_down"` (prompt subagent to synthesize final report)
 * - `>= 1.5×` -> `"hard_stop"` (terminate loop cleanly)
 */
export function evaluateSoftRequestBudget(used: number, softBudget: number): SoftBudgetState {
  if (!(softBudget > 0) || !Number.isFinite(softBudget)) return "ok";
  if (used >= Math.ceil(softBudget * SOFT_REQUEST_BUDGET_HARD_RATIO)) return "hard_stop";
  if (used >= Math.floor(softBudget * SOFT_REQUEST_BUDGET_WARN_RATIO)) return "wind_down";
  return "ok";
}

interface Waiter {
  resolve: () => void;
  reject: (err: unknown) => void;
  cleanup: () => void;
}

/**
 * Resizable, `AbortSignal`-aware async semaphore.
 * Aborted waiters are removed from the queue immediately without leaking permits.
 */
export class AbortableSemaphore {
  private _limit: number;
  private _inFlight = 0;
  private readonly queue: Waiter[] = [];

  constructor(limit: number) {
    if (!Number.isFinite(limit) || limit < 1) {
      throw new RangeError(`AbortableSemaphore limit must be >= 1, got ${limit}`);
    }
    this._limit = Math.floor(limit);
  }

  get limit(): number {
    return this._limit;
  }

  get inFlight(): number {
    return this._inFlight;
  }

  get queued(): number {
    return this.queue.length;
  }

  /** Dynamically adjust concurrency limit and wake queued waiters if capacity grew. */
  resize(newLimit: number): void {
    if (!Number.isFinite(newLimit) || newLimit < 1) {
      throw new RangeError(`AbortableSemaphore limit must be >= 1, got ${newLimit}`);
    }
    this._limit = Math.floor(newLimit);
    this.drain();
  }

  async acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException("Aborted", "AbortError");
    }
    if (this._inFlight < this._limit) {
      this._inFlight += 1;
      return;
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        const idx = this.queue.indexOf(waiter);
        if (idx >= 0) this.queue.splice(idx, 1);
        reject(
          signal?.reason instanceof Error
            ? signal.reason
            : new DOMException("Aborted", "AbortError"),
        );
      };
      const waiter: Waiter = {
        resolve,
        reject,
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(waiter);
    });
  }

  release(): void {
    if (this._inFlight > 0) {
      this._inFlight -= 1;
    }
    this.drain();
  }

  async withPermit<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.acquire(signal);
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  private drain(): void {
    while (this._inFlight < this._limit && this.queue.length > 0) {
      const next = this.queue.shift()!;
      next.cleanup();
      this._inFlight += 1;
      next.resolve();
    }
  }
}
