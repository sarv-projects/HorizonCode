/**
 * Wire `cache-breakpoints.ts` onto Anthropic request bodies (internal design spec B-4).
 *
 * Product default ON (ruling **542**). Opt out with `HZ_ANTHROPIC_CACHE_BREAKPOINTS=0`
 * (also `false`/`off`/`no`). Explicit `=1`/`true`/`on`/`yes` still enables.
 * Default prefix planner when enabled. Composes with `HZ_ANTHROPIC_CACHE_SYSTEM=1`.
 * When breakpoints are on, tool_result markers use the largest stable prefix (ruling **277** / **276**).
 * Residual: live cache-hit measure (keep-alive stub: ruling 246).
 */

import type { ChatMsg } from "../../contracts";
import { buildWarmCacheEdits, type WarmCacheEditOptions, type WarmCacheEditsResult } from "../compaction-micro";
import { cacheableBlocksCutIndex } from "./cacheable-messages-prefix";
import {
  applyCacheBreakpoints,
  cacheBreakpointsEnabled,
  planCacheBreakpoints,
  type CacheableBlock,
} from "./cache-breakpoints";

export interface AnthropicWireMessage {
  role: "user" | "assistant";
  content: Array<Record<string, unknown>>;
}

type WireSlot =
  | { target: "system"; blockIndex: number }
  | { target: "message"; msgIndex: number; blockIndex: number };

export type AnthropicCacheTtl = "5m" | "1h";

/**
 * Sticky-on per-session prompt-cache latches.
 * Once a cache-key-affecting posture turns on, it stays latched for the
 * remainder of the session so mid-session toggles never bust warmed prefixes.
 */
export interface PromptCacheLatches {
  promptCache1hEligible: boolean;
  thinkingClearLatched: boolean;
  readonly stickyBetaHeaders: Set<string>;
}

export function createPromptCacheLatches(env: NodeJS.ProcessEnv = process.env): PromptCacheLatches {
  const oneHour = is1hCacheEnabled(env);
  const stickyBetaHeaders = new Set<string>();
  if (oneHour) stickyBetaHeaders.add("extended-cache-ttl-2025-04-11");
  return {
    promptCache1hEligible: oneHour,
    thinkingClearLatched: false,
    stickyBetaHeaders,
  };
}

export function is1hCacheEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.HZ_ANTHROPIC_CACHE_1H?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on" || raw === "yes";
}

export function latch1hCacheEligible(latches: PromptCacheLatches): void {
  latches.promptCache1hEligible = true;
  latches.stickyBetaHeaders.add("extended-cache-ttl-2025-04-11");
}

export function latchThinkingCleared(latches: PromptCacheLatches): void {
  latches.thinkingClearLatched = true;
}

export function latchBetaHeader(latches: PromptCacheLatches, beta: string): void {
  const trimmed = beta.trim();
  if (trimmed !== "") latches.stickyBetaHeaders.add(trimmed);
}

export interface AnthropicCacheWireOptions {
  /** Explicit TTL override; "1h" stamps `{ type: "ephemeral", ttl: "1h" }`. */
  ttl?: AnthropicCacheTtl;
  /** Optional per-session sticky latches. */
  latches?: PromptCacheLatches;
  /** Fire-and-forget forked-agent mode: skip stamping new cache_control writes. */
  skipCacheWrite?: boolean;
  env?: NodeJS.ProcessEnv;
}

export function anthropicCacheBreakpointsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  // D-11: one reading for planner + wire (cache-breakpoints.ts owns it).
  return cacheBreakpointsEnabled(env);
}

function cacheableKind(
  block: Record<string, unknown>,
  role: "user" | "assistant",
): CacheableBlock["kind"] {
  if (block.type === "tool_result") return "tool_result";
  if (block.type === "text" && role === "user") return "stable";
  return "other";
}

function blockText(block: Record<string, unknown>): string {
  if (block.type === "text" && typeof block.text === "string") return block.text;
  if (block.type === "tool_result" && typeof block.content === "string") return block.content;
  return "";
}

/**
 * Plan and stamp up to `BREAKPOINT_CAP` ephemeral markers on system + message content.
 */
export function applyAnthropicRequestCacheBreakpoints(
  system: string | Array<Record<string, unknown>> | undefined,
  messages: AnthropicWireMessage[],
  options?: AnthropicCacheWireOptions,
): { system: typeof system; messages: AnthropicWireMessage[] } {
  if (options?.skipCacheWrite === true) return { system, messages };
  const env = options?.env ?? process.env;
  if (!anthropicCacheBreakpointsEnabled(env)) return { system, messages };
  const use1h =
    options?.ttl === "1h" ||
    options?.latches?.promptCache1hEligible === true ||
    is1hCacheEnabled(env);
  if (use1h && options?.latches !== undefined) {
    latch1hCacheEligible(options.latches);
  }
  const stampControl = (cc: Record<string, unknown>): Record<string, unknown> =>
    use1h ? { ...cc, ttl: "1h" } : cc;
  // Foreign message formatters (H-4) may yield string/`parts` shapes Anthropic
  // wire does not use. Never crash the provider path — skip stamping instead.
  if (messages.some((m) => !Array.isArray(m.content))) return { system, messages };

  const cacheable: CacheableBlock[] = [];
  const slots: WireSlot[] = [];
  const messagesOut: AnthropicWireMessage[] = messages.map((m) => ({
    role: m.role,
    content: m.content.map((b) => ({ ...b })),
  }));

  if (system !== undefined && system !== "") {
    if (typeof system === "string") {
      cacheable.push({ kind: "system", text: system });
      slots.push({ target: "system", blockIndex: 0 });
    } else {
      for (let i = 0; i < system.length; i++) {
        const block = system[i]!;
        cacheable.push({ kind: i === 0 ? "system" : "other", text: blockText(block) });
        slots.push({ target: "system", blockIndex: i });
      }
    }
  }

  for (let mi = 0; mi < messagesOut.length; mi++) {
    const msg = messagesOut[mi]!;
    for (let bi = 0; bi < msg.content.length; bi++) {
      const block = msg.content[bi]!;
      slots.push({ target: "message", msgIndex: mi, blockIndex: bi });
      cacheable.push({ kind: cacheableKind(block, msg.role), text: blockText(block) });
    }
  }

  const planned = planCacheBreakpoints(cacheable, {
    enabled: true,
    route: "anthropic",
    stablePrefixLength: cacheableBlocksCutIndex(cacheable),
  });
  if (planned.length === 0) return { system, messages: messagesOut };

  let systemOut: typeof system = system;

  const systemPlanned = planned
    .map((p) => ({ p, slot: slots[p.index] }))
    .filter((x): x is { p: (typeof planned)[number]; slot: { target: "system"; blockIndex: number } } =>
      x.slot?.target === "system",
    );
  if (systemPlanned.length > 0) {
    if (typeof systemOut === "string") {
      const blocks = [{ type: "text", text: systemOut }];
      systemOut = applyCacheBreakpoints(
        blocks,
        systemPlanned.map(({ p }) => ({ ...p, index: 0, cache_control: stampControl(p.cache_control) as typeof p.cache_control })),
      );
    } else if (Array.isArray(systemOut)) {
      systemOut = applyCacheBreakpoints(
        systemOut.map((b) => ({ ...b })),
        systemPlanned.map(({ p, slot }) => ({ ...p, index: slot.blockIndex, cache_control: stampControl(p.cache_control) as typeof p.cache_control })),
      );
    }
  }

  for (const p of planned) {
    const slot = slots[p.index];
    if (!slot || slot.target !== "message") continue;
    const block = messagesOut[slot.msgIndex]!.content[slot.blockIndex]!;
    if (block.type !== "text" && block.type !== "tool_result") continue;
    block.cache_control = stampControl(p.cache_control);
  }

  return { system: systemOut, messages: messagesOut };
}

export const WARM_CACHE_EDITS_BETA = "context-management-2025-06-27";

const rejectedBetas = new Set<string>();

export function markBetaRejected(beta: string): void {
  if (beta.trim() !== "") rejectedBetas.add(beta.trim());
}

export function isBetaRejected(beta: string): boolean {
  return rejectedBetas.has(beta.trim());
}

export function clearRejectedBetasForTests(): void {
  rejectedBetas.clear();
}

export function warmCacheEditsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.HZ_ANTHROPIC_WARM_CACHE_EDITS?.trim().toLowerCase();
  return (raw === "1" || raw === "true" || raw === "on" || raw === "yes") && !isBetaRejected(WARM_CACHE_EDITS_BETA);
}

/**
 * Opt-in warm-cache MicroCompact wire helper: invokes `buildWarmCacheEdits`
 * behind `HZ_ANTHROPIC_WARM_CACHE_EDITS=1` (with `RejectedBetaCache` fallback)
 * and latches `WARM_CACHE_EDITS_BETA` when edits are emitted.
 */
export function planAnthropicWarmCacheEdits(
  messages: readonly ChatMsg[],
  options?: WarmCacheEditOptions & { latches?: PromptCacheLatches; env?: NodeJS.ProcessEnv },
): { enabled: boolean; betaHeader?: string; result?: WarmCacheEditsResult } {
  if (!warmCacheEditsEnabled(options?.env ?? process.env)) {
    return { enabled: false };
  }
  const result = buildWarmCacheEdits(messages, options);
  if (result.clearedCount === 0) return { enabled: true, result };
  if (options?.latches !== undefined) latchBetaHeader(options.latches, WARM_CACHE_EDITS_BETA);
  return { enabled: true, betaHeader: WARM_CACHE_EDITS_BETA, result };
}
