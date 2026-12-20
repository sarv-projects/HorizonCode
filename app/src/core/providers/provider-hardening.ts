/**
 * provider-hardening.ts — Vertex regional-404 -> global fallback, Google RPC
 * RetryInfo parsing, Anthropic rejected-beta cache, OpenAI in-band HTTP-200
 * stream error & content-filter normalization, and NODE_EXTRA_CA_CERTS helper
 * (Passes 26, 27, 28, 38).
 */

import { accessSync, constants as fsConstants } from "node:fs";

const VERTEX_HOST_SUFFIX = ["aiplatform", "googleapis", "com"].join(".");

/**
 * True when a Vertex AI regional endpoint returns HTTP 404 for a model that
 * may only be published on the `global` endpoint.
 */
export function isVertexRegional404(status: number, body: string, url: string): boolean {
  if (status !== 404) return false;
  if (!url.toLowerCase().includes(VERTEX_HOST_SUFFIX)) return false;
  if (/\/locations\/global\//i.test(url)) return false;
  return /not found|publisher model|was not found/i.test(body);
}

/**
 * Rewrite a regional Vertex AI endpoint URL to the `global` endpoint.
 */
export function resolveVertexGlobalFallbackUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    const regionalSuffix = `-${VERTEX_HOST_SUFFIX}`;
    if (!parsed.hostname.toLowerCase().endsWith(regionalSuffix)) return null;
    parsed.hostname = VERTEX_HOST_SUFFIX;
    parsed.pathname = parsed.pathname.replace(/\/locations\/[^/]+\//i, "/locations/global/");
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Extract retry delay in milliseconds from a Google RPC 429 error body
 * containing a `google.rpc.RetryInfo` detail entry.
 */
export function extractGoogleRpcRetryDelayMs(body: string): number | null {
  try {
    const parsed = JSON.parse(body) as {
      error?: { details?: Array<{ "@type"?: string; retryDelay?: string }> };
    };
    const details = parsed?.error?.details;
    if (!Array.isArray(details)) return null;
    for (const d of details) {
      if (d && typeof d.retryDelay === "string" && d["@type"]?.includes("RetryInfo")) {
        const m = d.retryDelay.trim().match(/^(\d+(?:\.\d+)?)s$/i);
        if (m?.[1]) {
          const ms = Math.ceil(Number(m[1]) * 1000);
          if (Number.isFinite(ms) && ms > 0) return ms;
        }
      }
    }
  } catch {
    // Non-JSON body
  }
  return null;
}

/**
 * Cache of Anthropic `anthropic-beta` flags rejected by the server/account so
 * retries strip rejected flags instead of looping on HTTP 400.
 */
export class RejectedBetaCache {
  private readonly rejected = new Set<string>();

  recordRejection(status: number, body: string, sentBetas: readonly string[]): string[] {
    if (status !== 400 || sentBetas.length === 0) return [];
    const lower = body.toLowerCase();
    if (!lower.includes("beta") && !lower.includes("anthropic-beta")) return [];
    const newlyRejected: string[] = [];
    for (const flag of sentBetas) {
      if (lower.includes(flag.toLowerCase())) {
        if (!this.rejected.has(flag)) {
          this.rejected.add(flag);
          newlyRejected.push(flag);
        }
      }
    }
    return newlyRejected;
  }

  filter(betas: readonly string[]): string[] {
    return betas.filter((b) => !this.rejected.has(b));
  }

  size(): number {
    return this.rejected.size;
  }
}

export interface InBandStreamError {
  message: string;
  code?: string;
  type?: string;
  retryableWithoutState?: boolean;
}

/**
 * Detect HTTP-200 in-band SSE error payloads from OpenAI-compatible streams
 * (including `previous_response_not_found` and `invalid_encrypted_content`).
 */
export function parseOpenAiInBandStreamError(payload: unknown): InBandStreamError | null {
  if (!payload || typeof payload !== "object") return null;
  const obj = payload as Record<string, unknown>;
  const errObj =
    obj.error && typeof obj.error === "object"
      ? (obj.error as Record<string, unknown>)
      : obj.type === "error" && obj.message
        ? obj
        : null;
  if (!errObj) return null;

  const message = typeof errObj.message === "string" ? errObj.message : JSON.stringify(errObj);
  const code = typeof errObj.code === "string" ? errObj.code : undefined;
  const type = typeof errObj.type === "string" ? errObj.type : undefined;
  const combined = `${code ?? ""} ${type ?? ""} ${message}`.toLowerCase();
  const retryableWithoutState =
    combined.includes("previous_response_not_found") ||
    combined.includes("invalid_encrypted_content");
  return { message, code, type, retryableWithoutState };
}

/**
 * Normalize provider stop reasons so `content_filter` maps cleanly to
 * `"content-blocked"` instead of looking like a normal completion.
 */
export function normalizeStopReason(raw: string | null | undefined): string {
  const s = (raw ?? "").trim().toLowerCase();
  if (s === "content_filter" || s === "safety" || s === "recitation" || s === "blocklist") {
    return "content-blocked";
  }
  return s || "end";
}

/**
 * Return the verified readable path from `NODE_EXTRA_CA_CERTS` (Pass 26 TLS
 * shim helper) or `null` when unset or unreadable.
 */
export function resolveExtraCaCertsPath(env: Record<string, string | undefined> = process.env): string | null {
  const raw = env.NODE_EXTRA_CA_CERTS?.trim();
  if (!raw) return null;
  try {
    accessSync(raw, fsConstants.R_OK);
    return raw;
  } catch {
    return null;
  }
}
