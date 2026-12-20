/**
 * git-safety-helpers.ts — 17-lockfile recognition, Kahn topological sort for
 * patch/task ordering, and pure-FS git operation kind detection (Passes 18 & 36).
 */

import { existsSync } from "node:fs";
import path from "node:path";

/** Canonical 17 package/dependency lock files to exclude from naive diff/refactor noise. */
export const LOCK_FILES = new Set<string>([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
  "cargo.lock",
  "poetry.lock",
  "pipfile.lock",
  "uv.lock",
  "gemfile.lock",
  "composer.lock",
  "go.sum",
  "flake.lock",
  "podfile.lock",
  "package.resolved",
  "mix.lock",
  "pubspec.lock",
]);

export function isLockFile(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  return LOCK_FILES.has(base);
}

export interface TopoSortResult<T> {
  order: T[];
  cycle: T[];
}

/**
 * Deterministic Kahn topological sort.
 * Each edge `[before, after]` means `before` must appear before `after`.
 */
export function topoSortKahn<T>(nodes: readonly T[], edges: readonly [T, T][]): TopoSortResult<T> {
  const inDegree = new Map<T, number>();
  const adj = new Map<T, T[]>();
  for (const n of nodes) {
    if (!inDegree.has(n)) {
      inDegree.set(n, 0);
      adj.set(n, []);
    }
  }
  for (const [u, v] of edges) {
    if (!inDegree.has(u)) {
      inDegree.set(u, 0);
      adj.set(u, []);
    }
    if (!inDegree.has(v)) {
      inDegree.set(v, 0);
      adj.set(v, []);
    }
    adj.get(u)!.push(v);
    inDegree.set(v, (inDegree.get(v) ?? 0) + 1);
  }

  const queue: T[] = [];
  for (const [node, deg] of inDegree) {
    if (deg === 0) queue.push(node);
  }

  const order: T[] = [];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    order.push(cur);
    for (const next of adj.get(cur) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }

  const cycle: T[] = [];
  if (order.length < inDegree.size) {
    const placed = new Set(order);
    for (const node of inDegree.keys()) {
      if (!placed.has(node)) cycle.push(node);
    }
  }
  return { order, cycle };
}

export type GitOperationKind =
  | "rebase-merge"
  | "rebase-apply"
  | "merge"
  | "cherry-pick"
  | "revert"
  | "bisect"
  | "none";

/**
 * Pure-FS detection of an in-progress git operation inside `gitDir` (no subprocess).
 */
export function detectGitOperationKind(gitDir: string): GitOperationKind {
  if (existsSync(path.join(gitDir, "rebase-merge"))) return "rebase-merge";
  if (existsSync(path.join(gitDir, "rebase-apply"))) return "rebase-apply";
  if (existsSync(path.join(gitDir, "MERGE_HEAD"))) return "merge";
  if (existsSync(path.join(gitDir, "CHERRY_PICK_HEAD"))) return "cherry-pick";
  if (existsSync(path.join(gitDir, "REVERT_HEAD"))) return "revert";
  if (existsSync(path.join(gitDir, "BISECT_LOG"))) return "bisect";
  return "none";
}
