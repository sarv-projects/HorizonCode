/**
 * model-fallback.ts — cross-model fallback chain (ruling **1284**).
 *
 * HorizonCode/litellm `fallbacks` reduced to HZ's Provider seam: try targets in
 * order; a target that fails BEFORE emitting any text/tool_call/thinking
 * event (error event or thrown stream) hand the SAME request to the next
 * model, announced with a `notice` event. Once meaningful output has been
 * emitted a failure is surfaced verbatim — falling back there would
 * duplicate output or tool calls. When every target fails pre-output, the
 * LAST target's error surfaces (earlier ones collapse into the notices).
 *
 * Wiring (`providers/index.ts`): `HZ_FALLBACK_MODELS=a,b` appends same-
 * provider model fallbacks after the configured primary model. Cross-
 * provider chains are out of scope for this reduced form.
 */

import type { Provider, ProviderEvent, ProviderRequest } from "../../contracts";

export interface ModelFallbackTarget {
  provider: Provider;
  model: string;
}

export interface ModelFallbackInfo {
  fromModel: string;
  toModel: string;
  /** Failure message that triggered the fallback. */
  message: string;
}

export interface ModelFallbackEntry {
  /** Cross-provider id when the entry was `provider:model`; absent = same provider. */
  provider?: string;
  model: string;
  /** Per-entry base URL override from a `model@https://…` suffix (ruling **1287**). */
  baseUrl?: string;
}

const FALLBACK_PROVIDER_RE = /^[a-z][a-z0-9-]*$/;

/**
 * Parse fallback entries (ruling **1285**): each comma entry is either
 * `model` (same provider as primary) or `provider:model` (split on the FIRST
 * colon; provider must be a bare lowercase id — anything else is treated as
 * a same-provider model id). Trim/drop-empty/dedupe by (provider, model).
 */
export function parseModelFallbackEntries(raw: string | undefined): ModelFallbackEntry[] {
  if (raw === undefined) return [];
  const out: ModelFallbackEntry[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    let entry = part.trim();
    if (entry === "") continue;
    // Optional `@https://…` baseUrl suffix FIRST (ruling **1287**): its colon
    // must not be mistaken for the provider separator. A non-URL @ suffix
    // stays part of the model id.
    let baseUrl: string | undefined;
    const atHttp = Math.max(entry.lastIndexOf("@http://"), entry.lastIndexOf("@https://"));
    if (atHttp > 0) {
      const suffix = entry.slice(atHttp + 1);
      if (!/\s/.test(suffix)) {
        baseUrl = suffix;
        entry = entry.slice(0, atHttp);
      }
    }
    const colon = entry.indexOf(":");
    let parsed: ModelFallbackEntry;
    if (colon >= 0) {
      // `provider:model` form: a malformed provider part drops the entry
      // rather than forwarding a garbage model id to the primary provider.
      const providerPart = entry.slice(0, colon);
      if (!FALLBACK_PROVIDER_RE.test(providerPart)) continue;
      parsed = { provider: providerPart, model: entry.slice(colon + 1).trim() };
    } else {
      parsed = { model: entry };
    }
    if (baseUrl !== undefined) parsed = { ...parsed, baseUrl };
    if (parsed.model === "") continue;
    const key = `${parsed.provider ?? ""}\0${parsed.model}\0${parsed.baseUrl ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(parsed);
  }
  return out;
}

/** Parse `HZ_FALLBACK_MODELS` (comma list; trim/drop-empty/dedupe, order kept). */
export function parseModelFallbacks(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const model = part.trim();
    if (model === "" || out.includes(model)) continue;
    out.push(model);
  }
  return out;
}

function errorMessageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isMeaningful(event: ProviderEvent): boolean {
  return event.type === "text" || event.type === "tool_call" || event.type === "thinking";
}

/**
 * Wrap an ordered target list as one provider. The wrapper name/capabilities
 * come from the first target; model in each attempt is the target's model
 * (the caller's `req.model` is overridden per target).
 */
export function createModelFallbackProvider(
  targets: readonly ModelFallbackTarget[],
  opts: { onFallback?: (info: ModelFallbackInfo) => void } = {},
): Provider {
  if (targets.length === 0) {
    throw new Error("model fallback requires at least one target provider/model");
  }
  const first = targets[0] as ModelFallbackTarget;
  return {
    name: first.provider.name,
    capabilities: first.provider.capabilities,
    async *stream(req: ProviderRequest): AsyncIterable<ProviderEvent> {
      let lastFailure: Extract<ProviderEvent, { type: "error" }> | undefined;
      let lastThrown: unknown;
      // Function form: TS would otherwise keep `aborted` narrowed to false across awaits.
      const isAborted = (): boolean => req.signal?.aborted === true;
      for (let i = 0; i < targets.length; i += 1) {
        const target = targets[i] as ModelFallbackTarget;
        if (req.signal?.aborted === true) {
          yield { type: "done", stopReason: "abort" };
          return;
        }
        const iterator = target.provider.stream({ ...req, model: target.model })[Symbol.asyncIterator]();
        const prelude: ProviderEvent[] = [];
        let meaningful = false;
        let failure: Extract<ProviderEvent, { type: "error" }> | undefined;
        let thrown: unknown;
        try {
          while (!meaningful) {
            const next = await iterator.next();
            if (next.done === true) break;
            const event = next.value;
            if (event.type === "error") {
              failure = event;
              break;
            }
            prelude.push(event);
            if (isMeaningful(event)) meaningful = true;
            else if (event.type === "done") break;
          }
        } catch (err) {
          thrown = err;
        }

        if (meaningful) {
          // Output has begun: yield buffered prelude, then stream live. A
          // later failure surfaces as-is — never fall back mid-output.
          let iteratorDone = false;
          try {
            for (const event of prelude) yield event;
            for (;;) {
              const next = await iterator.next();
              if (next.done === true) {
                iteratorDone = true;
                break;
              }
              yield next.value;
            }
          } catch (err) {
            if (isAborted()) {
              yield { type: "done", stopReason: "abort" };
            } else {
              yield { type: "error", message: errorMessageOf(err) };
            }
          } finally {
            if (!iteratorDone) {
              try {
                await iterator.return?.();
              } catch {
                /* best-effort iterator cleanup on early consumer exit */
              }
            }
          }
          return;
        }

        if (failure !== undefined || thrown !== undefined) {
          try {
            await iterator.return?.();
          } catch {
            /* best-effort iterator cleanup */
          }
          if (isAborted()) {
            yield { type: "done", stopReason: "abort" };
            return;
          }
          const message = failure !== undefined ? failure.message : errorMessageOf(thrown);
          if (failure !== undefined) {
            lastFailure = failure;
            lastThrown = undefined;
          } else {
            lastFailure = undefined;
            lastThrown = thrown;
          }
          const nextTarget = targets[i + 1] as ModelFallbackTarget | undefined;
          if (nextTarget !== undefined) {
            opts.onFallback?.({ fromModel: target.model, toModel: nextTarget.model, message });
            yield {
              type: "notice",
              message: `model fallback: ${target.model} failed (${message}); retrying with ${nextTarget.model}`,
            };
            continue;
          }
          // Last target: surface its failure (prelude context preserved).
          for (const event of prelude) yield event;
          if (failure !== undefined) yield failure;
          else yield { type: "error", message };
          return;
        }

        // Stream ended with only notice/quirks/done prelude: pass through.
        try {
          for (const event of prelude) yield event;
        } finally {
          try {
            await iterator.return?.();
          } catch {
            /* best-effort iterator cleanup */
          }
        }
        return;
      }
      // Unreachable (loop returns on last target), kept for exhaustiveness.
      if (lastFailure !== undefined) {
        yield lastFailure;
      } else if (lastThrown !== undefined) {
        yield { type: "error", message: errorMessageOf(lastThrown) };
      }
    },
  };
}
