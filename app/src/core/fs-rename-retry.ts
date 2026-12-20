/**
 * fs-rename-retry.ts — Windows Defender / AV transient EPERM/EACCES/EBUSY
 * retry wrappers for atomic file renames and cleanups (Pass 42).
 */

import { rename, rm } from "node:fs/promises";

const TRANSIENT_FS_CODES = new Set(["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"]);

export interface FsRetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  renameFn?: (from: string, to: string) => Promise<void>;
  rmFn?: (target: string, opts?: { recursive?: boolean; force?: boolean }) => Promise<void>;
  sleepFn?: (ms: number) => Promise<void>;
}

function isTransientFsError(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code;
  return typeof code === "string" && TRANSIENT_FS_CODES.has(code);
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function renameWithRetry(
  from: string,
  to: string,
  opts?: FsRetryOptions,
): Promise<void> {
  const maxAttempts = Math.max(1, opts?.maxAttempts ?? 5);
  const baseDelayMs = Math.max(1, opts?.baseDelayMs ?? 25);
  const doRename = opts?.renameFn ?? ((a, b) => rename(a, b));
  const sleep = opts?.sleepFn ?? defaultSleep;

  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await doRename(from, to);
      return;
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts || !isTransientFsError(err)) throw err;
      await sleep(baseDelayMs * attempt);
    }
  }
  throw lastErr;
}

export async function rmWithRetry(
  target: string,
  opts?: FsRetryOptions & { recursive?: boolean; force?: boolean },
): Promise<void> {
  const maxAttempts = Math.max(1, opts?.maxAttempts ?? 5);
  const baseDelayMs = Math.max(1, opts?.baseDelayMs ?? 25);
  const doRm = opts?.rmFn ?? ((p, o) => rm(p, o));
  const sleep = opts?.sleepFn ?? defaultSleep;

  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await doRm(target, { recursive: opts?.recursive ?? true, force: opts?.force ?? true });
      return;
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts || !isTransientFsError(err)) throw err;
      await sleep(baseDelayMs * attempt);
    }
  }
  throw lastErr;
}
