/**
 * error-attribution.ts — structured subagent/tool error attribution and
 * abort salvage snippet builder (Passes 30 & 42).
 */

export type ErrorAttributionCategory =
  | "user_abort"
  | "budget_exhausted"
  | "provider_rate_limit"
  | "provider_auth"
  | "provider_transient"
  | "tool_error"
  | "unknown";

export interface AttributedError {
  category: ErrorAttributionCategory;
  retryable: boolean;
  message: string;
}

export function attributeSubagentError(
  err: unknown,
  opts?: { abortedByCaller?: boolean; budgetExhausted?: boolean },
): AttributedError {
  const message = err instanceof Error ? err.message : String(err ?? "unknown error");
  const lower = message.toLowerCase();

  if (opts?.abortedByCaller || (err instanceof Error && err.name === "AbortError") || lower.includes("aborted")) {
    return { category: "user_abort", retryable: false, message };
  }
  if (opts?.budgetExhausted || lower.includes("step budget") || lower.includes("request budget") || lower.includes("max_steps")) {
    return { category: "budget_exhausted", retryable: false, message };
  }
  if (lower.includes("429") || lower.includes("rate limit") || lower.includes("too many requests") || lower.includes("overloaded")) {
    return { category: "provider_rate_limit", retryable: true, message };
  }
  if (lower.includes("401") || lower.includes("403") || lower.includes("unauthorized") || lower.includes("invalid api key")) {
    return { category: "provider_auth", retryable: false, message };
  }
  if (lower.includes("timeout") || lower.includes("econnreset") || lower.includes("etimedout") || lower.includes("503") || lower.includes("502")) {
    return { category: "provider_transient", retryable: true, message };
  }
  if (lower.includes("tool ") || lower.includes("enoent") || lower.includes("eacces") || lower.includes("denied by policy")) {
    return { category: "tool_error", retryable: false, message };
  }
  return { category: "unknown", retryable: false, message };
}

/**
 * Salvage the tail of partial subagent output when aborted or timed out so
 * the parent turn retains verified progress instead of losing all work.
 */
export function buildAbortSalvageSnippet(partialText: string, maxChars = 1200): string {
  const trimmed = partialText.trim();
  if (!trimmed) return "";
  if (trimmed.length <= maxChars) return trimmed;
  return `...[earlier output omitted]\n${trimmed.slice(-maxChars)}`;
}
