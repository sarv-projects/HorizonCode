/**
 * compaction-micro.ts — Dual-Path MicroCompact + 3-Failure AutoCompact Circuit Breaker
 * (adapted from Claude Code's `microCompact.ts` + `autoCompact.ts`).
 *
 * Two complementary compaction paths:
 *  - Cold path (`microCompactColdPath`): when idle gap >= `gapThresholdMinutes`
 *    (prompt cache already cold), replaces older compactable tool results with
 *    `CLEARED_TOOL_RESULT_MARKER` while keeping the newest `Math.max(1, keepRecent)`.
 *  - Warm path (`buildWarmCacheEdits`): non-mutating path for warm prompt caches
 *    that emits API-level `cache_edits` descriptors without mutating local bytes.
 *
 * Plus `AutoCompactCircuitBreaker` (`MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3`)
 * to prevent infinite auto-compaction failure loops.
 */

import type { ChatMsg } from "../contracts";
import { chatContentText } from "./chat-content";

export const CLEARED_TOOL_RESULT_MARKER = "[Old tool result content cleared]";
export const DEFAULT_GAP_THRESHOLD_MINUTES = 5;
export const DEFAULT_KEEP_RECENT = 3;
export const MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3;

export const COMPACTABLE_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "shell",
  "grep",
  "glob",
  "web_search",
  "web_fetch",
  "edit",
  "write",
]);

export interface MicroCompactColdOptions {
  /** Idle time in minutes since the previous turn. */
  gapMinutes: number;
  /** Minimum idle gap in minutes before cold-path clearing activates. Default: 5. */
  gapThresholdMinutes?: number;
  /** Number of most recent compactable tool results to preserve (min 1). Default: 3. */
  keepRecent?: number;
  /** Optional override set of compactable tool names. Default: COMPACTABLE_TOOLS. */
  compactableTools?: ReadonlySet<string>;
}

export interface MicroCompactColdResult {
  messages: ChatMsg[];
  clearedCount: number;
  bytesReclaimed: number;
}

export interface WarmCacheEditOptions {
  /** Number of most recent compactable tool results to preserve (min 1). Default: 3. */
  keepRecent?: number;
  /** Optional override set of compactable tool names. Default: COMPACTABLE_TOOLS. */
  compactableTools?: ReadonlySet<string>;
}

export interface WarmCacheEditDescriptor {
  type: "clear_tool_result";
  messageIndex: number;
  toolCallId?: string;
  toolName: string;
  originalBytes: number;
  replacement: string;
}

export interface WarmCacheEditsResult {
  cache_edits: WarmCacheEditDescriptor[];
  clearedCount: number;
  estimatedBytesReclaimed: number;
}

interface CompactableCandidate {
  messageIndex: number;
  toolName: string;
  toolCallId?: string;
  originalBytes: number;
  alreadyCleared: boolean;
}

function buildToolCallNameIndex(messages: readonly ChatMsg[]): Map<string, string> {
  const index = new Map<string, string>();
  for (const msg of messages) {
    if (msg.role !== "assistant" || !Array.isArray(msg.toolCalls)) continue;
    for (const call of msg.toolCalls) {
      if (call.id && call.name) {
        index.set(call.id, call.name);
      }
    }
  }
  return index;
}

function resolveToolName(msg: ChatMsg, callIndex: Map<string, string>): string | undefined {
  if (typeof msg.toolName === "string" && msg.toolName !== "") {
    return msg.toolName;
  }
  if (typeof msg.toolCallId === "string" && msg.toolCallId !== "") {
    return callIndex.get(msg.toolCallId);
  }
  return undefined;
}

function messageContentBytes(msg: ChatMsg): number {
  if (typeof msg.content === "string") {
    return Buffer.byteLength(msg.content, "utf8");
  }
  return Buffer.byteLength(JSON.stringify(msg.content), "utf8");
}

function isAlreadyCleared(msg: ChatMsg): boolean {
  return typeof msg.content === "string" && msg.content === CLEARED_TOOL_RESULT_MARKER;
}

function findCompactableCandidates(
  messages: readonly ChatMsg[],
  compactableTools: ReadonlySet<string>,
): CompactableCandidate[] {
  const callIndex = buildToolCallNameIndex(messages);
  const candidates: CompactableCandidate[] = [];

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (msg.role !== "tool") continue;
    const toolName = resolveToolName(msg, callIndex);
    if (toolName === undefined || !compactableTools.has(toolName)) continue;

    candidates.push({
      messageIndex: i,
      toolName,
      toolCallId: msg.toolCallId,
      originalBytes: messageContentBytes(msg),
      alreadyCleared: isAlreadyCleared(msg),
    });
  }

  return candidates;
}

/**
 * Cold-path MicroCompact: when `gapMinutes >= gapThresholdMinutes` (default 5),
 * replaces older `COMPACTABLE_TOOLS` tool results with
 * `"[Old tool result content cleared]"` while preserving the most recent
 * `Math.max(1, keepRecent)` compactable results. Does not mutate inputs.
 */
export function microCompactColdPath(
  messages: readonly ChatMsg[],
  opts: MicroCompactColdOptions,
): MicroCompactColdResult {
  const threshold =
    typeof opts.gapThresholdMinutes === "number" && Number.isFinite(opts.gapThresholdMinutes)
      ? Math.max(0, opts.gapThresholdMinutes)
      : DEFAULT_GAP_THRESHOLD_MINUTES;
  const gap = typeof opts.gapMinutes === "number" && Number.isFinite(opts.gapMinutes) ? opts.gapMinutes : 0;

  if (gap < threshold) {
    return {
      messages: messages.slice(),
      clearedCount: 0,
      bytesReclaimed: 0,
    };
  }

  const keepRecent = Math.max(
    1,
    Math.floor(
      typeof opts.keepRecent === "number" && Number.isFinite(opts.keepRecent)
        ? opts.keepRecent
        : DEFAULT_KEEP_RECENT,
    ),
  );
  const compactableTools = opts.compactableTools ?? COMPACTABLE_TOOLS;
  const candidates = findCompactableCandidates(messages, compactableTools);
  const cutoff = Math.max(0, candidates.length - keepRecent);

  if (cutoff === 0) {
    return {
      messages: messages.slice(),
      clearedCount: 0,
      bytesReclaimed: 0,
    };
  }

  const markerBytes = Buffer.byteLength(CLEARED_TOOL_RESULT_MARKER, "utf8");
  const toClear = new Map<number, CompactableCandidate>();
  for (let i = 0; i < cutoff; i += 1) {
    const candidate = candidates[i]!;
    if (!candidate.alreadyCleared) {
      toClear.set(candidate.messageIndex, candidate);
    }
  }

  if (toClear.size === 0) {
    return {
      messages: messages.slice(),
      clearedCount: 0,
      bytesReclaimed: 0,
    };
  }

  let clearedCount = 0;
  let bytesReclaimed = 0;
  const nextMessages = messages.map((msg, idx) => {
    const candidate = toClear.get(idx);
    if (candidate === undefined) return msg;
    clearedCount += 1;
    const textBytes = Math.max(candidate.originalBytes, Buffer.byteLength(chatContentText(msg.content), "utf8"));
    bytesReclaimed += Math.max(0, textBytes - markerBytes);
    return {
      ...msg,
      content: CLEARED_TOOL_RESULT_MARKER,
    };
  });

  return {
    messages: nextMessages,
    clearedCount,
    bytesReclaimed,
  };
}

/**
 * Warm-cache MicroCompact path: non-mutating analysis that identifies older
 * compactable tool-result indices and emits API-level `cache_edits` descriptors
 * without altering local message bytes.
 */
export function buildWarmCacheEdits(
  messages: readonly ChatMsg[],
  opts: WarmCacheEditOptions = {},
): WarmCacheEditsResult {
  const keepRecent = Math.max(
    1,
    Math.floor(
      typeof opts.keepRecent === "number" && Number.isFinite(opts.keepRecent)
        ? opts.keepRecent
        : DEFAULT_KEEP_RECENT,
    ),
  );
  const compactableTools = opts.compactableTools ?? COMPACTABLE_TOOLS;
  const candidates = findCompactableCandidates(messages, compactableTools);
  const cutoff = Math.max(0, candidates.length - keepRecent);
  const markerBytes = Buffer.byteLength(CLEARED_TOOL_RESULT_MARKER, "utf8");

  const cache_edits: WarmCacheEditDescriptor[] = [];
  let estimatedBytesReclaimed = 0;

  for (let i = 0; i < cutoff; i += 1) {
    const candidate = candidates[i]!;
    if (candidate.alreadyCleared) continue;
    cache_edits.push({
      type: "clear_tool_result",
      messageIndex: candidate.messageIndex,
      ...(candidate.toolCallId !== undefined ? { toolCallId: candidate.toolCallId } : {}),
      toolName: candidate.toolName,
      originalBytes: candidate.originalBytes,
      replacement: CLEARED_TOOL_RESULT_MARKER,
    });
    estimatedBytesReclaimed += Math.max(0, candidate.originalBytes - markerBytes);
  }

  return {
    cache_edits,
    clearedCount: cache_edits.length,
    estimatedBytesReclaimed,
  };
}

export interface AutoCompactBreakerOptions {
  /** Maximum consecutive failures before tripping. Default: MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES (3). */
  maxFailures?: number;
  /** Maximum failure reasons retained for diagnostics. Default: 8. */
  reasonLimit?: number;
}

export interface AutoCompactAttemptDecision {
  allowed: boolean;
  reason?: string;
}

/**
 * 3-failure circuit breaker for automatic compaction loops.
 * Trips once `maxFailures` consecutive failures occur; resets cleanly on success.
 */
export class AutoCompactCircuitBreaker {
  private readonly maxFailures: number;
  private readonly reasonLimit: number;
  private consecutiveFailuresCount = 0;
  private tripped = false;
  private failureReasons: string[] = [];

  constructor(opts: AutoCompactBreakerOptions = {}) {
    this.maxFailures = Math.max(
      1,
      Math.floor(
        typeof opts.maxFailures === "number" && Number.isFinite(opts.maxFailures)
          ? opts.maxFailures
          : MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES,
      ),
    );
    this.reasonLimit = Math.max(
      1,
      Math.floor(
        typeof opts.reasonLimit === "number" && Number.isFinite(opts.reasonLimit)
          ? opts.reasonLimit
          : 8,
      ),
    );
  }

  canAttempt(): AutoCompactAttemptDecision {
    if (this.tripped) {
      return {
        allowed: false,
        reason: `auto-compact circuit breaker tripped after ${this.consecutiveFailuresCount} consecutive failures`,
      };
    }
    return { allowed: true };
  }

  allowAttempt(): AutoCompactAttemptDecision {
    return this.canAttempt();
  }

  recordFailure(reason = "compaction failed"): boolean {
    this.consecutiveFailuresCount += 1;
    this.failureReasons.push(reason);
    if (this.failureReasons.length > this.reasonLimit) {
      this.failureReasons = this.failureReasons.slice(-this.reasonLimit);
    }
    if (this.consecutiveFailuresCount >= this.maxFailures) {
      this.tripped = true;
    }
    return this.tripped;
  }

  recordSuccess(): void {
    this.consecutiveFailuresCount = 0;
    this.tripped = false;
  }

  reset(): void {
    this.consecutiveFailuresCount = 0;
    this.tripped = false;
    this.failureReasons = [];
  }

  isTripped(): boolean {
    return this.tripped;
  }

  consecutiveFailures(): number {
    return this.consecutiveFailuresCount;
  }

  reasons(): readonly string[] {
    return this.failureReasons.slice();
  }
}
