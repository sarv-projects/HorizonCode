/**
 * api-normalize.ts — API-boundary message sanitizer, partial assistant
 * tombstoning, and recoverable API error gating (Track B).
 *
 * Pure helpers (zero runtime dependencies):
 *  - `normalizeMessagesForAPI(messages, opts)`: single-pass sanitizer handling
 *    errorStripTargets (document/image stripping on preceding user turn),
 *    consecutive user message merging, ordered orphaned-thinking & empty/
 *    whitespace-only message stripping, tombstoned message exclusion, and
 *    unconditional `sanitizeErrorToolResultContent`.
 *  - `tombstonePartialAssistantMessage(msg)` & `isTombstonedMessage(msg)`:
 *    safely tombstones partial assistant messages with invalid/unclosed
 *    thinking signatures on streaming fallback.
 *  - `isRecoverableApiError(err)` & `RecoverableErrorGate`: withholds
 *    recoverable API errors (PTL, max_output_tokens, media-too-large) from
 *    `-p`/SDK callers until compaction/recovery is proven to fail.
 */

export interface ApiContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  signature?: string;
  data?: string;
  source?: Record<string, unknown>;
  image_url?: Record<string, unknown>;
  tool_use_id?: string;
  is_error?: boolean;
  isError?: boolean;
  content?: string | ApiContentBlock[];
  [key: string]: unknown;
}

export interface ApiMessageLike {
  role: "system" | "user" | "assistant" | "tool" | (string & {});
  content: string | ApiContentBlock[];
  toolCallId?: string;
  toolName?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: string; [key: string]: unknown }>;
  thinking?: string;
  thinkingSignature?: string;
  redactedThinking?: string;
  isError?: boolean;
  is_error?: boolean;
  tombstoned?: boolean;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Default mapping from error classes/keys to content block types to strip on retry. */
export const DEFAULT_ERROR_STRIP_TARGETS: Readonly<Record<string, readonly string[]>> = {
  pdf_too_large: ["document"],
  document_too_large: ["document"],
  image_too_large: ["image", "image_url"],
  media_too_large: ["image", "image_url", "document"],
};

export interface NormalizeMessagesOptions {
  /**
   * Map of error key/pattern -> content block types to strip from the preceding
   * user message (e.g. `{ pdf_too_large: ["document"], image_too_large: ["image", "image_url"] }`).
   */
  errorStripTargets?: ReadonlyMap<string, readonly string[]> | Readonly<Record<string, readonly string[]>>;
  /** Error key, code, or Error object from the previous failed API call. */
  lastError?: unknown;
  /** Explicit block types to strip from the last user message (overrides/augments errorStripTargets). */
  stripBlockTypes?: readonly string[];
  /** Merge consecutive `user` messages for Bedrock/Anthropic compatibility (default: true). */
  mergeConsecutiveUsers?: boolean;
  /** Deduplicate tool call IDs and convert orphan tool results (default: true). */
  repairToolIds?: boolean;
}

const IMAGE_BLOCK_TYPES = new Set(["image", "image_url"]);

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim() !== "";
}

function isThinkingBlock(block: ApiContentBlock): boolean {
  return block.type === "thinking";
}

function isValidSignedThinkingBlock(block: ApiContentBlock): boolean {
  return isThinkingBlock(block) && isNonEmptyString(block.signature) && isNonEmptyString(block.thinking);
}

/**
 * Unconditionally strip image blocks from error tool results so session resume
 * never triggers a 400 on Anthropic/Bedrock/Gemini APIs.
 */
export function sanitizeErrorToolResultContent<T extends string | ApiContentBlock[]>(content: T): T {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content;
  const filtered = content.filter((block) => block && !IMAGE_BLOCK_TYPES.has(block.type));
  if (filtered.length === 0 && content.length > 0) {
    return [{ type: "text", text: "[image omitted from error tool result]" }] as T;
  }
  return filtered as T;
}

/**
 * Tombstone a partial assistant message (e.g. interrupted mid-stream with an
 * invalid or unclosed thinking signature) so streaming fallback excludes it.
 */
export function tombstonePartialAssistantMessage<T extends ApiMessageLike>(
  msg: T,
  reason = "partial_assistant_invalid_thinking",
): T & { tombstoned: true; metadata: Record<string, unknown> & { tombstoned: true; tombstoneReason: string } } {
  const clone: ApiMessageLike = { ...msg, tombstoned: true };
  delete clone.thinking;
  delete clone.thinkingSignature;
  if (Array.isArray(clone.content)) {
    clone.content = clone.content.filter((b) => !b || b.type !== "thinking");
  }
  clone.metadata = {
    ...(clone.metadata ?? {}),
    tombstoned: true,
    tombstoneReason: reason,
  };
  return clone as T & { tombstoned: true; metadata: Record<string, unknown> & { tombstoned: true; tombstoneReason: string } };
}

/** True when a message has been tombstoned by `tombstonePartialAssistantMessage`. */
export function isTombstonedMessage(msg: ApiMessageLike | null | undefined): boolean {
  if (!msg || typeof msg !== "object") return false;
  if (msg.tombstoned === true) return true;
  return msg.metadata?.tombstoned === true;
}

function errorTextFromUnknown(err: unknown): string {
  if (err === undefined || err === null) return "";
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  if (typeof err === "object") {
    const rec = err as Record<string, unknown>;
    const parts: string[] = [];
    for (const k of ["code", "type", "error", "message"]) {
      if (typeof rec[k] === "string") parts.push(rec[k] as string);
    }
    if (rec.error && typeof rec.error === "object") {
      const inner = rec.error as Record<string, unknown>;
      for (const k of ["code", "type", "message"]) {
        if (typeof inner[k] === "string") parts.push(inner[k] as string);
      }
    }
    return parts.join(" ");
  }
  return String(err);
}

function resolveStripBlockTypes(opts: NormalizeMessagesOptions): Set<string> {
  const result = new Set<string>();
  for (const t of opts.stripBlockTypes ?? []) {
    if (t && t.trim() !== "") result.add(t.trim());
  }
  if (opts.lastError === undefined || opts.lastError === null) return result;

  const rawText = errorTextFromUnknown(opts.lastError).toLowerCase();
  if (rawText === "") return result;

  const entries: Array<[string, readonly string[]]> = [];
  if (opts.errorStripTargets instanceof Map) {
    for (const [k, v] of opts.errorStripTargets.entries()) entries.push([k, v]);
  } else if (opts.errorStripTargets) {
    for (const [k, v] of Object.entries(opts.errorStripTargets)) entries.push([k, v]);
  } else {
    for (const [k, v] of Object.entries(DEFAULT_ERROR_STRIP_TARGETS)) entries.push([k, v]);
  }

  for (const [key, blockTypes] of entries) {
    const normKey = key.toLowerCase();
    const spaceKey = normKey.replace(/_/g, " ");
    const matched =
      rawText.includes(normKey) ||
      rawText.includes(spaceKey) ||
      (normKey === "pdf_too_large" && /\b(pdf|document)\b.*\b(too large|exceeds|limit|size)\b/i.test(rawText)) ||
      (normKey === "document_too_large" && /\b(pdf|document)\b.*\b(too large|exceeds|limit|size)\b/i.test(rawText)) ||
      (normKey === "image_too_large" && /\bimage\b.*\b(too large|exceeds|limit|size)\b/i.test(rawText));
    if (matched) {
      for (const bt of blockTypes) result.add(bt);
    }
  }
  return result;
}

function toContentBlocks(content: string | ApiContentBlock[]): ApiContentBlock[] {
  if (typeof content === "string") {
    return content.trim() === "" ? [] : [{ type: "text", text: content }];
  }
  return Array.isArray(content) ? content.filter((b): b is ApiContentBlock => Boolean(b)) : [];
}

function sanitizeMessageBlocks(msg: ApiMessageLike): ApiMessageLike | undefined {
  if (isTombstonedMessage(msg)) return undefined;

  const clone: ApiMessageLike = { ...msg };

  // Unconditional error tool-result image stripping (for role === "tool" with isError/is_error)
  const isErrorToolMsg = clone.role === "tool" && (clone.isError === true || clone.is_error === true);
  if (isErrorToolMsg && Array.isArray(clone.content)) {
    clone.content = sanitizeErrorToolResultContent(clone.content);
  }

  // Sanitize array content blocks (nested tool_result blocks + orphaned thinking blocks)
  if (Array.isArray(clone.content)) {
    let blocks = clone.content
      .filter((b): b is ApiContentBlock => Boolean(b))
      .map((block) => {
        if (block.type === "tool_result" && (block.is_error === true || block.isError === true) && Array.isArray(block.content)) {
          return { ...block, content: sanitizeErrorToolResultContent(block.content) };
        }
        return block;
      });

    // Drop empty/whitespace-only text blocks
    blocks = blocks.filter((block) => !(block.type === "text" && !isNonEmptyString(block.text)));

    if (clone.role === "assistant") {
      // Strip unsigned thinking blocks
      blocks = blocks.filter((block) => !isThinkingBlock(block) || isValidSignedThinkingBlock(block));
      // Strip orphaned thinking blocks when no substantive content (text / tool_use / redacted_thinking) follows
      const hasNonThinking =
        blocks.some((b) => !isThinkingBlock(b)) || (Array.isArray(clone.toolCalls) && clone.toolCalls.length > 0);
      if (!hasNonThinking) {
        blocks = blocks.filter((b) => !isThinkingBlock(b));
      }
    }

    clone.content = blocks;
  }

  // Clean assistant top-level thinking fields
  if (clone.role === "assistant") {
    const hasValidTopThinking = isNonEmptyString(clone.thinking) && isNonEmptyString(clone.thinkingSignature);
    if (!hasValidTopThinking) {
      delete clone.thinking;
      delete clone.thinkingSignature;
    }
    const hasBodyContent =
      (typeof clone.content === "string" ? isNonEmptyString(clone.content) : clone.content.length > 0) ||
      (Array.isArray(clone.toolCalls) && clone.toolCalls.length > 0) ||
      isNonEmptyString(clone.redactedThinking);
    if (!hasBodyContent) {
      // Orphaned thinking-only or completely empty assistant message -> strip
      return undefined;
    }
    return clone;
  }

  // Strip empty/whitespace-only messages for user/system/tool
  const hasContent = typeof clone.content === "string" ? isNonEmptyString(clone.content) : clone.content.length > 0;
  if (!hasContent) return undefined;
  return clone;
}

function mergeUserMessages(a: ApiMessageLike, b: ApiMessageLike): ApiMessageLike {
  if (typeof a.content === "string" && typeof b.content === "string") {
    return { ...a, content: `${a.content}\n\n${b.content}` };
  }
  const mergedBlocks = [...toContentBlocks(a.content), ...toContentBlocks(b.content)];
  return { ...a, content: mergedBlocks };
}

/**
 * Single-pass API-boundary message sanitizer:
 *  (a) Applies `errorStripTargets` to strip oversized media blocks (e.g. `document`, `image`)
 *      from the preceding user message.
 *  (b) Unconditionally sanitizes `isError` tool results via `sanitizeErrorToolResultContent`.
 *  (c) Strips tombstoned messages, orphaned/unsigned thinking blocks, and empty/whitespace-only messages.
 *  (d) Merges consecutive `user` messages for Bedrock/Anthropic alternating-role compatibility.
 */
export function normalizeMessagesForAPI<T extends ApiMessageLike>(
  messages: readonly T[],
  opts: NormalizeMessagesOptions = {},
): T[] {
  const mergeUsers = opts.mergeConsecutiveUsers ?? true;
  const stripTypes = resolveStripBlockTypes(opts);

  // Identify the last user message index eligible for errorStripTargets stripping.
  let lastUserIdx = -1;
  if (stripTypes.size > 0) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m && m.role === "user" && !isTombstonedMessage(m)) {
        lastUserIdx = i;
        break;
      }
    }
  }

  const out: ApiMessageLike[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const raw = messages[i];
    if (!raw) continue;

    let candidate: ApiMessageLike = raw;
    if (i === lastUserIdx && stripTypes.size > 0 && Array.isArray(raw.content)) {
      const stripped = raw.content.filter((b) => !b || !stripTypes.has(b.type));
      candidate = { ...raw, content: stripped };
    }

    const cleaned = sanitizeMessageBlocks(candidate);
    if (!cleaned) continue;

    if (mergeUsers && cleaned.role === "user" && out.length > 0 && out[out.length - 1]!.role === "user") {
      out[out.length - 1] = mergeUserMessages(out[out.length - 1]!, cleaned);
    } else {
      out.push(cleaned);
    }
  }

  if (opts?.repairToolIds === false) return out as T[];
  return repairOrphanToolResults(deduplicateToolCallIds(out)) as T[];
}

/**
 * Deterministically disambiguate duplicate `toolCalls[].id` values across
 * assistant messages and rewrite matching downstream `tool` / `tool_result`
 * references in lockstep so providers never reject replay with HTTP 400.
 */
export function deduplicateToolCallIds<T extends ApiMessageLike>(messages: readonly T[]): T[] {
  const seen = new Set<string>();
  const activeRemap = new Map<string, string>();
  const out: ApiMessageLike[] = [];

  for (const msg of messages) {
    if (!msg) continue;
    if (msg.role === "assistant" && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
      let changed = false;
      const nextCalls = msg.toolCalls.map((tc) => {
        const orig = tc.id;
        if (!seen.has(orig)) {
          seen.add(orig);
          activeRemap.delete(orig);
          return tc;
        }
        changed = true;
        let suffix = 2;
        let candidate = `${orig}__dup${suffix}`;
        while (seen.has(candidate)) {
          suffix += 1;
          candidate = `${orig}__dup${suffix}`;
        }
        seen.add(candidate);
        activeRemap.set(orig, candidate);
        return { ...tc, id: candidate };
      });
      out.push(changed ? { ...msg, toolCalls: nextCalls } : msg);
      continue;
    }

    if (msg.role === "tool" && typeof msg.toolCallId === "string" && activeRemap.has(msg.toolCallId)) {
      out.push({ ...msg, toolCallId: activeRemap.get(msg.toolCallId)! });
      continue;
    }

    if (Array.isArray(msg.content) && activeRemap.size > 0) {
      let blockChanged = false;
      const nextBlocks = msg.content.map((b) => {
        if (b && b.type === "tool_result" && typeof b.tool_use_id === "string" && activeRemap.has(b.tool_use_id)) {
          blockChanged = true;
          return { ...b, tool_use_id: activeRemap.get(b.tool_use_id)! };
        }
        return b;
      });
      out.push(blockChanged ? { ...msg, content: nextBlocks } : msg);
      continue;
    }

    out.push(msg);
  }
  return out as T[];
}

/**
 * Convert orphan `role: "tool"` messages (whose `toolCallId` does not match any
 * preceding assistant `toolCalls[].id`) into `user` context messages so strict
 * providers never reject replay with HTTP 400 unexpected `tool_result`.
 */
export function repairOrphanToolResults<T extends ApiMessageLike>(messages: readonly T[]): T[] {
  const knownCallIds = new Set<string>();
  const out: ApiMessageLike[] = [];

  for (const msg of messages) {
    if (!msg) continue;
    if (msg.role === "assistant") {
      if (Array.isArray(msg.toolCalls)) {
        for (const tc of msg.toolCalls) {
          if (typeof tc.id === "string" && tc.id !== "") knownCallIds.add(tc.id);
        }
      }
      if (Array.isArray(msg.content)) {
        for (const b of msg.content) {
          if (b && b.type === "tool_use" && typeof b.id === "string" && b.id !== "") {
            knownCallIds.add(b.id);
          }
        }
      }
      out.push(msg);
      continue;
    }

    if (msg.role === "tool") {
      const id = typeof msg.toolCallId === "string" ? msg.toolCallId : "";
      if (id === "" || !knownCallIds.has(id)) {
        const bodyText =
          typeof msg.content === "string"
            ? msg.content
            : Array.isArray(msg.content)
              ? msg.content
                  .map((b) => (typeof b?.text === "string" ? b.text : ""))
                  .filter(Boolean)
                  .join("\n")
              : "";
        const label = msg.toolName ? `${msg.toolName} (${id || "unknown"})` : id || "unknown";
        out.push({
          role: "user",
          content: `[orphan tool result for ${label}]\n${bodyText}`.trim(),
        });
        continue;
      }
    }

    out.push(msg);
  }
  return out as T[];
}

/* ---------------- Recoverable API error classification & gate ---------------- */

const RECOVERABLE_PATTERNS: readonly RegExp[] = [
  // Prompt Too Long (PTL) / context window exceeded
  /\bcontext_window_exceeded\b/i,
  /\bcontext_length_exceeded\b/i,
  /\bprompt is too long\b/i,
  /\binput is too long\b/i,
  /\bmaximum context length\b/i,
  /\btoken limit exceeded\b/i,
  /\btoo many tokens\b/i,
  // max_output_tokens
  /\bmax_output_tokens\b/i,
  /\bmax_tokens\b.*\b(exceeded|reached|limit|too large)\b/i,
  /\boutput\b.*\bmax_tokens\b/i,
  // Media too large (image / pdf / document / 413 payload too large)
  /\bmedia_too_large\b/i,
  /\b(image|pdf|document)\b.*\b(too large|exceeds|size limit)\b/i,
  /\bimage_too_large\b/i,
  /\bpdf_too_large\b/i,
  /\bdocument_too_large\b/i,
  /\brequest entity too large\b/i,
  /\bpayload too large\b/i,
];

/**
 * True when an API error is recoverable via compaction, output-token adjustment,
 * or media stripping (PTL, max_output_tokens, media-too-large).
 */
export function isRecoverableApiError(err: unknown): boolean {
  if (err === undefined || err === null) return false;
  if (typeof err === "object") {
    const rec = err as Record<string, unknown>;
    if (rec.status === 413 || rec.statusCode === 413) return true;
    if (rec.code === "CONTEXT_WINDOW_EXCEEDED" || rec.code === "IMAGE_OFFLOAD_REQUIRED") return true;
    if (rec.stopReason === "max_tokens" || rec.stop_reason === "max_tokens") return true;
  }
  const text = errorTextFromUnknown(err);
  if (text === "") return false;
  return RECOVERABLE_PATTERNS.some((re) => re.test(text));
}

export interface RecoverableErrorGateOptions {
  /** Max recoverable errors to withhold before emitting to caller (default: 2). */
  maxRecoveryAttempts?: number;
}

export interface RecoverableErrorGateDecision {
  action: "withhold" | "emit";
  recoverable: boolean;
  attempt: number;
  withheldCount: number;
}

/**
 * Withholds recoverable API errors (PTL, max_output_tokens, media-too-large)
 * from `-p`/SDK callers until compaction/recovery is proven to fail.
 */
export class RecoverableErrorGate {
  readonly maxRecoveryAttempts: number;
  private withheldError: unknown = undefined;
  private withheldCount = 0;
  private recoveryProvenFailed = false;

  constructor(opts: RecoverableErrorGateOptions = {}) {
    this.maxRecoveryAttempts = Math.max(1, Math.floor(opts.maxRecoveryAttempts ?? 2));
  }

  evaluate(err: unknown): RecoverableErrorGateDecision {
    const recoverable = isRecoverableApiError(err);
    if (!recoverable) {
      return {
        action: "emit",
        recoverable: false,
        attempt: this.withheldCount,
        withheldCount: this.withheldCount,
      };
    }
    if (this.recoveryProvenFailed || this.withheldCount >= this.maxRecoveryAttempts) {
      this.withheldError = err;
      return {
        action: "emit",
        recoverable: true,
        attempt: this.withheldCount,
        withheldCount: this.withheldCount,
      };
    }
    this.withheldCount += 1;
    this.withheldError = err;
    return {
      action: "withhold",
      recoverable: true,
      attempt: this.withheldCount,
      withheldCount: this.withheldCount,
    };
  }

  /** Call when compaction/recovery succeeds to clear the withheld error. */
  markRecoverySucceeded(): void {
    this.withheldError = undefined;
    this.withheldCount = 0;
    this.recoveryProvenFailed = false;
  }

  /**
   * Call when compaction/recovery is proven to fail; releases and returns the
   * withheld error so the caller can surface it.
   */
  markRecoveryFailed(): unknown | undefined {
    this.recoveryProvenFailed = true;
    const err = this.withheldError;
    this.withheldError = undefined;
    return err;
  }

  hasWithheldError(): boolean {
    return this.withheldError !== undefined;
  }

  getWithheldError(): unknown | undefined {
    return this.withheldError;
  }

  reset(): void {
    this.withheldError = undefined;
    this.withheldCount = 0;
    this.recoveryProvenFailed = false;
  }
}
