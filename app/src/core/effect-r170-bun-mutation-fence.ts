/**
 * Reduced P0-3 cross-process fence for ambient Bun write/edit disk mutation.
 *
 * When `HZ_EFFECT_R170_BUN=1` or the EffectHost kernel spine is active
 * (`HZ_EFFECT_HOST_KERNEL` in `1` / `default` / `require`), participating
 * tools acquire a workspace-scoped advisory lock (same `file-lock.ts` machinery
 * as SessionStore admission batch fence, ruling **529**) around open→write→close.
 *
 * Named residuals (honest):
 *   - advisory: only cooperating hzcode writers are serialized;
 *   - NOT the Rust kernel OwnerLog flock (ruling **348** direct effects only);
 *   - MCP / hooks still OPEN unless gated elsewhere;
 *   - change-journal (**1001**), saved-allows SQLite (**1002**), checkpoints
 *     (**1004**), SessionStore open/migrate (**1007**), appendMessage (**1009**),
 *     remaining SessionStore mutators (**1010**), Code Mode KV (**1036**),
 *     repo-map/symbol-graph/cochange cache writers (**1037**), Code Mode MCP
 *     tools-as-files materialize (**1038**), skills/durable-todos/preds/
 *     memory state writers (**1039**), spend-ledger/session-goal/blobs/
 *     transcript/verification (**1040**), onboarding/archive/review-fork/
 *     saved-allows.json/spill (**1041**), and JSONL append / shell-bg spill /
 *     CDP screenshot / session-replay / trust / human-keys / user-config
 *     (**1042**), catalog/oauth-refresh (**1043**), JSONL `.head` /
 *     batch-runner (**1044**), and later ambient writer fences through
 *     **1049** / **1068**–**1070** participate when EffectHost-on; leaf
 *     overwrite pin is **1050**;
 *   - MCP / hooks may still race unless wrapped;
 *   - does NOT close full R170.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import * as path from "node:path";
import {
  LockTimeoutError,
  targetLockPath,
  withFileLock,
  withFileLockSync,
  type LockOptions,
} from "./file-lock";
import { effectHostKernelMutationEnabled } from "./effect-kernel-mutation-route";

/** Stable `targetLockPath` key — OwnerLog-adjacent naming for workspace-wide Bun fence. */
export const BUN_MUTATION_R170_LOCK_TARGET = "bun-mutation-r170";

/**
 * Call-stack / async-continuation reentrancy only (ruling **1004**).
 * Concurrent sibling async tasks do NOT share this store, so they still contend
 * on the real lockfile — unlike a process-global Set that would skip the lock.
 */
const bunFenceAls = new AsyncLocalStorage<ReadonlySet<string>>();

function fenceAlreadyHeld(lockPath: string): boolean {
  return bunFenceAls.getStore()?.has(lockPath) === true;
}

function runWithFenceHeld<T>(lockPath: string, fn: () => T): T {
  const prev = bunFenceAls.getStore();
  const next = new Set(prev ?? []);
  next.add(lockPath);
  return bunFenceAls.run(next, fn);
}

export function effectR170BunMutationFenceEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.HZ_EFFECT_R170_BUN?.trim().toLowerCase();
  if (raw === "0" || raw === "false" || raw === "no" || raw === "off") return false;
  if (raw === "1" || raw === "true" || raw === "yes" || raw === "on") return true;
  return effectHostKernelMutationEnabled(env);
}

export function effectR170BunMutationLockPath(workspace: string): string {
  return targetLockPath(workspace, BUN_MUTATION_R170_LOCK_TARGET);
}

function fenceTimeoutMs(env: Record<string, string | undefined>): number {
  const raw = env.HZ_EFFECT_R170_BUN_TIMEOUT_MS?.trim();
  if (raw) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 10_000;
}

export function effectR170BunFenceLockOptions(
  env: Record<string, string | undefined> = process.env,
): LockOptions {
  return { timeoutMs: fenceTimeoutMs(env) };
}

export function formatEffectR170BunFenceLockTimeout(err: LockTimeoutError): string {
  return (
    `HZ_PRECONDITION_FAILED: bun-mutation-r170 fence: could not acquire workspace Bun mutation lock ` +
    `within ${err.message.includes("within ") ? err.message.split("within ")[1] : "timeout"}` +
    (err.holderPid !== undefined ? ` (held by live pid ${err.holderPid})` : "") +
    `; reduced P0-3 — not full R170 (MCP/hooks barrier OPEN)`
  );
}

/** Workspace-wide Bun mutation fence when enabled; no-op when off. Fails closed on lock timeout. */
export async function withEffectR170BunMutationFence<T>(
  workspace: string,
  fn: () => Promise<T>,
  env: Record<string, string | undefined> = process.env,
): Promise<T> {
  if (!effectR170BunMutationFenceEnabled(env)) return fn();
  const lockPath = effectR170BunMutationLockPath(workspace);
  if (fenceAlreadyHeld(lockPath)) return fn();
  try {
    return await withFileLock(
      lockPath,
      () => runWithFenceHeld(lockPath, fn),
      effectR170BunFenceLockOptions(env),
    );
  } catch (err) {
    if (err instanceof LockTimeoutError) throw new Error(formatEffectR170BunFenceLockTimeout(err));
    throw err;
  }
}

/** Sync twin for journal/compaction paths that cannot await. */
export function withEffectR170BunMutationFenceSync<T>(
  workspace: string,
  fn: () => T,
  env: Record<string, string | undefined> = process.env,
): T {
  if (!effectR170BunMutationFenceEnabled(env)) return fn();
  const lockPath = effectR170BunMutationLockPath(workspace);
  if (fenceAlreadyHeld(lockPath)) return fn();
  try {
    return withFileLockSync(
      lockPath,
      () => runWithFenceHeld(lockPath, fn),
      effectR170BunFenceLockOptions(env),
    );
  } catch (err) {
    if (err instanceof LockTimeoutError) throw new Error(formatEffectR170BunFenceLockTimeout(err));
    throw err;
  }
}

/**
 * Recover `<workspace>` from a path under `.hz/` or legacy `.hzcode/` state.
 * Returns undefined when the file is not under a recognized state tree.
 */
export function workspaceRootFromStatePath(filePath: string): string | undefined {
  const resolved = path.resolve(filePath);
  for (const marker of [`${path.sep}.hz${path.sep}`, `${path.sep}.hzcode${path.sep}`]) {
    const idx = resolved.lastIndexOf(marker);
    if (idx > 0) return resolved.slice(0, idx);
  }
  return undefined;
}

/** Fence a state-file writer when its path maps to a workspace root. */
export function withEffectR170BunMutationFenceSyncForStateFile<T>(
  filePath: string,
  fn: () => T,
  env: Record<string, string | undefined> = process.env,
): T {
  const workspace = workspaceRootFromStatePath(filePath);
  if (!workspace) return fn();
  return withEffectR170BunMutationFenceSync(workspace, fn, env);
}

/** Async twin for JSONL / awaitable state-file writers. */
export async function withEffectR170BunMutationFenceForStateFile<T>(
  filePath: string,
  fn: () => Promise<T>,
  env: Record<string, string | undefined> = process.env,
): Promise<T> {
  const workspace = workspaceRootFromStatePath(filePath);
  if (!workspace) return fn();
  return withEffectR170BunMutationFence(workspace, fn, env);
}

/**
 * Outer workspace R170 Bun fence (when on) + inner per-target file lock for
 * write/edit critical sections.
 */
export async function withBunMutationDiskCriticalSection<T>(
  workspace: string,
  targetPath: string,
  fn: () => Promise<T>,
  env: Record<string, string | undefined> = process.env,
): Promise<T> {
  return withEffectR170BunMutationFence(workspace, () => withFileLock(targetLockPath(workspace, targetPath), fn), env);
}
