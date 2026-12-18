/**
 * compaction-breaker.ts — repeated-compaction failure breaker
 * (HorizonCode 3-failure compaction breaker HorizonCode implementation).
 *
 * Pure state machine: after `threshold` consecutive failed compactions, further
 * attempts are refused with a typed reason (prevents compaction thrash that
 * burns context/tokens). A success or reset clears the streak. No IO, no
 * authority — the loop decides how to surface the refusal.
 */

export interface CompactionBreakerOptions {
  threshold?: number;
  reasonLimit?: number;
}

export interface AllowResult {
  allowed: boolean;
  reason?: string;
}

export type CompactionOutcome =
  | "compacted"
  | "already_compacted"
  | "cancelled"
  | "futile"
  | "error";

export type CompactionDisposition =
  | "resume"
  | "silent"
  | "pause_auto_compaction";

export interface CompactionOutcomeDecision {
  outcome: CompactionOutcome;
  disposition: CompactionDisposition;
  pauseAutoCompaction: boolean;
  reason?: string;
}

export interface FutileCompactCheckInput {
  /** Token usage observed or estimated after compaction completed. */
  postCompactTokens: number;
  /** Threshold at or above which auto-compaction would re-trigger. */
  thresholdTokens: number;
  /** Optional pre-compaction token usage for diagnostics. */
  preCompactTokens?: number;
}

/**
 * Returns true when a completed compaction left usage at or above the
 * auto-compaction threshold, meaning another immediate compact would be futile.
 */
export function isFutileCompaction(input: FutileCompactCheckInput): boolean {
  const post = Number.isFinite(input.postCompactTokens) ? Math.max(0, input.postCompactTokens) : 0;
  const threshold = Number.isFinite(input.thresholdTokens) ? Math.max(0, input.thresholdTokens) : 0;
  if (threshold <= 0) return false;
  return post >= threshold;
}

/**
 * Map a compaction outcome onto the loop's recovery taxonomy:
 *  - "compacted" / "already_compacted" -> resume
 *  - "cancelled" -> silent
 *  - "futile" / "error" -> pause_auto_compaction
 */
export function classifyCompactionOutcome(
  outcome: CompactionOutcome,
  reason?: string,
): CompactionOutcomeDecision {
  switch (outcome) {
    case "compacted":
      return {
        outcome,
        disposition: "resume",
        pauseAutoCompaction: false,
        ...(reason !== undefined ? { reason } : {}),
      };
    case "already_compacted":
      return {
        outcome,
        disposition: "resume",
        pauseAutoCompaction: false,
        ...(reason !== undefined ? { reason } : {}),
      };
    case "cancelled":
      return {
        outcome,
        disposition: "silent",
        pauseAutoCompaction: false,
        ...(reason !== undefined ? { reason } : {}),
      };
    case "futile":
      return {
        outcome,
        disposition: "pause_auto_compaction",
        pauseAutoCompaction: true,
        reason: reason ?? "futile compaction: post-compact usage remains at or above threshold",
      };
    case "error":
      return {
        outcome,
        disposition: "pause_auto_compaction",
        pauseAutoCompaction: true,
        reason: reason ?? "compaction error",
      };
  }
}

export class CompactionBreaker {
  private failures = 0;
  private reasonsList: string[] = [];
  private tripped = false;
  private autoCompactPaused = false;
  private pauseReason?: string;
  private lastRecordedOutcome?: CompactionOutcome;
  private readonly threshold: number;
  private readonly reasonLimit: number;

  constructor(opts: CompactionBreakerOptions = {}) {
    this.threshold = Math.max(1, Math.floor(opts.threshold ?? 3));
    this.reasonLimit = Math.max(1, Math.floor(opts.reasonLimit ?? 8));
  }

  allowAttempt(): AllowResult {
    if (this.autoCompactPaused) {
      return {
        allowed: false,
        reason: this.pauseReason ?? "auto-compaction paused after futile or errored compaction",
      };
    }
    if (this.tripped) {
      return { allowed: false, reason: `compaction breaker tripped after ${this.failures} consecutive failures` };
    }
    return { allowed: true };
  }

  recordFailure(reason: string): void {
    this.failures += 1;
    this.reasonsList.push(reason);
    if (this.reasonsList.length > this.reasonLimit) {
      this.reasonsList = this.reasonsList.slice(-this.reasonLimit);
    }
    if (this.failures >= this.threshold) this.tripped = true;
  }

  recordSuccess(): void {
    this.failures = 0;
    this.tripped = false;
    this.autoCompactPaused = false;
    this.pauseReason = undefined;
  }

  /**
   * Apply the compaction outcome taxonomy to this breaker:
   *  - "compacted" clears failure streak & pause state -> resume
   *  - "already_compacted" -> resume (no failure recorded)
   *  - "cancelled" -> silent (no failure recorded)
   *  - "futile" -> pauses auto-compaction immediately so a doomed second compact cannot wedge the session
   *  - "error" -> pauses auto-compaction and records a failure
   */
  recordOutcome(outcome: CompactionOutcome, reason?: string): CompactionOutcomeDecision {
    this.lastRecordedOutcome = outcome;
    const decision = classifyCompactionOutcome(outcome, reason);
    if (outcome === "compacted") {
      this.recordSuccess();
    } else if (outcome === "futile") {
      this.autoCompactPaused = true;
      this.pauseReason = decision.reason;
      this.reasonsList.push(decision.reason ?? "futile compaction");
      if (this.reasonsList.length > this.reasonLimit) {
        this.reasonsList = this.reasonsList.slice(-this.reasonLimit);
      }
    } else if (outcome === "error") {
      this.autoCompactPaused = true;
      this.pauseReason = decision.reason;
      this.recordFailure(decision.reason ?? "compaction error");
    }
    return decision;
  }

  /**
   * Evaluate post-compact usage against the auto-compaction threshold.
   * When post-compact usage remains >= threshold, records "futile" and pauses
   * auto-compaction; otherwise records "compacted" and resumes.
   */
  evaluatePostCompact(input: FutileCompactCheckInput): CompactionOutcomeDecision {
    if (isFutileCompaction(input)) {
      const detail =
        `futile compaction: post-compact usage (${Math.floor(input.postCompactTokens)} tokens) ` +
        `remains >= threshold (${Math.floor(input.thresholdTokens)} tokens)`;
      return this.recordOutcome("futile", detail);
    }
    return this.recordOutcome("compacted");
  }

  isAutoCompactionPaused(): boolean {
    return this.autoCompactPaused;
  }

  resumeAutoCompaction(): void {
    this.autoCompactPaused = false;
    this.pauseReason = undefined;
  }

  lastOutcome(): CompactionOutcome | undefined {
    return this.lastRecordedOutcome;
  }

  reset(): void {
    this.failures = 0;
    this.tripped = false;
    this.autoCompactPaused = false;
    this.pauseReason = undefined;
    this.lastRecordedOutcome = undefined;
    this.reasonsList = [];
  }

  reasons(): readonly string[] {
    return this.reasonsList.slice();
  }

  failureCount(): number {
    return this.failures;
  }
}
