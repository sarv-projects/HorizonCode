/**
 * typed-retry-policy.ts — port of HorizonCode RetryPolicy (Tier 1 #1) +
 * Track B dual network retry schedule, TLS cert no-retry guard, and
 * `x-should-retry` header honoring.
 *
 * Pure decision layer — no network, no authority, no contract change.
 */

import type { ProviderFailureCode } from "../../contracts";

export type RetryPolicy = "never" | "server_directed" | "backoff" | "fall_back_to_http";

const MAX_BACKOFF_MS = 20_000;

/** 1-hour sliding window for unreachable-network retries (separate from general API budget). */
export const UNREACHABLE_WINDOW_MS = 60 * 60 * 1000;
export const DEFAULT_MAX_API_RETRIES = 4;
export const DEFAULT_MAX_UNREACHABLE_RETRIES_PER_WINDOW = 120;

export const UNREACHABLE_NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "ECONNREFUSED",
  "EHOSTUNREACH",
]);

export const TLS_CERT_ERROR_CODES: ReadonlySet<string> = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_REVOKED",
  "CERT_UNTRUSTED",
  "CERT_REJECTED",
]);

/** Map a classified HorizonCode failure code to the HorizonCode policy variant. */
export function retryPolicyForCode(code: ProviderFailureCode | undefined): RetryPolicy {
  switch (code) {
    case "AUTH":
    case "MISSING_CREDENTIAL":
    case "INVALID_CREDENTIAL":
    case "QUOTA":
    case "ACCOUNT_QUOTA":
    case "CONTEXT_WINDOW_EXCEEDED":
    case "NO_ADAPTER":
    case "EMPTY_RESPONSE":
    case "IMAGE_OFFLOAD_REQUIRED":
      return "never";
    case "RATE_LIMIT":
    case "OVERLOADED":
      return "server_directed";
    default:
      // TRANSIENT and UNKNOWN get a local backoff; UNKNOWN is conservative
      // because it is not a proven-terminal error.
      return "backoff";
  }
}

/**
 * Delay before the given (1-based) retry, or `null` for a terminal error.
 * `serverDelayMs` is the parsed `Retry-After`. Faithful to HorizonCode: `never`
 * never delays; `server_directed` refuses without server advice; `backoff`
 * and `fall_back_to_http` use server advice when present, else backoff.
 */
export function retryDelayFor(
  policy: RetryPolicy,
  retryCount: number,
  serverDelayMs: number | undefined,
): number | null {
  if (policy === "never") return null;
  const hasServerDelay = serverDelayMs !== undefined && Number.isFinite(serverDelayMs) && serverDelayMs > 0;
  if (policy === "server_directed") {
    return hasServerDelay ? serverDelayMs : null;
  }
  if (hasServerDelay) return serverDelayMs;
  const step = Number.isFinite(retryCount) ? Math.max(1, Math.floor(retryCount)) : 1;
  return Math.min(MAX_BACKOFF_MS, 500 * 2 ** (step - 1));
}

/* ---------------- Dual network retry schedule & guards ---------------- */

export type RetryHeaderInput = Headers | Readonly<Record<string, string | undefined>> | null | undefined;

function extractErrorCodesAndMessages(err: unknown): { codes: string[]; messages: string[] } {
  const codes: string[] = [];
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur !== undefined && cur !== null && !seen.has(cur) && seen.size < 8) {
    seen.add(cur);
    if (typeof cur === "string") {
      messages.push(cur);
      break;
    }
    if (typeof cur === "object") {
      const rec = cur as Record<string, unknown>;
      if (typeof rec.code === "string" && rec.code.trim() !== "") {
        codes.push(rec.code.trim().toUpperCase());
      }
      if (typeof rec.message === "string" && rec.message.trim() !== "") {
        messages.push(rec.message);
      }
      cur = rec.cause;
    } else {
      break;
    }
  }
  return { codes, messages };
}

/** True for TLS / certificate validation failures that must NEVER be retried. */
export function isTlsCertError(err: unknown): boolean {
  if (err === undefined || err === null) return false;
  const { codes, messages } = extractErrorCodesAndMessages(err);
  for (const code of codes) {
    if (code.startsWith("CERT_") || TLS_CERT_ERROR_CODES.has(code)) return true;
  }
  for (const msg of messages) {
    const upper = msg.toUpperCase();
    if (
      /\bCERT_[A-Z0-9_]+\b/.test(upper) ||
      upper.includes("UNABLE_TO_VERIFY_LEAF_SIGNATURE") ||
      upper.includes("DEPTH_ZERO_SELF_SIGNED_CERT") ||
      upper.includes("ERR_TLS_CERT_ALTNAME_INVALID") ||
      upper.includes("SELF_SIGNED_CERT_IN_CHAIN")
    ) {
      return true;
    }
  }
  return false;
}

/** True for unreachable-network errors routed to the separate 1-hour sliding budget. */
export function isUnreachableNetworkError(err: unknown): boolean {
  if (err === undefined || err === null) return false;
  if (isTlsCertError(err)) return false;
  const { codes, messages } = extractErrorCodesAndMessages(err);
  for (const code of codes) {
    if (UNREACHABLE_NETWORK_ERROR_CODES.has(code)) return true;
  }
  for (const msg of messages) {
    const upper = msg.toUpperCase();
    for (const code of UNREACHABLE_NETWORK_ERROR_CODES) {
      if (upper.includes(code)) return true;
    }
  }
  return false;
}

/** Parse `x-should-retry: true|false` header when present; undefined otherwise. */
export function parseShouldRetryHeader(headers: RetryHeaderInput): boolean | undefined {
  if (!headers) return undefined;
  let raw: string | null | undefined;
  if (typeof (headers as Headers).get === "function") {
    raw = (headers as Headers).get("x-should-retry");
  } else {
    for (const [k, v] of Object.entries(headers as Record<string, string | undefined>)) {
      if (k.toLowerCase() === "x-should-retry") {
        raw = v;
        break;
      }
    }
  }
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  return undefined;
}

export interface DualRetryScheduleOptions {
  maxApiRetries?: number;
  unreachableWindowMs?: number;
  maxUnreachableRetries?: number;
  now?: () => number;
}

export interface DualRetryInput {
  error?: unknown;
  status?: number;
  code?: ProviderFailureCode;
  headers?: RetryHeaderInput;
  serverDelayMs?: number;
  nowMs?: number;
}

export interface DualRetryDecision {
  shouldRetry: boolean;
  bucket: "api" | "network_unreachable" | "none";
  delayMs: number | null;
  reason: string;
  apiAttemptsUsed: number;
  unreachableAttemptsInWindow: number;
}

/**
 * Dual-budget retry schedule:
 * - Never retries TLS/certificate errors.
 * - Honors explicit `x-should-retry: true|false` headers when present.
 * - Routes unreachable-network errors (`ENOTFOUND`, `EAI_AGAIN`, `ENETUNREACH`,
 *   `ECONNREFUSED`, `EHOSTUNREACH`) to a separate 1-hour sliding-window budget
 *   that does NOT consume the general API retry allowance.
 */
export class DualRetrySchedule {
  readonly maxApiRetries: number;
  readonly unreachableWindowMs: number;
  readonly maxUnreachableRetries: number;
  private readonly nowFn: () => number;
  private apiAttemptsUsed = 0;
  private unreachableTimestamps: number[] = [];

  constructor(opts: DualRetryScheduleOptions = {}) {
    this.maxApiRetries = Math.max(0, Math.floor(opts.maxApiRetries ?? DEFAULT_MAX_API_RETRIES));
    this.unreachableWindowMs = Math.max(1, Math.floor(opts.unreachableWindowMs ?? UNREACHABLE_WINDOW_MS));
    this.maxUnreachableRetries = Math.max(
      0,
      Math.floor(opts.maxUnreachableRetries ?? DEFAULT_MAX_UNREACHABLE_RETRIES_PER_WINDOW),
    );
    this.nowFn = opts.now ?? (() => Date.now());
  }

  private pruneUnreachable(nowMs: number): void {
    const cutoff = nowMs - this.unreachableWindowMs;
    while (this.unreachableTimestamps.length > 0 && this.unreachableTimestamps[0]! < cutoff) {
      this.unreachableTimestamps.shift();
    }
  }

  getApiAttemptsUsed(): number {
    return this.apiAttemptsUsed;
  }

  getUnreachableAttemptsInWindow(nowMs: number = this.nowFn()): number {
    this.pruneUnreachable(nowMs);
    return this.unreachableTimestamps.length;
  }

  reset(): void {
    this.apiAttemptsUsed = 0;
    this.unreachableTimestamps = [];
  }

  decide(input: DualRetryInput): DualRetryDecision {
    const nowMs = input.nowMs ?? this.nowFn();
    this.pruneUnreachable(nowMs);

    // 1. Never retry TLS / certificate errors.
    if (isTlsCertError(input.error)) {
      return {
        shouldRetry: false,
        bucket: "none",
        delayMs: null,
        reason: "tls_cert_error",
        apiAttemptsUsed: this.apiAttemptsUsed,
        unreachableAttemptsInWindow: this.unreachableTimestamps.length,
      };
    }

    // 2. Honor explicit x-should-retry header when present.
    const headerOverride = parseShouldRetryHeader(input.headers);
    if (headerOverride === false) {
      return {
        shouldRetry: false,
        bucket: "none",
        delayMs: null,
        reason: "header_forbids_retry",
        apiAttemptsUsed: this.apiAttemptsUsed,
        unreachableAttemptsInWindow: this.unreachableTimestamps.length,
      };
    }
    if (headerOverride === true) {
      if (this.apiAttemptsUsed >= this.maxApiRetries) {
        return {
          shouldRetry: false,
          bucket: "api",
          delayMs: null,
          reason: "api_budget_exhausted",
          apiAttemptsUsed: this.apiAttemptsUsed,
          unreachableAttemptsInWindow: this.unreachableTimestamps.length,
        };
      }
      this.apiAttemptsUsed += 1;
      const delayMs = retryDelayFor("backoff", this.apiAttemptsUsed, input.serverDelayMs);
      return {
        shouldRetry: true,
        bucket: "api",
        delayMs,
        reason: "header_requests_retry",
        apiAttemptsUsed: this.apiAttemptsUsed,
        unreachableAttemptsInWindow: this.unreachableTimestamps.length,
      };
    }

    // 3. Separate unreachable-network sliding-window budget (does NOT consume API allowance).
    if (isUnreachableNetworkError(input.error)) {
      if (this.unreachableTimestamps.length >= this.maxUnreachableRetries) {
        return {
          shouldRetry: false,
          bucket: "network_unreachable",
          delayMs: null,
          reason: "unreachable_budget_exhausted",
          apiAttemptsUsed: this.apiAttemptsUsed,
          unreachableAttemptsInWindow: this.unreachableTimestamps.length,
        };
      }
      this.unreachableTimestamps.push(nowMs);
      const delayMs = retryDelayFor("backoff", this.unreachableTimestamps.length, input.serverDelayMs);
      return {
        shouldRetry: true,
        bucket: "network_unreachable",
        delayMs,
        reason: "network_unreachable",
        apiAttemptsUsed: this.apiAttemptsUsed,
        unreachableAttemptsInWindow: this.unreachableTimestamps.length,
      };
    }

    // 4. General API retry budget.
    const policy = retryPolicyForCode(input.code);
    if (this.apiAttemptsUsed >= this.maxApiRetries) {
      return {
        shouldRetry: false,
        bucket: "api",
        delayMs: null,
        reason: "api_budget_exhausted",
        apiAttemptsUsed: this.apiAttemptsUsed,
        unreachableAttemptsInWindow: this.unreachableTimestamps.length,
      };
    }
    const nextAttempt = this.apiAttemptsUsed + 1;
    const delayMs = retryDelayFor(policy, nextAttempt, input.serverDelayMs);
    if (delayMs === null) {
      return {
        shouldRetry: false,
        bucket: "none",
        delayMs: null,
        reason: `policy_${policy}`,
        apiAttemptsUsed: this.apiAttemptsUsed,
        unreachableAttemptsInWindow: this.unreachableTimestamps.length,
      };
    }
    this.apiAttemptsUsed = nextAttempt;
    return {
      shouldRetry: true,
      bucket: "api",
      delayMs,
      reason: "api_retry",
      apiAttemptsUsed: this.apiAttemptsUsed,
      unreachableAttemptsInWindow: this.unreachableTimestamps.length,
    };
  }
}

export function createDualRetrySchedule(opts: DualRetryScheduleOptions = {}): DualRetrySchedule {
  return new DualRetrySchedule(opts);
}
