/**
 * read-repeat-guard.ts — deterministic content-hash repeat-read notice (3x)
 * and no-op edit hard limit (NOOP_HARD_LIMIT = 3) (Pass 43).
 */

export const REPEAT_READ_THRESHOLD = 3;
export const NOOP_HARD_LIMIT = 3;

/** Fast deterministic 64-bit FNV-1a hex digest for repeat-read detection. */
export function fastContentHash(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

export class ReadRepeatTracker {
  private readonly counts = new Map<string, number>();
  private consecutiveNoOps = 0;

  /**
   * Record a read of `(filePath, rangeKey)` with `content`. Returns a concise
   * repeat-read notice once the exact same unchanged content has been read
   * `REPEAT_READ_THRESHOLD` (3) or more times.
   */
  recordRead(filePath: string, rangeKey: string, content: string): string | null {
    const hash = fastContentHash(content);
    const key = `${filePath}::${rangeKey}::${hash}`;
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);
    if (count >= REPEAT_READ_THRESHOLD) {
      return `[repeat-read notice: ${filePath} (${rangeKey}) has been read ${count} times with identical content (${hash}); avoid redundant re-reads]`;
    }
    return null;
  }

  /**
   * Track consecutive no-op edit attempts; returns true once `NOOP_HARD_LIMIT`
   * is reached so the caller can refuse further identical no-op loops.
   */
  recordNoOpEdit(): { count: number; limitReached: boolean } {
    this.consecutiveNoOps += 1;
    return {
      count: this.consecutiveNoOps,
      limitReached: this.consecutiveNoOps >= NOOP_HARD_LIMIT,
    };
  }

  resetNoOpEdits(): void {
    this.consecutiveNoOps = 0;
  }
}
