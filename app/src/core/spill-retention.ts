/**
 * spill-retention.ts — 7-day spill directory retention sweeper & UTF-8-safe
 * head+tail output slicer.
 *
 * Adapted from OpenCode's `packages/core/src/tool-output.ts` (MIT).
 *
 * Prevents `.hz/state/spills/` from growing unbounded across long-horizon
 * sessions, and guarantees byte-capped head+tail truncation never slices a
 * multi-byte UTF-8 character in half.
 */

import { isUtf8 } from "node:buffer";
import * as fs from "node:fs";
import * as path from "node:path";

export const DEFAULT_SPILL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export interface SweepSpillResult {
  readonly scanned: number;
  readonly removed: number;
  readonly kept: number;
}

/**
 * Deletes spill files older than `maxAgeMs` (default 7 days) inside `spillDir`.
 * Only removes regular `.txt` files matching spill/tool-output naming patterns
 * so unrelated user files are never touched.
 */
export function sweepSpillDirectory(
  spillDir: string,
  opts: { maxAgeMs?: number; nowMs?: number } = {},
): SweepSpillResult {
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_SPILL_RETENTION_MS;
  const nowMs = opts.nowMs ?? Date.now();
  let entries: string[];
  try {
    entries = fs.readdirSync(spillDir);
  } catch {
    return { scanned: 0, removed: 0, kept: 0 };
  }

  let scanned = 0;
  let removed = 0;
  let kept = 0;

  for (const name of entries) {
    if (!/^(?:[0-9a-f]{64}|tool_[0-9a-f]{12,})\.txt$/i.test(name)) continue;
    scanned += 1;
    const full = path.join(spillDir, name);
    try {
      const stat = fs.lstatSync(full);
      if (!stat.isFile()) {
        kept += 1;
        continue;
      }
      if (nowMs - stat.mtimeMs > maxAgeMs) {
        fs.unlinkSync(full);
        removed += 1;
      } else {
        kept += 1;
      }
    } catch {
      kept += 1;
    }
  }

  return { scanned, removed, kept };
}

/**
 * Finds a multi-byte UTF-8 character crossing byte offset `cut`.
 * Returns `{ start, end }` if `cut` lands inside a valid multi-byte sequence,
 * or `undefined` if `cut` is already on a character boundary.
 */
export function splitUtf8Character(
  bytes: Buffer,
  cut: number,
): { start: number; end: number } | undefined {
  if (cut <= 0 || cut >= bytes.length) return undefined;
  for (let start = cut - 1; start >= Math.max(0, cut - 3); start -= 1) {
    const lead = bytes[start]!;
    if ((lead & 0xc0) === 0x80) continue;
    if (lead < 0xc2 || lead > 0xf4) return undefined;
    const end = start + (lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4);
    if (end <= cut || end > bytes.length) return undefined;
    return isUtf8(bytes.subarray(start, end)) ? { start, end } : undefined;
  }
  return undefined;
}

export function formatByteSize(bytes: number): string {
  const kb = bytes / 1024;
  if (kb < 1) return bytes === 1 ? "1 byte" : `${bytes} bytes`;
  return kb > 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${Math.round(kb)} KB`;
}

export interface HeadTailSlice {
  readonly head: string;
  readonly tail: string;
  readonly truncated: boolean;
  readonly cutBytes: number;
  readonly totalBytes: number;
}

/**
 * Slices UTF-8 `text` into head + tail segments fitting within `maxBytes`
 * without ever splitting a multi-byte UTF-8 character.
 */
export function sliceHeadAndTailUtf8(text: string, maxBytes: number): HeadTailSlice {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) {
    return { head: text, tail: "", truncated: false, cutBytes: 0, totalBytes: bytes.length };
  }
  const budget = Math.max(8, Math.floor(maxBytes));
  let headEnd = Math.ceil(budget / 2);
  let tailStart = Math.max(headEnd, bytes.length - Math.floor(budget / 2));

  const headSplit = splitUtf8Character(bytes, headEnd);
  if (headSplit) headEnd = headSplit.start;

  const tailSplit = splitUtf8Character(bytes, tailStart);
  if (tailSplit) tailStart = tailSplit.end;

  const headBuf = bytes.subarray(0, headEnd);
  const tailBuf = bytes.subarray(tailStart);
  const cutBytes = Math.max(0, bytes.length - headBuf.length - tailBuf.length);

  return {
    head: headBuf.toString("utf8"),
    tail: tailBuf.toString("utf8"),
    truncated: true,
    cutBytes,
    totalBytes: bytes.length,
  };
}
