/**
 * failure-codes.ts — classify provider HTTP failures (internal design spec §8 #12 HorizonCode implementation).
 *
 * Regex message routes are ported in reduced form per HorizonCode error
 * helpers and HorizonCode retry routing: one closed code union in contracts.ts.
 */

import type { ProviderFailureCode } from "../../contracts";

/** Closed union cardinality for doctor / status (internal design spec §8 #12). */
export const PROVIDER_FAILURE_CODE_NAMES: readonly ProviderFailureCode[] = [
  "NO_ADAPTER",
  "MISSING_CREDENTIAL",
  "INVALID_CREDENTIAL",
  "AUTH",
  "RATE_LIMIT",
  "OVERLOADED",
  "TRANSIENT",
  "CONTEXT_WINDOW_EXCEEDED",
  "QUOTA",
  "ACCOUNT_QUOTA",
  "EMPTY_RESPONSE",
  "IMAGE_OFFLOAD_REQUIRED",
  "UNKNOWN",
];

/** Prefix for stderr/TUI when a provider error carries a classified code. */
export function formatProviderFailureMessage(message: string, code?: ProviderFailureCode): string {
  if (code === undefined) return message;
  return `[${code}] ${message}`;
}

export function summarizeProviderFailureCodes(): string {
  return `${PROVIDER_FAILURE_CODE_NAMES.length} closed codes; classifyProviderFailure + retryAttemptsForFailureCode (openai-compat + anthropic + ollama + google HTTP/SSE)`;
}

/** Broader context-overflow phrases (per HorizonCode `provider-error.ts` patterns). */
const CTX_WINDOW =
  /context.?window|maximum.?context|prompt(?: is)? too.?long|prompt (?:exceeds max length|超长)|input.?too.?long|input(?: \(\d+ tokens\))? is longer than the model'?s context length|too.?many.?tokens|max(?:imum)?_?(?:prompt|context)_?tokens|exceeds (?:the )?(?:model'?s )?maximum context length|input token count.*exceeds the maximum|input tokens exceeds? the model'?s? context limit|exceeded this model context window limit|number of input tokens exceeds maximum length|tokens in request more than max tokens allowed|maximum context length is \d+ tokens|requested input length \d+ exceeds maximum input length|exceeds (?:the )?maximum allowed input length|exceeds the available context size|greater than the context length|`inputs` tokens \+ `max_new_tokens` must be <= \d+|too large for the model'?s configured input limit|too large for model with \d+ maximum context length|token limit exceeded|reduce the length of the messages|context_length_exceeded|model_context_window_exceeded/i;
/** Explicit provider error codes that mean context overflow regardless of phrasing. */
const CTX_CODES = /context_length_exceeded|model_context_window_exceeded|request_too_large|request entity too large/i;
/**
 * Throttle / account-cap / byte-size cap phrasing must never be read as token
 * context overflow. A 429 body saying "too many tokens processed" is a rate
 * limit, and a 64 MiB HTTP 413 body cap is payload-too-large — compaction cannot
 * fix either (HorizonCode `provider-error.ts` exclusions).
 */
const CTX_EXCLUSIONS =
  /rate.?limit|too.?many.?requests|throttl|too.?many.?tokens(?: per day)?,? please wait|max[_ ]tokens must be less than|\brequest size exceeds the limit of\b|\brequest bodies must be at most\b/i;

const PAYLOAD_TOO_LARGE =
  /\bdecoded body exceeds \d+ bytes\b|\brequest bodies must be at most \d+(?:\.\d+)?\s*(?:b|bytes|kb|kib|mb|mib|gb|gib)\b|\bmessage size \(\d+ bytes\) exceeds [\d.]+\s*mb limit\b|\brequest size exceeds the limit of\b|\bexceeds the body size limit\b|\buse a smaller request size\b/i;

const MEDIA_LIMIT =
  /\btoo_many_(?:images|videos|pdfs|audios)\b|\btoo many (?:images?|pdfs?|videos?|audios?|media files?)\b(?!\s*(?:pages?|tokens?|pixels?|px|bytes?))|\btoo much media\b|\b(?:image|pdf|video|audio) count exceeds (?:the )?(?:max(?:imum)?|limit)\b/i;

const AUTH_MSG =
  /\b(?:authentication_error|permission_error|permission_denied|api_key_invalid)\b/i;

const QUOTA =
  /quota.?exceeded|insufficient.?(?:quota|credits?)|billing(?:_error)?|credit.?balance|creditlimitexceeded|usage.?limit|usage_not_included|budgetlimiterror|gousagelimiterror|freeusagelimiterror|freelimitgoactiveerror/i;
const ACCOUNT_QUOTA = /account.?(?:quota|limit)|organization.?(?:quota|limit)/i;
const OVERLOAD =
  /overloaded(?:_error)?|capacity|temporarily.?unavailable|high.?demand|ServiceUnavailableException|ModelNotReadyException/i;
const RATE_LIMIT_MSG = /rate_limit_error|ThrottlingException|RESOURCE_EXHAUSTED|too.?many.?requests/i;

/** True when the provider rejected request byte size rather than token context length. */
export function isPayloadTooLargeMessage(body: string): boolean {
  return PAYLOAD_TOO_LARGE.test(body);
}

/** True when the provider rejected the number of attached images/PDFs/videos/audios. */
export function isMediaLimitMessage(body: string): boolean {
  return MEDIA_LIMIT.test(body);
}

const MISMATCHED_ENTITLEMENT_RE =
  /\b(?:model(?:_|\s+)not(?:_|\s+)(?:enabled|allowed|available|entitled|accessible)|does not have access to (?:this )?model|not (?:authorized|entitled) (?:to use|for) (?:this )?model|upgrade your (?:plan|subscription|tier) to access|plan does not include)\b/i;

const COPILOT_POLICY_DENIAL_RE =
  /\b(?:copilot.*(?:policy|disabled|blocked|excluded|not enabled)|content(?:_|\s+)exclusion|disabled by your organization|blocked by (?:organization|enterprise) policy)\b/i;

/**
 * True when a 400/403/404 response indicates the account lacks entitlement for
 * a specific model/tier (distinct from an invalid/expired API credential).
 */
export function isMismatchedModelEntitlementDenial(status: number, body: string): boolean {
  if (status !== 400 && status !== 403 && status !== 404) return false;
  return MISMATCHED_ENTITLEMENT_RE.test(body);
}

/** True when GitHub Copilot rejected a request due to org/enterprise policy or content exclusion. */
export function isGitHubCopilotPolicyDenial(status: number, body: string): boolean {
  if (status !== 400 && status !== 403 && status !== 422) return false;
  return COPILOT_POLICY_DENIAL_RE.test(body);
}

/** True when an HTTP 413 response reflects a raw payload byte cap rather than token overflow. */
export function isStalePayloadTooLarge(status: number, body: string): boolean {
  return status === 413 && isPayloadTooLargeMessage(body);
}

function scanMessage(body: string): ProviderFailureCode | undefined {
  const t = body.length > 4000 ? body.slice(0, 4000) : body;
  if (ACCOUNT_QUOTA.test(t)) return "ACCOUNT_QUOTA";
  if (MEDIA_LIMIT.test(t)) return "IMAGE_OFFLOAD_REQUIRED";
  if (!CTX_EXCLUSIONS.test(t) && (CTX_WINDOW.test(t) || CTX_CODES.test(t))) return "CONTEXT_WINDOW_EXCEEDED";
  if (QUOTA.test(t)) return "QUOTA";
  if (RATE_LIMIT_MSG.test(t)) return "RATE_LIMIT";
  if (AUTH_MSG.test(t)) return "AUTH";
  if (OVERLOAD.test(t)) return "OVERLOADED";
  return undefined;
}

/** Map an HTTP status and optional response body to a stable failure code. */
export function classifyProviderFailure(status: number, body?: string): ProviderFailureCode {
  const text = typeof body === "string" ? body : "";
  // 429 is first: throttles and account caps share the status, and their bodies
  // frequently contain overflow-looking phrases ("too many tokens processed").
  // Compaction cannot help, and the retry policy must still see a rate limit.
  if (status === 429) {
    if (ACCOUNT_QUOTA.test(text)) return "ACCOUNT_QUOTA";
    if (QUOTA.test(text)) return "QUOTA";
    // An explicit overload body keeps the historical OVERLOADED taxonomy;
    // throttle phrasing (including "too many tokens") stays RATE_LIMIT.
    if (OVERLOAD.test(text)) return "OVERLOADED";
    return "RATE_LIMIT";
  }
  const fromMsg = text !== "" ? scanMessage(text) : undefined;
  if (fromMsg !== undefined) return fromMsg;
  if (status === 401) return "AUTH";
  if (status === 403) return "AUTH";
  if (status === 404 || status === 410) return "NO_ADAPTER";
  if (status === 408 || status === 409 || status === 425) return "TRANSIENT";
  if (status === 529) return "OVERLOADED";
  if (status >= 500) return "TRANSIENT";
  if (status === 413) return isPayloadTooLargeMessage(text) ? "UNKNOWN" : "CONTEXT_WINDOW_EXCEEDED";
  // 402 Payment Required: billing/credit exhaustion is terminal, never retry
  // (HorizonCode ExInfo special-case, ruling **1270**).
  if (status === 402) return "QUOTA";
  return "UNKNOWN";
}

/** Codes worth another attempt at the HTTP layer (request phase only). */
export function isRetryableFailureCode(code: ProviderFailureCode): boolean {
  return code === "RATE_LIMIT" || code === "OVERLOADED" || code === "TRANSIENT";
}

/** Tighter attempt budget for failures that will not clear on retry. */
export function retryAttemptsForFailureCode(
  code: ProviderFailureCode | undefined,
  defaultAttempts: number,
): number {
  const base = Math.max(1, Math.floor(defaultAttempts));
  if (code === undefined) return base;
  if (code === "RATE_LIMIT" || code === "OVERLOADED" || code === "TRANSIENT") return base;
  if (
    code === "AUTH" ||
    code === "MISSING_CREDENTIAL" ||
    code === "INVALID_CREDENTIAL" ||
    code === "CONTEXT_WINDOW_EXCEEDED" ||
    code === "QUOTA" ||
    code === "ACCOUNT_QUOTA" ||
    code === "NO_ADAPTER" ||
    code === "EMPTY_RESPONSE" ||
    code === "IMAGE_OFFLOAD_REQUIRED"
  ) {
    return 1;
  }
  return base;
}
