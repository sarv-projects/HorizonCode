/**
 * sse.ts — a small Server-Sent Events reader for the provider streams.
 *
 * Both Anthropic and OpenAI speak SSE over a chunked response body: blocks are
 * separated by a blank line, `data:` lines carry the payload (possibly split
 * across several lines) and comment lines are ignored. No dependencies.
 *
 * Reads are idle-guarded: a provider that keeps the socket open but stops
 * sending aborts with a typed `ProviderTimeoutError` after the configured
 * silence (HZ_PROVIDER_IDLE_TIMEOUT_MS, default 60s) instead of hanging the
 * turn. A caller that needs no guard passes `idleTimeoutMs: 0`.
 */

import { maskSecrets } from "../compaction";
import { readWithIdleTimeout, resolveIdleTimeoutMs } from "./timeout";

export interface SseMessage {
  /** The `event:` field when the server sent one (Anthropic does). */
  event?: string;
  /** Joined `data:` payload. */
  data: string;
}

export const DEFAULT_SSE_TERMINAL_GRACE_MS = 5_000;

export interface ReadSseOptions {
  /** Longest silence between chunks; default env/60s, 0 disables. */
  idleTimeoutMs?: number;
  /** Optional separate timeout before the first chunk arrives (defaults to idleTimeoutMs). */
  preTtfbTimeoutMs?: number;
  /** Tightened grace timeout after a terminal SSE event (`[DONE]`, `message_stop`, `response.completed`). */
  terminalGraceMs?: number;
  /** Optional caller abort signal (takes strict priority over idle/grace timers). */
  signal?: AbortSignal;
}

function isTerminalSseMessage(msg: SseMessage): boolean {
  if (msg.data.trim() === "[DONE]") return true;
  return (
    msg.event === "message_stop" ||
    msg.event === "response.completed" ||
    msg.event === "response.failed" ||
    msg.event === "response.incomplete"
  );
}

function parseBlock(raw: string): SseMessage | null {
  let event: string | undefined;
  const data: string[] = [];
  for (const line of raw.split("\n")) {
    if (line === "" || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") data.push(value);
    else if (field === "event") event = value;
  }
  if (data.length === 0) return null;
  return { event, data: data.join("\n") };
}

/** Iterate the SSE messages of a response body. */
export async function* readSse(
  body: ReadableStream<Uint8Array>,
  options: ReadSseOptions = {},
): AsyncGenerator<SseMessage, void, unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const idleMs = resolveIdleTimeoutMs(options.idleTimeoutMs);
  const preTtfbMs =
    typeof options.preTtfbTimeoutMs === "number" && Number.isFinite(options.preTtfbTimeoutMs) && options.preTtfbTimeoutMs >= 0
      ? Math.floor(options.preTtfbTimeoutMs)
      : idleMs;
  const terminalGraceMs =
    typeof options.terminalGraceMs === "number" && Number.isFinite(options.terminalGraceMs) && options.terminalGraceMs >= 0
      ? Math.floor(options.terminalGraceMs)
      : idleMs > 0
        ? Math.min(idleMs, DEFAULT_SSE_TERMINAL_GRACE_MS)
        : 0;
  const MAX_SSE_BUFFER_CHARS = 16 * 1024 * 1024;
  let buffer = "";
  let trailingCr = false;
  let sawFirstChunk = false;
  let sawTerminal = false;
  let streamDone = false;
  try {
    for (;;) {
      const activeTimeoutMs = sawTerminal ? terminalGraceMs : sawFirstChunk ? idleMs : preTtfbMs;
      let readRes: { done: boolean; value?: Uint8Array };
      try {
        readRes = await readWithIdleTimeout(reader, activeTimeoutMs, options.signal);
      } catch (err) {
        // If a terminal SSE event was already delivered and the server simply
        // kept the TCP socket open past the grace window, close cleanly.
        if (sawTerminal && !options.signal?.aborted) {
          break;
        }
        throw err;
      }
      const { done, value } = readRes;
      if (done) {
        streamDone = true;
        break;
      }
      sawFirstChunk = true;
      let chunk = decoder.decode(value, { stream: true });
      if (trailingCr) {
        chunk = "\r" + chunk;
        trailingCr = false;
      }
      if (chunk.endsWith("\r")) {
        trailingCr = true;
        chunk = chunk.slice(0, -1);
      }
      buffer += chunk.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      if (buffer.length > MAX_SSE_BUFFER_CHARS) {
        throw new Error(`SSE stream buffer exceeded maximum size (${MAX_SSE_BUFFER_CHARS} chars)`);
      }
      let index = buffer.indexOf("\n\n");
      while (index >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const message = parseBlock(block);
        if (message) {
          if (isTerminalSseMessage(message)) sawTerminal = true;
          yield message;
        }
        index = buffer.indexOf("\n\n");
      }
    }
    let tailChunk = decoder.decode();
    if (trailingCr) tailChunk = "\r" + tailChunk;
    buffer += tailChunk.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    let index = buffer.indexOf("\n\n");
    while (index >= 0) {
      const block = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      const message = parseBlock(block);
      if (message) yield message;
      index = buffer.indexOf("\n\n");
    }
    const tail = parseBlock(buffer);
    if (tail) yield tail;
  } finally {
    if (!streamDone) {
      try {
        void reader.cancel().catch(() => undefined);
      } catch {
        /* stream already cancelled or closed */
      }
    }
    try {
      reader.releaseLock();
    } catch {
      /* the stream is already closed */
    }
  }
}

export function errorText(err: unknown): string {
  return maskSecrets(err instanceof Error ? err.message : String(err));
}

/** Abort shows up in a few shapes depending on where the stream was cut. */
export function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  const name = (err as { name?: unknown } | null)?.name;
  return name === "AbortError" || name === "TimeoutError";
}

export function truncate(text: string, max: number): string {
  const value = typeof text === "string" ? text : "";
  return value.length <= max ? value : value.slice(0, max) + "\u2026";
}
