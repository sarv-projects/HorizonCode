/**
 * session-transfer.ts — bounded, SHA-256-verified session export/import with
 * atomic `setAside` / `restoreAside` rollback (Pass 40).
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { renameWithRetry, rmWithRetry } from "./fs-rename-retry";

/** Hard ceiling for session transfer bundles (2 GiB). */
export const MAX_SESSION_TRANSFER_BYTES = 2 * 1024 * 1024 * 1024;

export interface SessionTransferBundle {
  version: 1;
  sessionId: string;
  createdAt: string;
  sha256: string;
  payload: string;
}

export interface SetAsideHandle {
  targetPath: string;
  asidePath: string | null;
}

export function sha256OfUtf8(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * Move an existing `targetPath` aside to a sibling backup path before replacing
 * it. If `targetPath` does not exist, `asidePath` is `null`.
 */
export async function setAside(targetPath: string): Promise<SetAsideHandle> {
  if (!existsSync(targetPath)) {
    return { targetPath, asidePath: null };
  }
  const suffix = `${Date.now()}-${randomBytes(4).toString("hex")}`;
  const asidePath = `${targetPath}.aside.${suffix}`;
  await renameWithRetry(targetPath, asidePath);
  return { targetPath, asidePath };
}

/**
 * Restore the previously set-aside file back to `targetPath` on failure.
 */
export async function restoreAside(handle: SetAsideHandle): Promise<void> {
  if (!handle.asidePath || !existsSync(handle.asidePath)) return;
  if (existsSync(handle.targetPath)) {
    await rmWithRetry(handle.targetPath, { force: true });
  }
  await renameWithRetry(handle.asidePath, handle.targetPath);
}

/**
 * Clean up the set-aside backup after a replacement succeeds.
 */
export async function discardAside(handle: SetAsideHandle): Promise<void> {
  if (!handle.asidePath || !existsSync(handle.asidePath)) return;
  await rmWithRetry(handle.asidePath, { force: true });
}

/**
 * Export a session payload into a versioned, SHA-256-verified bundle file.
 */
export async function exportSessionBundle(
  sessionId: string,
  payload: string,
  destPath: string,
  opts?: { maxBytes?: number },
): Promise<SessionTransferBundle> {
  const maxBytes = opts?.maxBytes ?? MAX_SESSION_TRANSFER_BYTES;
  const payloadBytes = Buffer.byteLength(payload, "utf8");
  if (payloadBytes > maxBytes) {
    throw new Error(`session export exceeds max size (${payloadBytes} > ${maxBytes} bytes)`);
  }
  const bundle: SessionTransferBundle = {
    version: 1,
    sessionId,
    createdAt: new Date().toISOString(),
    sha256: sha256OfUtf8(payload),
    payload,
  };
  const serialized = JSON.stringify(bundle);
  if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
    throw new Error(`serialized session bundle exceeds max size (${maxBytes} bytes)`);
  }
  await mkdir(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.tmp.${randomBytes(4).toString("hex")}`;
  await writeFile(tmpPath, serialized, "utf8");
  await renameWithRetry(tmpPath, destPath);
  return bundle;
}

/**
 * Read and verify a session bundle file (size cap + version + SHA-256 digest).
 */
export async function readAndVerifySessionBundle(
  bundlePath: string,
  opts?: { maxBytes?: number },
): Promise<SessionTransferBundle> {
  const maxBytes = opts?.maxBytes ?? MAX_SESSION_TRANSFER_BYTES;
  const st = await stat(bundlePath);
  if (st.size > maxBytes) {
    throw new Error(`session bundle exceeds max size (${st.size} > ${maxBytes} bytes)`);
  }
  const raw = await readFile(bundlePath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("session bundle is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("session bundle must be a JSON object");
  }
  const b = parsed as Partial<SessionTransferBundle>;
  if (b.version !== 1 || typeof b.sessionId !== "string" || typeof b.payload !== "string" || typeof b.sha256 !== "string") {
    throw new Error("session bundle missing required fields or unsupported version");
  }
  const actual = sha256OfUtf8(b.payload);
  if (actual !== b.sha256) {
    throw new Error(`session bundle checksum mismatch (expected ${b.sha256}, got ${actual})`);
  }
  return b as SessionTransferBundle;
}

/**
 * Atomically install an imported session payload at `targetPath` using
 * `setAside` / `restoreAside` rollback if the write or post-check fails.
 */
export async function importSessionBundleAtomic(
  bundlePath: string,
  targetPath: string,
  opts?: { maxBytes?: number; afterWrite?: (writtenPath: string) => Promise<void> },
): Promise<SessionTransferBundle> {
  const bundle = await readAndVerifySessionBundle(bundlePath, opts);
  await mkdir(path.dirname(targetPath), { recursive: true });
  const aside = await setAside(targetPath);
  const tmpPath = `${targetPath}.tmp.${randomBytes(4).toString("hex")}`;
  try {
    await writeFile(tmpPath, bundle.payload, "utf8");
    await renameWithRetry(tmpPath, targetPath);
    if (opts?.afterWrite) {
      await opts.afterWrite(targetPath);
    }
    await discardAside(aside);
    return bundle;
  } catch (err) {
    await rmWithRetry(tmpPath, { force: true }).catch(() => undefined);
    await restoreAside(aside).catch(() => undefined);
    throw err;
  }
}
