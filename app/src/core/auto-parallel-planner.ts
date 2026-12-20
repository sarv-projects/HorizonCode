/**
 * auto-parallel-planner.ts — union-find coupling analyzer for automatic
 * parallel batch planning (`COUPLED_AT = 0.35`).
 *
 * Groups tasks whose normalized target/path sets overlap at or above
 * `COUPLED_AT` (Jaccard similarity) or share any write target into coupled
 * sequential components, while allowing disjoint components to run in parallel.
 */

export const COUPLED_AT = 0.35;

export interface PlannableTask {
  id: string;
  /** Paths or resources read by this task. */
  reads?: readonly string[];
  /** Paths or resources written/mutated by this task. */
  writes?: readonly string[];
}

export interface ParallelPlan {
  /** Independent groups that may execute concurrently; items within a group run sequentially. */
  groups: string[][];
}

function norm(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) {
    if (b.has(x)) inter += 1;
  }
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

function sharesAny(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const x of a) {
    if (b.has(x)) return true;
  }
  return false;
}

/**
 * Partition `tasks` into independent parallel groups using union-find.
 * Two tasks are coupled if:
 *  - one writes a path the other reads or writes (read-write / write-write hazard), OR
 *  - their combined resource sets have Jaccard similarity `>= coupledAt` (default 0.35).
 */
export function planParallelBatches(
  tasks: readonly PlannableTask[],
  coupledAt = COUPLED_AT,
): ParallelPlan {
  const n = tasks.length;
  if (n === 0) return { groups: [] };

  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => {
    let r = x;
    while (parent[r] !== r) r = parent[r]!;
    let cur = x;
    while (parent[cur] !== r) {
      const next = parent[cur]!;
      parent[cur] = r;
      cur = next;
    }
    return r;
  };
  const unite = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const readSets = tasks.map((t) => new Set((t.reads ?? []).map(norm)));
  const writeSets = tasks.map((t) => new Set((t.writes ?? []).map(norm)));
  const allSets = tasks.map((_, i) => new Set([...readSets[i]!, ...writeSets[i]!]));

  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      const hazard =
        sharesAny(writeSets[i]!, writeSets[j]!) ||
        sharesAny(writeSets[i]!, readSets[j]!) ||
        sharesAny(readSets[i]!, writeSets[j]!);
      if (hazard || jaccard(allSets[i]!, allSets[j]!) >= coupledAt) {
        unite(i, j);
      }
    }
  }

  const buckets = new Map<number, string[]>();
  for (let i = 0; i < n; i += 1) {
    const root = find(i);
    const list = buckets.get(root) ?? [];
    list.push(tasks[i]!.id);
    buckets.set(root, list);
  }
  return { groups: [...buckets.values()] };
}
