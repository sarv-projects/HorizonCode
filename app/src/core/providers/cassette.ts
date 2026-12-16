/**
 * cassette.ts — Provider-level record/replay (ruling **1276**).
 *
 * HorizonCode's http-recorder cassettes reduced to HZ's normalized seam: wrap
 * any `Provider`, record each `stream()` call's sanitized request plus the
 * events it yielded, and replay a saved cassette later with no provider at
 * all (hermetic tests, eval fixtures, regression pinning of wire shapes).
 *
 * Pins:
 *  - Requests are sanitized to wire fields (`signal`/`liveSteering` dropped);
 *    recording is verbatim otherwise — a cassette can contain conversation
 *    content, so treat serialized cassettes as sensitive local artifacts.
 *  - The player consumes entries in order. With `verifyRequests`, a request
 *    that does not deep-equal the recorded one fails the turn with an error
 *    event instead of playing the wrong recording.
 *  - Exhaustion is an error event (never an invented turn); an aborted
 *    signal consumes nothing (mirrors `scripted.ts`).
 *  - No file I/O here: callers serialize with `serializeCassette` and store.
 */

import type { ChatMsg, Provider, ProviderEvent, ProviderRequest, ToolSpec } from "../../contracts";

/** Wire-shaped request as stored in a cassette (no signal, no callbacks). */
export interface CassetteRequest {
  model: string;
  system: string;
  messages: ChatMsg[];
  tools: ToolSpec[];
  toolChoice?: ProviderRequest["toolChoice"];
  maxTokens?: number;
  reasoningEffort?: string;
}

export interface CassetteEntry {
  request: CassetteRequest;
  events: ProviderEvent[];
}

export interface Cassette {
  version: 1;
  entries: CassetteEntry[];
}

export interface CassetteRecorder extends Provider {
  /** The recording so far (deep-copied; safe to serialize or mutate). */
  cassette(): Cassette;
}

export interface CassettePlayer extends Provider {
  /** Entries consumed so far. */
  consumed(): number;
}

/** Strip a live request to its citable wire fields (deep-copied via JSON). */
export function sanitizeCassetteRequest(req: ProviderRequest): CassetteRequest {
  const out: CassetteRequest = {
    model: req.model,
    system: req.system,
    messages: req.messages,
    tools: req.tools,
  };
  if (req.toolChoice !== undefined) out.toolChoice = req.toolChoice;
  if (req.maxTokens !== undefined) out.maxTokens = req.maxTokens;
  if (req.reasoningEffort !== undefined) out.reasoningEffort = req.reasoningEffort;
  return JSON.parse(JSON.stringify(out)) as CassetteRequest;
}

function cloneEvents(events: readonly ProviderEvent[]): ProviderEvent[] {
  return JSON.parse(JSON.stringify(events)) as ProviderEvent[];
}

/**
 * Wrap `inner`, recording every call. Events pass through unchanged; the
 * entry lands when the stream finishes (including early consumer break,
 * via `finally`, with the events seen so far).
 */
export function createCassetteRecorder(inner: Provider): CassetteRecorder {
  const entries: CassetteEntry[] = [];
  return {
    name: inner.name,
    liveSteering: inner.liveSteering,
    capabilities: inner.capabilities,
    async *stream(req: ProviderRequest): AsyncIterable<ProviderEvent> {
      const request = sanitizeCassetteRequest(req);
      const events: ProviderEvent[] = [];
      try {
        for await (const event of inner.stream(req)) {
          events.push(event);
          yield event;
        }
      } finally {
        entries.push({ request, events: cloneEvents(events) });
      }
    },
    cassette(): Cassette {
      return JSON.parse(
        JSON.stringify({ version: 1, entries }),
      ) as Cassette;
    },
  };
}

function requestsEqual(a: CassetteRequest, b: CassetteRequest): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Replay a cassette as a provider. See module header for the pins. */
export function createCassettePlayer(
  cassette: Cassette,
  opts: { verifyRequests?: boolean; name?: string } = {},
): CassettePlayer {
  // Defensive copy: later mutation of the caller's cassette cannot change playback.
  const entries: CassetteEntry[] = JSON.parse(
    JSON.stringify(cassette.entries ?? []),
  ) as CassetteEntry[];
  let index = 0;
  return {
    name: opts.name !== undefined && opts.name !== "" ? opts.name : "cassette",
    async *stream(req: ProviderRequest): AsyncIterable<ProviderEvent> {
      if (req?.signal?.aborted) {
        yield { type: "done", stopReason: "abort" };
        return;
      }
      const entry = entries[index];
      if (entry === undefined) {
        yield {
          type: "error",
          message: `cassette exhausted: no recorded entry for call ${index + 1} (model ${req?.model ?? "?"})`,
        };
        return;
      }
      index += 1;
      if (opts.verifyRequests === true) {
        const actual = sanitizeCassetteRequest(req);
        if (!requestsEqual(actual, entry.request)) {
          yield {
            type: "error",
            message:
              `cassette request mismatch at entry ${index}: ` +
              `recorded model=${entry.request.model} messages=${entry.request.messages.length}, ` +
              `actual model=${actual.model} messages=${actual.messages.length}`,
          };
          return;
        }
      }
      for (const event of entry.events) yield event;
    },
    consumed(): number {
      return index;
    },
  };
}

/** Serialize a cassette to its on-disk JSON form (pretty, stable key order). */
export function serializeCassette(cassette: Cassette): string {
  return JSON.stringify({ version: 1, entries: cassette.entries }, null, 2) + "\n";
}

/** Parse + validate a cassette; refuses unknown versions and malformed shapes. */
export function parseCassette(json: string): Cassette {
  const parsed: unknown = JSON.parse(json);
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("cassette: top level must be an object");
  }
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1) {
    throw new Error(`cassette: unsupported version ${JSON.stringify(record.version)} (expected 1)`);
  }
  if (!Array.isArray(record.entries)) {
    throw new Error("cassette: entries must be an array");
  }
  for (const [i, entry] of record.entries.entries()) {
    const e = entry as Record<string, unknown> | null;
    if (
      typeof e !== "object" ||
      e === null ||
      typeof e.request !== "object" ||
      e.request === null ||
      !Array.isArray(e.events)
    ) {
      throw new Error(`cassette: entry ${i + 1} must have request and events[]`);
    }
  }
  return parsed as Cassette;
}
