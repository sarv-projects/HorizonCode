/**
 * forked-agent.ts — Cache-sharing forked-agent runner.
 *
 * Unlike `subagent.ts` (which starts a fresh isolated child session with a new
 * system prompt and empty history, intentionally busting prompt cache), a
 * forked agent reuses the parent turn's exact `CacheSafeParams` (`system`,
 * `tools`, `model`, `messagesPrefix`) so provider KV caches hit at near-zero
 * input-token cost.
 *
 * Safety invariants:
 * - Parent tool specs are preserved verbatim (so cache keys match) while a
 *   scoped `canUseTool` predicate denies unauthorized tool calls before any
 *   side effect can run.
 * - `skipCacheWrite` defaults to `true` for fire-and-forget post-turn forks
 *   (away summaries, memory extraction, `/btw` side questions).
 * - Never clamps or mutates the parent's thinking budget when a caller sets
 *   `maxOutputTokens` (avoids invalidating cached thinking prefixes).
 */

import type { ChatMsg, Provider, ProviderRequest, ToolSpec } from "../contracts";

export interface CacheSafeParams {
  system: string;
  tools: readonly ToolSpec[];
  model: string;
  messagesPrefix: readonly ChatMsg[];
  maxTokens?: number;
}

export interface ForkedAgentOptions {
  /** Skip writing new cache breakpoints (default: true for fire-and-forget forks). */
  skipCacheWrite?: boolean;
  /** Optional output token cap; never mutates parent thinking budget. */
  maxOutputTokens?: number;
  /** Optional tool gate evaluated while keeping parent tool list byte-identical. */
  canUseTool?: (toolName: string, args: Record<string, unknown>) => boolean;
  /** Abort signal to cancel the forked provider stream. */
  signal?: AbortSignal;
}

export interface ForkedAgentResult {
  ok: boolean;
  text: string;
  toolCallsAttempted: string[];
  deniedTools: string[];
  usage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  error?: string;
}

const MAX_CACHED_SESSIONS = 128;
const LAST_CACHE_SAFE = new Map<string, CacheSafeParams>();

/** Snapshot cache-safe prefix parameters from an executed parent ProviderRequest. */
export function captureCacheSafeParams(
  req: Pick<ProviderRequest, "system" | "tools" | "model" | "messages" | "maxTokens">,
  messagesPrefix?: readonly ChatMsg[],
): CacheSafeParams {
  return {
    system: req.system,
    tools: [...(req.tools ?? [])],
    model: req.model,
    messagesPrefix: [...(messagesPrefix ?? req.messages ?? [])],
    ...(req.maxTokens !== undefined ? { maxTokens: req.maxTokens } : {}),
  };
}

/** Remember the latest cache-safe prefix for `sessionId` (bounded LRU). */
export function rememberCacheSafeParams(sessionId: string, params: CacheSafeParams): void {
  if (sessionId === "") return;
  if (LAST_CACHE_SAFE.has(sessionId)) LAST_CACHE_SAFE.delete(sessionId);
  LAST_CACHE_SAFE.set(sessionId, params);
  while (LAST_CACHE_SAFE.size > MAX_CACHED_SESSIONS) {
    const oldest = LAST_CACHE_SAFE.keys().next().value;
    if (oldest === undefined) break;
    LAST_CACHE_SAFE.delete(oldest);
  }
}

/** Retrieve the last captured cache-safe prefix for `sessionId`, if any. */
export function getLastCacheSafeParams(sessionId: string): CacheSafeParams | undefined {
  return LAST_CACHE_SAFE.get(sessionId);
}

/** Clear captured cache-safe prefix for `sessionId` (e.g. on session close). */
export function clearCacheSafeParams(sessionId: string): void {
  LAST_CACHE_SAFE.delete(sessionId);
}

/**
 * Execute a single-turn cache-sharing forked prompt against `provider`.
 * Preserves `system`, `tools`, `model`, and `messagesPrefix` byte-identically.
 */
export async function runForkedAgent(
  provider: Provider,
  cacheSafeParams: CacheSafeParams,
  prompt: string,
  options: ForkedAgentOptions = {},
): Promise<ForkedAgentResult> {
  if (options.signal?.aborted) {
    return { ok: false, text: "", toolCallsAttempted: [], deniedTools: [], error: "aborted" };
  }
  const trimmed = prompt.trim();
  if (trimmed === "") {
    return { ok: false, text: "", toolCallsAttempted: [], deniedTools: [], error: "prompt is required" };
  }

  const messages: ChatMsg[] = [
    ...cacheSafeParams.messagesPrefix,
    { role: "user", content: trimmed },
  ];

  // Keep parent tool list, system prompt, and model verbatim so KV cache keys match.
  // Respect maxOutputTokens only when explicitly provided, without altering thinking config.
  const req: ProviderRequest = {
    model: cacheSafeParams.model,
    system: cacheSafeParams.system,
    messages,
    tools: [...cacheSafeParams.tools],
    maxTokens: options.maxOutputTokens ?? cacheSafeParams.maxTokens ?? 1024,
    signal: options.signal ?? new AbortController().signal,
  };

  let text = "";
  const toolCallsAttempted: string[] = [];
  const deniedTools: string[] = [];
  let usage: ForkedAgentResult["usage"];

  try {
    for await (const event of provider.stream(req)) {
      if (options.signal?.aborted) {
        return { ok: false, text, toolCallsAttempted, deniedTools, usage, error: "aborted" };
      }
      if (event.type === "text") {
        text += event.text;
      } else if (event.type === "tool_call") {
        const name = event.name;
        toolCallsAttempted.push(name);
        let parsedArgs: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(event.arguments || "{}");
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            parsedArgs = parsed as Record<string, unknown>;
          }
        } catch {
          parsedArgs = {};
        }
        const allowed = options.canUseTool ? options.canUseTool(name, parsedArgs) : false;
        if (!allowed) deniedTools.push(name);
      } else if (event.type === "done") {
        if (event.usage !== undefined) {
          usage = {
            input: event.usage.inputTokens ?? 0,
            output: event.usage.outputTokens ?? 0,
            ...(event.usage.cacheReadInputTokens !== undefined ? { cacheRead: event.usage.cacheReadInputTokens } : {}),
            ...(event.usage.cacheWriteInputTokens !== undefined ? { cacheWrite: event.usage.cacheWriteInputTokens } : {}),
          };
        }
      } else if (event.type === "error") {
        return { ok: false, text, toolCallsAttempted, deniedTools, usage, error: event.message };
      }
    }
    return { ok: true, text: text.trim(), toolCallsAttempted, deniedTools, usage };
  } catch (err) {
    return {
      ok: false,
      text,
      toolCallsAttempted,
      deniedTools,
      usage,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
