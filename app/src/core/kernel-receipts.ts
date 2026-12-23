/**
 * kernel-receipts.ts — event/receipt chain preimages, keyed anchors, stream
 * sanitization, and private chain file persistence helpers.
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { appendJsonl } from "./jsonl-append";
import { receiptPreimageVersioned } from "./receipt-schema";

export function safeUnlink(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    /* the kernel already removed it, or it never existed */
  }
}

export function rereadCapturedStream(bytes: Uint8Array | Buffer): Buffer | undefined {
  const dir = tmpdir();
  const file = path.join(dir, `hz-stream-${process.pid}-${randomUUID()}.bin`);
  try {
    writeFileSync(file, bytes);
    return readFileSync(file);
  } catch {
    return undefined;
  } finally {
    try {
      unlinkSync(file);
    } catch {
      /* already gone */
    }
  }
}

/** A chain's last-record anchor; "corrupt" when present but unreadable. */
export type ChainHead = { seq: number; hash: string } | "corrupt";

/** The fields a record's chain hash — and its anchor digest — covers. */
const EVENT_PREIMAGE_FIELDS = ["id", "seq", "ts", "stream", "type", "actor", "payload", "prevHash"] as const;
const RECEIPT_PREIMAGE_FIELDS = ["id", "seq", "ts", "action", "tool", "argsDigest", "resultDigest", "prevHash"] as const;

/** The canonical preimage of a record, mirroring canon.rs (missing field -> null). */
function preimageOf(record: unknown, fields: readonly string[]): Record<string, unknown> {
  const source = (record ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const field of fields) out[field] = source[field] === undefined ? null : source[field];
  return out;
}

export function eventPreimageOf(record: unknown): Record<string, unknown> {
  return preimageOf(record, EVENT_PREIMAGE_FIELDS);
}

export function receiptPreimageOf(record: unknown): Record<string, unknown> {
  return receiptPreimageVersioned((record ?? {}) as Record<string, unknown>);
}

/**
 * HZ_ANCHOR_KEY: hex key enabling keyed anchors (HMAC-SHA256 over the record
 * preimage). Undefined when unset, empty, or explicitly off/0; a malformed
 * value throws — a configured-but-broken key must never quietly become
 * unkeyed mode.
 */
export function anchorKeyFromEnv(env: Record<string, string | undefined> = process.env): Buffer | undefined {
  const raw = env.HZ_ANCHOR_KEY;
  const hex = typeof raw === "string" ? raw.trim() : "";
  if (hex === "" || hex === "0" || hex.toLowerCase() === "off") return undefined;
  if (hex.length % 2 !== 0 || hex.length < 32 || !/^[0-9a-fA-F]+$/.test(hex)) {
    throw new Error("HZ_ANCHOR_KEY must be an even-length hex string of at least 32 characters");
  }
  return Buffer.from(hex, "hex");
}

/** Mirror the kernel's `AnchorConfig::from_env_or_state_dir`: env override, else `<stateDir>/.anchor.key`. */
export function anchorKeyForStateDir(
  stateDir: string,
  env: Record<string, string | undefined> = process.env,
): Buffer | undefined {
  const envKey = anchorKeyFromEnv(env);
  if (envKey !== undefined) return envKey;
  const raw = env.HZ_ANCHOR_KEY;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "0" || trimmed.toLowerCase() === "off") return undefined;
  }
  const keyPath = path.join(stateDir, ".anchor.key");
  if (!existsSync(keyPath)) return undefined;
  let text: string;
  try {
    text = readFileSync(keyPath, "utf8");
  } catch (err) {
    throw new Error(`cannot read ${keyPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const hex = text.trim();
  if (hex.length % 2 !== 0 || hex.length < 32 || !/^[0-9a-fA-F]+$/.test(hex)) {
    throw new Error(`HZ_PRECONDITION_FAILED: invalid anchor key file ${keyPath}`);
  }
  return Buffer.from(hex, "hex");
}

/** Mirror the kernel's legacy compatibility marker beside a state-dir key. */
export function acceptLegacyAnchorsForStateDir(
  stateDir: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (acceptLegacyAnchorsFromEnv(env)) return true;
  return existsSync(path.join(stateDir, ".anchor.legacy-compat"));
}

/** HZ_ACCEPT_LEGACY_ANCHORS truthiness (1/true yes; 0/false/empty no). */
export function acceptLegacyAnchorsFromEnv(env: Record<string, string | undefined> = process.env): boolean {
  const raw = env.HZ_ACCEPT_LEGACY_ANCHORS;
  const value = typeof raw === "string" ? raw.trim() : "";
  return value !== "" && value !== "0" && value.toLowerCase() !== "false";
}

/**
 * Stream name "session:abc" -> file "session%3Aabc.jsonl".
 *
 * Byte-for-byte the Rust kernel's rule (eventlog.rs::sanitize): reserved bytes
 * and controls become `%XX` (UTF-8 bytes). The fallback must write the same
 * file names the kernel would, or a workspace toggling between trusted and
 * untrusted would split its own event log.
 */
function escapeStreamByte(b: number): string {
  if (
    b === 0x25 ||
    b === 0x3a ||
    b === 0x2f ||
    b === 0x5c ||
    b === 0x3c ||
    b === 0x3e ||
    b === 0x22 ||
    b === 0x7c ||
    b === 0x3f ||
    b === 0x2a ||
    b < 0x20 ||
    b === 0x7f
  ) {
    return `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return String.fromCharCode(b);
}

/** Rust `EventLog::sanitize` — throws with the same messages the kernel uses. */
export function sanitizeStreamName(stream: string): string {
  const s = String(stream ?? "").trim();
  if (s === "") throw new Error("stream must be a non-empty string");
  if (s.includes("..")) throw new Error(`stream name is not allowed: ${stream}`);
  let sanitized = "";
  for (const b of new TextEncoder().encode(s)) sanitized += escapeStreamByte(b);
  if (sanitized.includes("..")) throw new Error(`stream name is not allowed: ${stream}`);
  return sanitized;
}

export function sanitizeStream(stream: string): string {
  try {
    return sanitizeStreamName(stream);
  } catch {
    // LocalKernel fallback: total (never throws on append) — substitute a safe name.
    return "stream";
  }
}

/** Rust stream-name refusal (`eventlog.rs::sanitize`), message-for-message. */
export function streamNameRefusal(stream: string): string | undefined {
  try {
    sanitizeStreamName(typeof stream === "string" ? stream : "");
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * Lease patterns are exact, or a trailing `*` wildcard prefix.
 *
 * Byte-for-byte the Rust kernel's rule (guard.rs::pattern_matches). The fallback
 * must not be more permissive than the kernel, or one approval would mean two
 * different things depending on which transport happened to be running.
 */

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A genuine absence (ENOENT): the only read error that may mean "nothing there". */
export function isFileGone(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

/** Unix modes the fallback enforces on its own files and directories. */
const PRIVATE_FILE_MODE = 0o600;
const PRIVATE_DIR_MODE = 0o700;

/** Post-create chmod 0600, umask-proof; a no-op off unix (mirrors permm.rs). */
export async function privateFile(file: string): Promise<void> {
  if (process.platform === "win32") return;
  try {
    await chmod(file, PRIVATE_FILE_MODE);
  } catch {
    /* best effort, exactly like the Rust kernel's permm helpers */
  }
}

/**
 * Append to a chain file; a failure always names the file. Some runtimes (bun
 * 1.2.x) report "EACCES: permission denied, open" with no path, which left the
 * run-level failure unable to say WHICH store was unwritable. The errno code is
 * preserved.
 */
export async function appendChain(file: string, data: string): Promise<void> {
  try {
    await appendJsonl(file, data);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes(file)) throw err;
    const named = new Error(`${message} '${file}'`) as NodeJS.ErrnoException;
    named.code = (err as NodeJS.ErrnoException | undefined)?.code;
    throw named;
  }
}

/** Post-create chmod 0700, umask-proof; a no-op off unix (mirrors permm.rs). */
export async function privateDir(dir: string): Promise<void> {
  if (process.platform === "win32") return;
  try {
    await chmod(dir, PRIVATE_DIR_MODE);
  } catch {
    /* best effort, exactly like the Rust kernel's permm helpers */
  }
}

/**
 * Size+mtime of a log file, used to notice writes made by another process
 * (two windows, one workspace) so a cached tail can never be trusted blindly.
 */
export function fileStamp(file: string): string | undefined {
  try {
    const stat = statSync(file);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return undefined;
  }
}

/** An explicitly configured kernel binary, trimmed; empty means "not set". */
