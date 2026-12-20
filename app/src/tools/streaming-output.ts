/**
 * streaming-output.ts — bounded streaming tool-output accumulator with
 * 60/25/15 head/elision/tail retention, 512-column line capping, split-CRLF
 * normalization, pre-spill secret scrubbing, and exact `droppedBytes` tracking.
 */

import { maskSecrets } from "../core/compaction";

export const DEFAULT_MAX_OUTPUT_BYTES = 32 * 1024;
export const MAX_OUTPUT_COLUMNS = 512;

export interface BoundedOutputResult {
  text: string;
  totalBytes: number;
  keptBytes: number;
  droppedBytes: number;
  truncated: boolean;
  linesTruncated: number;
}

/** Cap overly wide lines at `maxColumns` (default 512) with an explicit char-count marker. */
export function capLineWidth(line: string, maxColumns = MAX_OUTPUT_COLUMNS): { line: string; clipped: boolean } {
  if (line.length <= maxColumns) return { line, clipped: false };
  const omitted = line.length - maxColumns;
  return {
    line: `${line.slice(0, maxColumns)} ... [${omitted} chars truncated]`,
    clipped: true,
  };
}

/**
 * Format arbitrary tool output within `maxBytes` using a 60% head / 25% tail
 * split (reserving ~15% budget for elision banner & secret-masking overhead).
 * Scrubs secrets via `maskSecrets` BEFORE truncation so partial tokens cannot
 * escape at the cut boundary.
 */
export function formatBoundedOutput(
  raw: string,
  opts: { maxBytes?: number; maxColumns?: number; scrubSecrets?: boolean } = {},
): BoundedOutputResult {
  const maxBytes = Math.max(256, opts.maxBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
  const maxColumns = Math.max(32, opts.maxColumns ?? MAX_OUTPUT_COLUMNS);
  const scrubbed = opts.scrubSecrets === false ? raw : maskSecrets(raw);

  // Normalize CRLF/CR and cap individual line widths
  const normalized = scrubbed.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  let linesTruncated = 0;
  const capped = normalized
    .split("\n")
    .map((l) => {
      const res = capLineWidth(l, maxColumns);
      if (res.clipped) linesTruncated += 1;
      return res.line;
    })
    .join("\n");

  const totalBytes = Buffer.byteLength(capped, "utf8");
  if (totalBytes <= maxBytes) {
    return {
      text: capped,
      totalBytes,
      keptBytes: totalBytes,
      droppedBytes: 0,
      truncated: false,
      linesTruncated,
    };
  }

  // 60% head, 25% tail, 15% elision marker/margin
  const headBudget = Math.max(64, Math.floor(maxBytes * 0.6));
  const tailBudget = Math.max(64, Math.floor(maxBytes * 0.25));

  const buf = Buffer.from(capped, "utf8");
  const headText = buf.subarray(0, headBudget).toString("utf8");
  const tailText = buf.subarray(Math.max(headBudget, buf.length - tailBudget)).toString("utf8");
  const droppedBytes = Math.max(0, totalBytes - headBudget - tailBudget);
  const marker = `\n... [${droppedBytes} bytes elided] ...\n`;
  const text = `${headText}${marker}${tailText}`;

  return {
    text,
    totalBytes,
    keptBytes: Buffer.byteLength(text, "utf8"),
    droppedBytes,
    truncated: true,
    linesTruncated,
  };
}

/**
 * Incremental chunk accumulator handling split `\r\n` boundaries across chunks
 * via `#pendingCarriageReturn`.
 */
export class StreamingOutputBuffer {
  #chunks: string[] = [];
  #pendingCarriageReturn = false;
  #rawBytes = 0;

  push(chunk: string): void {
    if (chunk.length === 0) return;
    this.#rawBytes += Buffer.byteLength(chunk, "utf8");
    let text = chunk;
    if (this.#pendingCarriageReturn) {
      text = `\r${text}`;
      this.#pendingCarriageReturn = false;
    }
    if (text.endsWith("\r")) {
      this.#pendingCarriageReturn = true;
      text = text.slice(0, -1);
    }
    this.#chunks.push(text.replace(/\r\n/g, "\n").replace(/\r/g, "\n"));
  }

  finalize(opts: { maxBytes?: number; maxColumns?: number; scrubSecrets?: boolean } = {}): BoundedOutputResult {
    if (this.#pendingCarriageReturn) {
      this.#chunks.push("\n");
      this.#pendingCarriageReturn = false;
    }
    const res = formatBoundedOutput(this.#chunks.join(""), opts);
    return {
      ...res,
      totalBytes: Math.max(res.totalBytes, this.#rawBytes),
    };
  }
}
