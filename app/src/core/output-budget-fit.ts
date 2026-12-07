/**
 * output-budget-fit.ts — Provider-anchored output token budget fitter
 * (adapted from Oh-My-Pi's `output-budget.ts`).
 *
 * Anchors prompt-size estimation on the newest trustworthy provider-reported
 * usage (`inputTokens + cacheReadTokens + cacheWriteTokens`), locally counts
 * only the appended tail messages with a +10% tokenizer safety margin
 * (`Math.ceil(raw * 1.1)`), charges `MESSAGE_FRAMING_TOKENS = 16` per locally
 * counted message, and reserves `OUTPUT_FIT_HEADWAY_TOKENS = 64` headroom.
 * Clamps `requestedMaxOutputTokens` cleanly to `[minOutputTokens, available]`
 * and flags `overflow: true` when the prompt exceeds the context window.
 */

import type { ChatMsg, Usage } from "../contracts";
import { chatContentText } from "./chat-content";

export const MESSAGE_FRAMING_TOKENS = 16;
export const OUTPUT_FIT_HEADWAY_TOKENS = 64;
export const LOCAL_TOKENIZER_MARGIN = 1.1;
export const DEFAULT_MIN_OUTPUT_TOKENS = 256;
export const BYTES_PER_TOKEN_LOCAL = 4;

/**
 * Provider usage shape accepted by the budget fitter. Supports both Oh-My-Pi
 * (`cacheReadTokens`, `cacheWriteTokens`) and HorizonCode `contracts.ts` `Usage`
 * (`cacheReadInputTokens`, `cacheWriteInputTokens`, `cacheCreationInputTokens`).
 */
export interface ProviderUsageAnchor extends Partial<Usage> {
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  /** Optional flag indicating whether this usage report is trustworthy (e.g., not aborted/errored). */
  trustworthy?: boolean;
}

export interface AnchoredChatMessage extends ChatMsg {
  /** Optional provider usage recorded on this assistant turn. */
  usage?: ProviderUsageAnchor;
  /** Optional stop reason; `"abort"` / `"error"` turns are treated as untrustworthy anchors. */
  stopReason?: "end" | "tool_use" | "max_tokens" | "abort" | "error" | string;
}

export interface FitOutputBudgetParams {
  /** Full context window of the target model in tokens. */
  contextWindowTokens: number;
  /** Desired maximum output tokens before fitting. */
  requestedMaxOutputTokens: number;
  /** Minimum output tokens floor. Default: 256. */
  minOutputTokens?: number;
  /** Headroom tokens reserved below context window edge. Default: 64. */
  headwayTokens?: number;
  /**
   * Conversation messages. If any message carries a trustworthy `usage` anchor
   * (and no explicit `anchorUsage` is passed), the newest such message is used
   * as the anchor and only messages appended after it are counted locally.
   */
  messages?: readonly AnchoredChatMessage[];
  /** Explicit newest provider usage anchor (takes precedence over per-message usage). */
  anchorUsage?: ProviderUsageAnchor;
  /**
   * Number of leading messages already covered by `anchorUsage`.
   * Defaults to `0` when `tailMessages` is provided, or `messages.length` if
   * `anchorUsage` covers the entire `messages` array.
   */
  anchorMessageCount?: number;
  /** Explicit appended tail messages after `anchorUsage`. */
  tailMessages?: readonly ChatMsg[];
  /** System prompt (counted locally only when no trustworthy provider anchor exists). */
  system?: string;
  /** Serialized tool schema JSON (counted locally only when no trustworthy provider anchor exists). */
  toolsJson?: string;
  /** Optional custom raw token counter (before +10% margin). Default: UTF-8 bytes / 4. */
  countTokens?: (text: string) => number;
}

export interface FitOutputBudgetResult {
  maxOutputTokens: number;
  availableTokens: number;
  overflow: boolean;
  clamped: boolean;
  usedProviderAnchor: boolean;
  anchorTokens: number;
  tailTokens: number;
  tailMessageCount: number;
  estimatedInputTokens: number;
  contextWindowTokens: number;
  headwayTokens: number;
  minOutputTokens: number;
}

function finiteNonNeg(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export function defaultCountTokens(text: string): number {
  if (typeof text !== "string" || text.length === 0) return 0;
  return Math.ceil(Buffer.byteLength(text, "utf8") / BYTES_PER_TOKEN_LOCAL);
}

/**
 * Extract total prompt tokens from a provider usage report:
 * `inputTokens + cacheReadTokens + cacheWriteTokens` (with fallback aliases
 * from `contracts.ts` `Usage`). Returns `null` when untrustworthy or zero.
 */
export function extractTrustworthyAnchorTokens(
  usage: ProviderUsageAnchor | undefined,
  stopReason?: string,
): number | null {
  if (usage === undefined) return null;
  if (usage.trustworthy === false) return null;
  if (stopReason === "abort" || stopReason === "error") return null;

  const input = finiteNonNeg(usage.inputTokens);
  const cacheRead = finiteNonNeg(usage.cacheReadTokens ?? usage.cacheReadInputTokens);
  const cacheWrite = finiteNonNeg(
    usage.cacheWriteTokens ?? usage.cacheWriteInputTokens ?? usage.cacheCreationInputTokens,
  );
  const total = input + cacheRead + cacheWrite;
  return total > 0 ? total : null;
}

/** Apply the +10% local tokenizer margin using exact integer-scaled arithmetic to avoid IEEE-754 drift (e.g. `100 * 1.1 === 110.00000000000001`). */
export function applyLocalTokenizerMargin(rawTokens: number): number {
  const raw = finiteNonNeg(rawTokens);
  return Math.ceil((raw * 11) / 10);
}

/**
 * Count a single message's local tokens: `Math.ceil(raw * 1.1) + MESSAGE_FRAMING_TOKENS`.
 */
export function countLocalMessageTokens(
  msg: ChatMsg,
  countTokens: (text: string) => number = defaultCountTokens,
): number {
  let raw = countTokens(chatContentText(msg.content));
  if (Array.isArray(msg.toolCalls)) {
    for (const call of msg.toolCalls) {
      raw += countTokens(call.name ?? "");
      raw += countTokens(call.arguments ?? "");
    }
  }
  return applyLocalTokenizerMargin(raw) + MESSAGE_FRAMING_TOKENS;
}

function resolveAnchorAndTail(params: FitOutputBudgetParams): {
  usedProviderAnchor: boolean;
  anchorTokens: number;
  tailMessages: readonly ChatMsg[];
} {
  const messages = Array.isArray(params.messages) ? params.messages : [];

  // 1. Explicit `anchorUsage` takes precedence if trustworthy.
  if (params.anchorUsage !== undefined) {
    const explicitAnchor = extractTrustworthyAnchorTokens(params.anchorUsage);
    if (explicitAnchor !== null) {
      if (Array.isArray(params.tailMessages)) {
        return {
          usedProviderAnchor: true,
          anchorTokens: explicitAnchor,
          tailMessages: params.tailMessages,
        };
      }
      const covered =
        typeof params.anchorMessageCount === "number" && Number.isFinite(params.anchorMessageCount)
          ? Math.max(0, Math.min(messages.length, Math.floor(params.anchorMessageCount)))
          : messages.length;
      return {
        usedProviderAnchor: true,
        anchorTokens: explicitAnchor,
        tailMessages: messages.slice(covered),
      };
    }
  }

  // 2. Scan `messages` backwards for the newest trustworthy provider usage anchor.
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    const tokens = extractTrustworthyAnchorTokens(msg.usage, msg.stopReason);
    if (tokens !== null) {
      // Include the anchor turn's own output tokens if reported, since that
      // assistant message is now part of the prompt history on the next call.
      const anchorOutput = finiteNonNeg(msg.usage?.outputTokens);
      const tail = Array.isArray(params.tailMessages)
        ? params.tailMessages
        : messages.slice(i + 1);
      return {
        usedProviderAnchor: true,
        anchorTokens: tokens + anchorOutput,
        tailMessages: tail,
      };
    }
  }

  // 3. No trustworthy provider anchor: fall back to counting all messages locally.
  const allMessages = Array.isArray(params.tailMessages)
    ? [...messages, ...params.tailMessages]
    : messages;
  return {
    usedProviderAnchor: false,
    anchorTokens: 0,
    tailMessages: allMessages,
  };
}

/**
 * Fit `requestedMaxOutputTokens` into the remaining context window using a
 * provider-reported usage anchor plus locally counted tail messages.
 */
export function fitOutputTokensToContextWindow(params: FitOutputBudgetParams): FitOutputBudgetResult {
  const contextWindowTokens = Math.max(
    1,
    Math.floor(Number.isFinite(params.contextWindowTokens) ? params.contextWindowTokens : 128_000),
  );
  const requestedMaxOutputTokens = Math.max(
    1,
    Math.floor(Number.isFinite(params.requestedMaxOutputTokens) ? params.requestedMaxOutputTokens : 4_096),
  );
  const minOutputTokens = Math.max(
    1,
    Math.floor(
      typeof params.minOutputTokens === "number" && Number.isFinite(params.minOutputTokens)
        ? params.minOutputTokens
        : DEFAULT_MIN_OUTPUT_TOKENS,
    ),
  );
  const headwayTokens = Math.max(
    0,
    Math.floor(
      typeof params.headwayTokens === "number" && Number.isFinite(params.headwayTokens)
        ? params.headwayTokens
        : OUTPUT_FIT_HEADWAY_TOKENS,
    ),
  );
  const countTokens = params.countTokens ?? defaultCountTokens;

  const { usedProviderAnchor, anchorTokens, tailMessages } = resolveAnchorAndTail(params);

  let tailTokens = 0;
  if (!usedProviderAnchor) {
    if (typeof params.system === "string" && params.system.length > 0) {
      tailTokens += applyLocalTokenizerMargin(countTokens(params.system));
    }
    if (typeof params.toolsJson === "string" && params.toolsJson.length > 0) {
      tailTokens += applyLocalTokenizerMargin(countTokens(params.toolsJson));
    }
  }

  for (const msg of tailMessages) {
    tailTokens += countLocalMessageTokens(msg, countTokens);
  }

  const estimatedInputTokens = anchorTokens + tailTokens;
  const rawAvailable = contextWindowTokens - estimatedInputTokens - headwayTokens;
  const availableTokens = Math.max(0, rawAvailable);
  const overflow = rawAvailable < minOutputTokens;

  const maxOutputTokens = overflow
    ? minOutputTokens
    : Math.max(minOutputTokens, Math.min(requestedMaxOutputTokens, rawAvailable));

  return {
    maxOutputTokens,
    availableTokens,
    overflow,
    clamped: maxOutputTokens < requestedMaxOutputTokens,
    usedProviderAnchor,
    anchorTokens,
    tailTokens,
    tailMessageCount: tailMessages.length,
    estimatedInputTokens,
    contextWindowTokens,
    headwayTokens,
    minOutputTokens,
  };
}
