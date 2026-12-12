/**
 * EffectHost sandbox atomic write (ruling 283) — temp sibling + rename within sandbox.
 *
 * Mirrors kernel sandbox_atomic_write.rs for LocalKernel effect.execute
 * (rulings 1063/1064 create-path refuse + overwrite leaf pin; 1075 optional
 * caller expectedLeaf/expectedParent like kernel 1065 / Bun 1056 and 1061).
 */

import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { recheckPathInWorkspace, verifyFdInWorkspace } from "./sandbox-fd-verify";
import {
  captureWorkspaceBinding,
  isWorkspaceBindingError,
  refuseWorkspaceIdentityDrift,
} from "./workspace-binding";

async function sameDevice(a: string, b: string): Promise<boolean> {
  const [sa, sb] = await Promise.all([stat(a), stat(b)]);
  return sa.dev === sb.dev;
}

async function syncDirBestEffort(dir: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(dir, "r");
    await handle.sync();
  } catch {
    // best-effort
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export type PathIdentity = { dev: number; ino: number };

export type AtomicWritePins = {
  /** Caller overwrite leaf pin (read-time identity); refuse mismatch before rename. */
  expectedLeaf?: PathIdentity;
  /** Caller parent-dir pin; refuse mismatch before rename. */
  expectedParent?: PathIdentity;
};

async function leafIdentityNofollow(target: string): Promise<PathIdentity | "missing"> {
  try {
    const meta = await lstat(target);
    if (meta.isSymbolicLink()) {
      throw new Error(
        "HZ_PRECONDITION_FAILED: atomic write refuses symlink target (O_NOFOLLOW)",
      );
    }
    if (!meta.isFile()) {
      throw new Error(
        "HZ_PRECONDITION_FAILED: atomic write target requires an existing regular file",
      );
    }
    return { dev: meta.dev, ino: meta.ino };
  } catch (e: unknown) {
    const code = e && typeof e === "object" && "code" in e ? (e as { code: string }).code : "";
    if (code === "ENOENT") return "missing";
    throw e;
  }
}

async function dirIdentityNofollow(dir: string): Promise<PathIdentity> {
  const meta = await lstat(dir);
  if (meta.isSymbolicLink()) {
    throw new Error(
      "HZ_PRECONDITION_FAILED: atomic write parent refuses symlink (O_NOFOLLOW)",
    );
  }
  if (!meta.isDirectory()) {
    throw new Error(
      "HZ_PRECONDITION_FAILED: atomic write parent requires an existing directory",
    );
  }
  return { dev: meta.dev, ino: meta.ino };
}

/** Replace `resolved` with `payload` using atomic rename; both paths must stay inside `sandboxRoot`. */
export async function writeBytesAtomicInSandbox(
  sandboxRoot: string,
  resolved: string,
  payload: Buffer,
  pins?: AtomicWritePins,
): Promise<void> {
  const wsCap = await captureWorkspaceBinding(sandboxRoot);
  if (isWorkspaceBindingError(wsCap)) {
    throw new Error(wsCap.error);
  }
  const wsBinding = wsCap;
  // P0-3/1064 Bun LocalKernel: refuse symlink leaf before resolve/follow.
  try {
    const lexical = await lstat(resolved);
    if (lexical.isSymbolicLink()) {
      throw new Error(
        "HZ_PRECONDITION_FAILED: atomic write refuses symlink target (O_NOFOLLOW)",
      );
    }
  } catch (e: unknown) {
    const code = e && typeof e === "object" && "code" in e ? (e as { code: string }).code : "";
    if (code !== "ENOENT") {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes("HZ_PRECONDITION_FAILED")) throw e instanceof Error ? e : new Error(msg);
      if (code !== undefined && code !== "") throw e;
    }
  }
  const rechecked = recheckPathInWorkspace(sandboxRoot, resolved);
  if (typeof rechecked !== "string") {
    throw new Error(rechecked.refusal);
  }
  resolved = rechecked;
  const parent = path.dirname(resolved);
  const parentCheck = recheckPathInWorkspace(sandboxRoot, parent);
  if (typeof parentCheck !== "string") {
    throw new Error(parentCheck.refusal);
  }
  await mkdir(parent, { recursive: true });
  // P0-3/1024/1064: pin parent + create/overwrite leaf identity across temp→rename.
  const parentIdentity = await dirIdentityNofollow(parent);
  if (pins?.expectedParent !== undefined) {
    if (
      parentIdentity.dev !== pins.expectedParent.dev ||
      parentIdentity.ino !== pins.expectedParent.ino
    ) {
      throw new Error(
        "HZ_PRECONDITION_FAILED: atomic write refused: parent identity does not match caller expectedParent",
      );
    }
  }
  const leafAtEntry = await leafIdentityNofollow(resolved);
  if (pins?.expectedLeaf !== undefined) {
    if (leafAtEntry === "missing") {
      throw new Error(
        "HZ_PRECONDITION_FAILED: atomic write refused: caller expectedLeaf but target is missing",
      );
    }
    if (leafAtEntry.dev !== pins.expectedLeaf.dev || leafAtEntry.ino !== pins.expectedLeaf.ino) {
      throw new Error(
        "HZ_PRECONDITION_FAILED: mutation path identity changed (alias swap between read and write)",
      );
    }
  }
  const createPath = leafAtEntry === "missing";
  const overwriteIdentity = createPath ? undefined : leafAtEntry;
  const base = path.basename(resolved);
  const tmp = path.join(parent, `.${base}.hz-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  const tmpCheck = recheckPathInWorkspace(sandboxRoot, tmp);
  if (typeof tmpCheck !== "string") {
    throw new Error(tmpCheck.refusal);
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const drift = await refuseWorkspaceIdentityDrift(sandboxRoot, wsBinding);
    if (drift !== undefined) {
      throw new Error(drift);
    }
    handle = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    const verified = await verifyFdInWorkspace(handle, sandboxRoot, tmp);
    if ("refusal" in verified) {
      throw new Error(verified.refusal);
    }
    await handle.writeFile(payload);
    await handle.sync();
    await handle.close();
    handle = undefined;
    if (!(await sameDevice(tmp, parent))) {
      await unlink(tmp).catch(() => undefined);
      throw new Error(
        "HZ_PRECONDITION_FAILED: atomic write refused: temp and parent on different devices (cross-device rename)",
      );
    }
    const parentNow = await dirIdentityNofollow(parent);
    if (parentNow.dev !== parentIdentity.dev || parentNow.ino !== parentIdentity.ino) {
      await unlink(tmp).catch(() => undefined);
      throw new Error(
        "HZ_PRECONDITION_FAILED: atomic write refused: parent identity changed before rename",
      );
    }
    const leafNow = await leafIdentityNofollow(resolved);
    if (leafNow !== "missing" && createPath) {
      await unlink(tmp).catch(() => undefined);
      throw new Error(
        "HZ_PRECONDITION_FAILED: atomic write refused: create path will not clobber a raced leaf",
      );
    }
    if (leafNow === "missing" && !createPath) {
      await unlink(tmp).catch(() => undefined);
      throw new Error(
        "HZ_PRECONDITION_FAILED: atomic write refused: overwrite target disappeared before rename",
      );
    }
    if (overwriteIdentity !== undefined && leafNow !== "missing") {
      if (leafNow.dev !== overwriteIdentity.dev || leafNow.ino !== overwriteIdentity.ino) {
        await unlink(tmp).catch(() => undefined);
        throw new Error(
          "HZ_PRECONDITION_FAILED: mutation path identity changed (alias swap between read and write)",
        );
      }
    }
    if (leafNow !== "missing" && !(await sameDevice(tmp, resolved))) {
      await unlink(tmp).catch(() => undefined);
      throw new Error(
        "HZ_PRECONDITION_FAILED: atomic write refused: temp and target on different devices (cross-device rename)",
      );
    }
    const renameTarget = recheckPathInWorkspace(sandboxRoot, resolved, resolved);
    if (typeof renameTarget !== "string") {
      await unlink(tmp).catch(() => undefined);
      throw new Error(renameTarget.refusal);
    }
    await rename(tmp, renameTarget);
    await syncDirBestEffort(parent);
  } catch (err) {
    await handle?.close().catch(() => undefined);
    await unlink(tmp).catch(() => undefined);
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("HZ_PRECONDITION_FAILED")) {
      throw err instanceof Error ? err : new Error(msg);
    }
    throw new Error(`HZ_PRECONDITION_FAILED: atomic write failed: ${msg}`);
  }
}
