/**
 * cancel-safe-line-reader.ts — HorizonCode line reader implementation.
 * Cancel-safe line reader for ACP transport streams.
 *
 * Pure NDJSON framing: feed arbitrary chunks, emit ONLY complete
 * `\n`-delimited lines; a partial trailing line is retained and never emitted
 * early (the property that makes a `select!` caller cancel-safe). A 64 MiB cap
 * refuses a peer that never sends newlines. The caller owns the actual stdin /
 * socket and its cancellation — this is the framing seam, not an async reader.
 */

export const MAX_NDJSON_LINE_BYTES = 64 * 1024 * 1024;

export interface LineFramer {
  /** Feed a chunk; returns the complete lines now available (in order). */
  feed(chunk: string): string[];
  /** The retained incomplete trailing line. */
  readonly buffered: string;
  /** End of stream: any retained partial is dropped (never emitted as a line). */
  finish(): string[];
}

export function createLineFramer(maxBytes = MAX_NDJSON_LINE_BYTES): LineFramer {
  let buf = "";
  return {
    feed(chunk: string): string[] {
      const combined = buf + chunk;
      const out: string[] = [];
      let start = 0;
      let nl: number;
      while ((nl = combined.indexOf("\n", start)) !== -1) {
        let line = combined.slice(start, nl);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (Buffer.byteLength(line, "utf8") > maxBytes) {
          buf = "";
          throw new Error(`HZ_PRECONDITION_FAILED: cancel-safe line too large (>${maxBytes} bytes)`);
        }
        if (line !== "") out.push(line);
        start = nl + 1;
      }
      const tail = start === 0 ? combined : combined.slice(start);
      if (Buffer.byteLength(tail, "utf8") > maxBytes) {
        buf = "";
        throw new Error(`HZ_PRECONDITION_FAILED: cancel-safe line too large (>${maxBytes} bytes)`);
      }
      buf = tail;
      return out;
    },
    get buffered(): string {
      return buf;
    },
    finish(): string[] {
      buf = "";
      return [];
    },
  };
}
