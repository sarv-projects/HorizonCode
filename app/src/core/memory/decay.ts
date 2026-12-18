/**
 * decay.ts -- store-day recency decay and bounded usage boost (plan Task 22 + Track D).
 * Pure ranking helpers. No clock read inside; timestamps and store-day counts are injected.
 */

export const MEMORY_RECALL_HALF_LIFE_DAYS = 30;
export const USAGE_BOOST_MAX = 0.1;
export const USAGE_BOOST_SATURATION_ACCESSES = 50;
export const PINNED_SCORE_CAP = 1.0;

const DAY_MS = 86_400_000;

/** Format an epoch timestamp in ms as a UTC calendar day (`YYYY-MM-DD`). */
export function utcDayFromMs(ms: number): string {
  const safe = Number.isFinite(ms) ? ms : 0;
  return new Date(safe).toISOString().slice(0, 10);
}

/**
 * Backward-compatible wall-clock exponential decay helper.
 * Prefer `activeStoreDayDecay` for store-day-clocked recall so dormant projects
 * do not decay on idle calendar time.
 */
export function storeDayDecay(
  score: number,
  storedAtMs: number,
  nowMs: number,
  halfLifeDays = MEMORY_RECALL_HALF_LIFE_DAYS,
): number {
  if (!Number.isFinite(score) || score < 0) return 0;
  if (!Number.isFinite(storedAtMs) || !Number.isFinite(nowMs)) return 0;
  if (!Number.isFinite(halfLifeDays) || halfLifeDays <= 0) return 0;
  const ageDays = Math.max(0, (nowMs - storedAtMs) / DAY_MS);
  return score * 0.5 ** (ageDays / halfLifeDays);
}

/**
 * True active store-day exponential decay.
 * `activeStoreDaysElapsed` is the count of distinct non-hook UTC store-days
 * recorded strictly after the memory's store day.
 */
export function activeStoreDayDecay(
  score: number,
  activeStoreDaysElapsed: number,
  halfLifeDays = MEMORY_RECALL_HALF_LIFE_DAYS,
): number {
  if (!Number.isFinite(score) || score < 0) return 0;
  if (!Number.isFinite(activeStoreDaysElapsed)) return 0;
  if (!Number.isFinite(halfLifeDays) || halfLifeDays <= 0) return 0;
  const days = Math.max(0, activeStoreDaysElapsed);
  return score * 0.5 ** (days / halfLifeDays);
}

/**
 * Bounded usage boost: adds at most `USAGE_BOOST_MAX` (0.1), saturating at
 * `USAGE_BOOST_SATURATION_ACCESSES` (50) accesses and fading on the same
 * active store-day clock.
 */
export function usageBoost(
  accessCount: number,
  ageStoreDays: number,
  halfLifeDays = MEMORY_RECALL_HALF_LIFE_DAYS,
): number {
  if (!Number.isFinite(accessCount) || accessCount <= 0) return 0;
  if (!Number.isFinite(ageStoreDays)) return 0;
  if (!Number.isFinite(halfLifeDays) || halfLifeDays <= 0) return 0;
  const saturation = Math.min(1, accessCount / USAGE_BOOST_SATURATION_ACCESSES);
  const days = Math.max(0, ageStoreDays);
  return USAGE_BOOST_MAX * saturation * 0.5 ** (days / halfLifeDays);
}

/**
 * Combine a base score with `usageBoost`, capping at `PINNED_SCORE_CAP` (1.0)
 * so boosted non-pinned memories never outrank pinned memories.
 */
export function applyUsageBoost(
  baseScore: number,
  accessCount: number,
  ageStoreDays: number,
  opts?: { pinned?: boolean; halfLifeDays?: number },
): number {
  if (!Number.isFinite(baseScore) || baseScore < 0) return 0;
  if (opts?.pinned) return Math.min(PINNED_SCORE_CAP, baseScore);
  const boost = usageBoost(accessCount, ageStoreDays, opts?.halfLifeDays);
  return Math.min(PINNED_SCORE_CAP, baseScore + boost);
}
