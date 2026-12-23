/**
 * bounded-stream.ts — Shared abort-safe, idle-timeout-bounded stream reader.
 *
 * Centralizes ReadableStream reader acquisition, per-chunk idle timeouts,
 * AbortSignal cancellation, byte/buffer caps, and guaranteed `reader.cancel()`
 * + `reader.releaseLock()` teardown across provider transports.
 */

import { readWithIdleTimeout, resolveIdleTimeoutMs } from "./timeout";

export const DEFAULT_MAX_LINE_CHARS = 16 * 1024 * 1024;

export interface BoundedStreamOptions {
  /** Per-chunk idle timeout in ms (defaults via `resolveIdleTimeoutMs`). */
  idleTimeoutMs?: number;
  /** Optional AbortSignal to cancel the stream promptly. */
  signal?: AbortSignal;
  /** Optional total byte cap across the entire stream. */
  maxTotalBytes?: number;
  /** Optional label used in cap error messages. */
  label?: string;
}

export interface BoundedLineStreamOptions extends BoundedStreamOptions {
  /** Maximum buffered characters for a single unterminated line (default 16 MiB). */
  maxLineChars?: number;
}

/**
 * Iterate chunks from a `ReadableStream<Uint8Array>` with idle timeout,
 * AbortSignal enforcement, optional total-byte cap, and guaranteed reader
 * cancel + lock release on early break, abort, or error.
 */
export async function* consumeBoundedStream(
  body: ReadableStream<Uint8Array>,
  options: BoundedStreamOptions = {},
): AsyncGenerator<Uint8Array, void, unknown> {
  const reader = body.getReader();
  const idleMs = resolveIdleTimeoutMs(options.idleTimeoutMs);
  const maxBytes = options.maxTotalBytes;
  const label = options.label ?? "provider stream";
  let totalBytes = 0;
  let streamDone = false;

  try {
    for (;;) {
      if (options.signal?.aborted) {
        const reason = options.signal.reason;
        throw reason instanceof Error ? reason : new Error(`${label} aborted`);
      }
      const { done, value } = await readWithIdleTimeout(reader, idleMs, options.signal);
      if (done) {
        streamDone = true;
        break;
      }
      if (value === undefined || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (maxBytes !== undefined && totalBytes > maxBytes) {
        throw new Error(`${label} exceeded max size (${maxBytes} bytes)`);
      }
      yield value;
    }
  } finally {
    if (!streamDone) {
      await reader.cancel().catch(() => {
        /* ignore cancel errors on already-closed or errored streams */
      });
    }
    try {
      reader.releaseLock();
    } catch {
      /* already released */
    }
  }
}

/**
 * Iterate trimmed non-empty lines (e.g. NDJSON) from a bounded stream with a
 * hard per-line buffer cap (default 16 MiB).
 */
export async function* consumeBoundedLines(
  body: ReadableStream<Uint8Array>,
  options: BoundedLineStreamOptions = {},
): AsyncGenerator<string, void, unknown> {
  const decoder = new TextDecoder();
  const maxLineChars = options.maxLineChars ?? DEFAULT_MAX_LINE_CHARS;
  const label = options.label ?? "NDJSON stream";
  let buffer = "";

  for await (const chunk of consumeBoundedStream(body, { ...options, label })) {
    buffer += decoder.decode(chunk, { stream: true });
    buffer = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line !== "") yield line;
      index = buffer.indexOf("\n");
    }
    if (buffer.length > maxLineChars) {
      throw new Error(`${label} line exceeded ${maxLineChars} characters without newline`);
    }
  }

  buffer += decoder.decode();
  const tail = buffer.trim();
  if (tail !== "") yield tail;
}
