/**
 * orphan-hangup.ts — ORPHAN_HANGUP_GRACE_MS (150s), CacheWarmer cap, and
 * SessionModelRestoreFallback for graceful session resume (Pass 39).
 */

/** Grace window (150s) before terminating an orphaned background session after hangup. */
export const ORPHAN_HANGUP_GRACE_MS = 150_000;

/**
 * Caps how many times a background prompt-cache warmer may ping an idle
 * session before stopping automatically so idle sessions never burn tokens indefinitely.
 */
export class CacheWarmerCap {
  private readonly maxPings: number;
  private pings = 0;

  constructor(maxPings = 6) {
    this.maxPings = Math.max(0, Math.floor(maxPings));
  }

  tryConsume(): boolean {
    if (this.pings >= this.maxPings) return false;
    this.pings += 1;
    return true;
  }

  reset(): void {
    this.pings = 0;
  }

  used(): number {
    return this.pings;
  }

  exhausted(): boolean {
    return this.pings >= this.maxPings;
  }
}

export interface ModelRestoreResolution {
  model: string;
  fellBack: boolean;
  notice?: string;
}

/**
 * Resolve a persisted session's model against the currently available catalog.
 * If the saved model was removed or is unavailable, gracefully fall back to
 * `defaultModel` with an explicit notice instead of failing session restore.
 */
export function resolveRestoredSessionModel(
  savedModel: string | null | undefined,
  availableModels: readonly string[],
  defaultModel: string,
): ModelRestoreResolution {
  const trimmed = (savedModel ?? "").trim();
  if (!trimmed) {
    return { model: defaultModel, fellBack: false };
  }
  if (availableModels.includes(trimmed)) {
    return { model: trimmed, fellBack: false };
  }
  return {
    model: defaultModel,
    fellBack: true,
    notice: `Saved session model "${trimmed}" is unavailable; fell back to "${defaultModel}".`,
  };
}
