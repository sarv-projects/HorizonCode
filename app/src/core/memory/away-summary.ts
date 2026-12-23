/**
 * away-summary.ts — Compact "where you left off" session recap on resume.
 *
 * Triggered after an idle gap using the session's `CacheSafeParams` via
 * `runForkedAgent(..., { skipCacheWrite: true, canUseTool: () => false })`,
 * reusing the warmed KV cache prefix with zero tool side effects.
 */

import type { Provider } from "../../contracts";
import { runForkedAgent, type CacheSafeParams } from "../forked-agent";

/** Default idle threshold before showing a resume recap (15 minutes). */
export const DEFAULT_AWAY_IDLE_MS = 15 * 60 * 1000;

export interface AwaySummaryOptions {
  /** Idle duration since the last turn in ms. */
  idleMs: number;
  /** Minimum idle threshold required to trigger (default: 15 min). */
  minIdleMs?: number;
  /** Optional abort signal (e.g. if the user starts typing immediately). */
  signal?: AbortSignal;
}

export interface AwaySummaryResult {
  generated: boolean;
  summary: string;
  skippedReason?: string;
}

const AWAY_PROMPT =
  "Provide a concise 2-3 line 'where you left off' recap of the current task, " +
  "what was just completed, and the immediate next step. Plain text only, no tool calls.";

export function shouldGenerateAwaySummary(idleMs: number, minIdleMs = DEFAULT_AWAY_IDLE_MS): boolean {
  return Number.isFinite(idleMs) && idleMs >= Math.max(0, minIdleMs);
}

export async function generateAwaySummary(
  provider: Provider,
  cacheSafeParams: CacheSafeParams,
  options: AwaySummaryOptions,
): Promise<AwaySummaryResult> {
  const threshold = options.minIdleMs ?? DEFAULT_AWAY_IDLE_MS;
  if (!shouldGenerateAwaySummary(options.idleMs, threshold)) {
    return { generated: false, summary: "", skippedReason: "idle-below-threshold" };
  }
  if (cacheSafeParams.messagesPrefix.length === 0) {
    return { generated: false, summary: "", skippedReason: "empty-history" };
  }

  const res = await runForkedAgent(provider, cacheSafeParams, AWAY_PROMPT, {
    skipCacheWrite: true,
    maxOutputTokens: 256,
    canUseTool: () => false,
    signal: options.signal,
  });

  if (!res.ok || res.text === "") {
    return { generated: false, summary: "", skippedReason: res.error ?? "empty-response" };
  }
  return { generated: true, summary: res.text };
}
