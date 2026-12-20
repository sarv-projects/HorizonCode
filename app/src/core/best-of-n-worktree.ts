/**
 * Best-of-N worktree provision + teardown (extends pool planner in `best-of-n.ts`).
 */

import { spawnSync } from "node:child_process";
import { safeGitEnv, safeGitExecArgs } from "./safe-git";
import * as path from "node:path";
import type { ToolContext } from "../contracts";
import { shellTool } from "../tools/shell";
import type { BestOfNAttempt, BestOfNWorktreeSlot } from "./best-of-n";
import {
  acquireWorktreeLease,
  releaseWorktreeLease,
  resolveWorktreeAcquire,
  siblingWorktreeName,
  type WorktreeLease,
} from "./worktree-pool";
import { safeGitConfigArgs, validateWorktreeName, worktreeRemoveCommand, worktreeResetCommand } from "./worktree";

export type BestOfNWorktreeShellResult = { ok: boolean; output: string };

export type BestOfNWorktreeShell = (command: string) => Promise<BestOfNWorktreeShellResult>;

export type BestOfNWorktreeRaceHooks = {
  shell: BestOfNWorktreeShell;
  /** Repository root used to verify reset/cleanup paths remain inside the worktree pool. */
  repoRoot?: string;
  /** Re-read `git worktree list --porcelain` after each add (live races). */
  refreshPorcelain?: () => string | undefined;
  /** Remove sibling trees created for this race but not selected (default true). */
  cleanupLosers?: boolean;
  /** Reset existing worktree to clean HEAD state before reuse (default true). */
  resetOnReuse?: boolean;
};

export type BestOfNWorktreeProvision = "add" | "reuse";

/**
 * Verify that `targetPath` is a valid sibling pool directory for `repoRoot`
 * (strictly inside the pool parent directory, named `<repoBasename>-<validName>`,
 * and never the repository root itself).
 */
export function isWithinWorktreePool(repoRoot: string, targetPath: string): boolean {
  const resolvedRoot = path.resolve(repoRoot);
  const resolvedTarget = path.resolve(targetPath);
  if (resolvedTarget === resolvedRoot) return false;
  const siblingName = siblingWorktreeName(resolvedRoot, resolvedTarget);
  if (siblingName === undefined) return false;
  return validateWorktreeName(siblingName) === undefined;
}

export function gitWorktreePorcelain(cwd: string): string | undefined {
  const r = spawnSync("git", [...safeGitExecArgs(), "worktree", "list", "--porcelain"], {
    cwd,
    env: safeGitEnv(),
    encoding: "utf8",
  });
  if (r.status !== 0) return undefined;
  return r.stdout ?? "";
}

/** Acquire a worktree lease around slot usage and always release it in `finally`. */
export async function withBestOfNWorktreeLease<T>(
  worktreePath: string,
  fn: (lease: WorktreeLease) => Promise<T> | T,
): Promise<T> {
  const lease = acquireWorktreeLease(worktreePath);
  try {
    return await fn(lease);
  } finally {
    lease.release();
    releaseWorktreeLease(worktreePath);
  }
}

/** Shell via guarded `shell` tool (`workspace-write`, never `danger-full-access`). */
export function createBestOfNWorktreeShellFromCtx(ctx: ToolContext): BestOfNWorktreeShell {
  return async (command: string) => {
    const shell = shellTool;
    if (!shell) return { ok: false, output: "the shell tool is not available" };
    const child = await shell.execute(
      { command },
      { ...ctx, sandboxMode: "workspace-write" as const },
    );
    const output = child.ok
      ? child.output
      : `${child.error ?? "failed"}\n${child.output ?? ""}`.trim();
    return { ok: child.ok, output };
  };
}

export function defaultBestOfNWorktreeHooks(ctx: ToolContext, repoRoot: string): BestOfNWorktreeRaceHooks {
  const resolved = path.resolve(repoRoot);
  return {
    shell: createBestOfNWorktreeShellFromCtx(ctx),
    repoRoot: resolved,
    refreshPorcelain: () => gitWorktreePorcelain(resolved),
    cleanupLosers: true,
  };
}

export type BestOfNPreparedSlot = BestOfNWorktreeSlot & {
  provision?: BestOfNWorktreeProvision;
};

export async function prepareBestOfNWorktreeSlots(
  repoRoot: string,
  slots: readonly BestOfNWorktreeSlot[],
  hooks: BestOfNWorktreeRaceHooks,
  pool: { max?: number; destExists?: (dest: string) => boolean } = {},
): Promise<BestOfNPreparedSlot[]> {
  const prepared: BestOfNPreparedSlot[] = [];
  let porcelain = hooks.refreshPorcelain?.() ?? "";
  for (const slot of slots) {
    let decision = slot.decision;
    if (hooks.refreshPorcelain) {
      const fresh = resolveWorktreeAcquire(repoRoot, slot.name, {
        max: pool.max,
        porcelain,
        destExists: pool.destExists ? pool.destExists(slot.path) : undefined,
      });
      decision = fresh;
    }
    if (decision.kind === "refuse") {
      prepared.push({ ...slot, decision, provision: undefined });
      continue;
    }
    if (decision.kind === "reuse") {
      if (hooks.resetOnReuse !== false && !isWithinWorktreePool(repoRoot, slot.path)) {
        prepared.push({
          ...slot,
          decision: {
            kind: "refuse",
            reason: `refused worktree reset: ${slot.path} is outside the worktree pool for ${path.resolve(repoRoot)}`,
          },
          provision: undefined,
        });
        continue;
      }
      let lease: WorktreeLease;
      try {
        lease = acquireWorktreeLease(slot.path);
      } catch (err) {
        prepared.push({
          ...slot,
          decision: {
            kind: "refuse",
            reason: err instanceof Error ? err.message : `failed to lease worktree ${slot.path}`,
          },
          provision: undefined,
        });
        continue;
      }
      try {
        if (hooks.resetOnReuse !== false) {
          const resetCmd = worktreeResetCommand(slot.path);
          const resetRes = await hooks.shell(resetCmd);
          if (!resetRes.ok) {
            prepared.push({
              ...slot,
              decision: {
                kind: "refuse",
                reason: resetRes.output.trim() || `worktree reset failed for ${slot.path}`,
              },
              provision: undefined,
            });
            continue;
          }
        }
        prepared.push({ ...slot, decision, provision: "reuse" });
      } finally {
        lease.release();
        releaseWorktreeLease(slot.path);
      }
      continue;
    }
    let addLease: WorktreeLease;
    try {
      addLease = acquireWorktreeLease(decision.dest);
    } catch (err) {
      prepared.push({
        ...slot,
        decision: {
          kind: "refuse",
          reason: err instanceof Error ? err.message : `failed to lease worktree ${decision.dest}`,
        },
        provision: undefined,
      });
      continue;
    }
    try {
      const out = await hooks.shell(decision.command);
      if (!out.ok) {
        prepared.push({
          ...slot,
          decision: { kind: "refuse", reason: out.output.trim() || `worktree add failed for ${decision.dest}` },
          provision: undefined,
        });
        continue;
      }
      prepared.push({ ...slot, decision, provision: "add" });
      if (hooks.refreshPorcelain) {
        porcelain = hooks.refreshPorcelain() ?? porcelain;
      }
    } finally {
      addLease.release();
      releaseWorktreeLease(decision.dest);
    }
  }
  return prepared;
}

export async function cleanupBestOfNLoserWorktrees(
  attempts: readonly BestOfNAttempt[],
  winner: BestOfNAttempt | undefined,
  hooks: BestOfNWorktreeRaceHooks,
  provisionBySlot: ReadonlyMap<number, BestOfNWorktreeProvision | undefined>,
  repoRoot?: string,
): Promise<string[]> {
  if (hooks.cleanupLosers === false) return [];
  const notes: string[] = [];
  const winnerSlot = winner?.slot;
  const effectiveRepoRoot = repoRoot ?? hooks.repoRoot;
  for (const attempt of attempts) {
    if (attempt.slot === winnerSlot) continue;
    if (provisionBySlot.get(attempt.slot) !== "add") continue;
    if (attempt.decision.kind === "refuse") continue;
    const dest = attempt.worktreePath;
    const resolvedDest = path.resolve(dest);
    const validName = validateWorktreeName(attempt.worktreeName) === undefined;
    const matchesDecision =
      attempt.decision.kind === "add" && path.resolve(attempt.decision.dest) === resolvedDest;
    const withinPool =
      effectiveRepoRoot !== undefined
        ? isWithinWorktreePool(effectiveRepoRoot, resolvedDest)
        : validName &&
          matchesDecision &&
          path.basename(resolvedDest).endsWith(`-${attempt.worktreeName.trim()}`) &&
          path.basename(resolvedDest).length > attempt.worktreeName.trim().length + 1;
    if (!validName || !matchesDecision || !withinPool) {
      notes.push(`refused loser worktree remove outside pool: ${dest}`);
      continue;
    }
    let lease: WorktreeLease;
    try {
      lease = acquireWorktreeLease(dest);
    } catch (err) {
      notes.push(
        `refused loser worktree remove (leased) ${dest}: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }
    try {
      const out = await hooks.shell(worktreeRemoveCommand(dest));
      if (out.ok) {
        notes.push(`removed loser worktree ${dest}`);
      } else {
        notes.push(`loser worktree remove failed ${dest}: ${out.output.trim()}`);
      }
    } finally {
      lease.release();
      releaseWorktreeLease(dest);
    }
  }
  return notes;
}