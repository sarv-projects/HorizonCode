/**
 * web-fetch-hardening.ts — bot/challenge wall detection, 4096B content sniffing,
 * HTML charset prescan, and JSON-LD / __NEXT_DATA__ embedded facts extraction
 * (Passes 25 & 43). Layered alongside HorizonCode's SSRF + DNS pinning.
 */

export interface ChallengeWallResult {
  blocked: boolean;
  vendor?: "cloudflare" | "datadome" | "perimeterx" | "akamai" | "captcha";
  reason?: string;
}

export type SniffedContentKind =
  | "pdf"
  | "audio"
  | "video"
  | "feed"
  | "html"
  | "json"
  | "minified"
  | "text";

function headerGet(headers: Headers | Record<string, string>, name: string): string {
  if (typeof (headers as Headers).get === "function") {
    return ((headers as Headers).get(name) ?? "").toLowerCase();
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return String(v).toLowerCase();
  }
  return "";
}

/**
 * Detect bot-management / CAPTCHA challenge walls (Cloudflare Turnstile,
 * DataDome, PerimeterX, Akamai, generic CAPTCHA interstitials).
 */
export function detectChallengeWall(
  status: number,
  headers: Headers | Record<string, string>,
  body: string,
): ChallengeWallResult {
  const cfMitigated = headerGet(headers, "cf-mitigated");
  if (cfMitigated.includes("challenge")) {
    return { blocked: true, vendor: "cloudflare", reason: "cf-mitigated: challenge header" };
  }
  const server = headerGet(headers, "server");
  const head = body.slice(0, 8192);
  const headLower = head.toLowerCase();

  if (
    (status === 403 || status === 503 || status === 429) &&
    (server.includes("cloudflare") || headLower.includes("cf-turnstile") || headLower.includes("cdn-cgi/challenge-platform")) &&
    (headLower.includes("just a moment") || headLower.includes("attention required") || headLower.includes("cf-turnstile"))
  ) {
    return { blocked: true, vendor: "cloudflare", reason: "Cloudflare interstitial challenge" };
  }
  if (headerGet(headers, "x-datadome") || headLower.includes("geo.captcha-delivery.com") || headLower.includes("datadome")) {
    if (status === 403 || headLower.includes("captcha")) {
      return { blocked: true, vendor: "datadome", reason: "DataDome bot challenge" };
    }
  }
  if (headLower.includes("_pxhd") || headLower.includes("px-captcha") || headLower.includes("perimeterx")) {
    return { blocked: true, vendor: "perimeterx", reason: "PerimeterX challenge" };
  }
  if (status === 403 && (headLower.includes("access denied") && headLower.includes("akamai"))) {
    return { blocked: true, vendor: "akamai", reason: "Akamai WAF block" };
  }
  if (
    (status === 403 || status === 429) &&
    (headLower.includes("g-recaptcha") || headLower.includes("h-captcha")) &&
    body.length < 25_000
  ) {
    return { blocked: true, vendor: "captcha", reason: "CAPTCHA challenge page" };
  }
  return { blocked: false };
}

/**
 * Sniff content kind from the first 4096 bytes + Content-Type header.
 */
export function sniffContentKind(bytes: Uint8Array, contentType: string): SniffedContentKind {
  const ct = contentType.toLowerCase();
  if (ct.startsWith("audio/")) return "audio";
  if (ct.startsWith("video/")) return "video";
  if (ct.includes("application/pdf")) return "pdf";

  const head = bytes.subarray(0, 4096);
  // Magic bytes: %PDF-
  if (head.length >= 5 && head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46 && head[4] === 0x2d) {
    return "pdf";
  }
  // Audio/Video magic bytes: ID3 (mp3), fLaC, OggS, ISO BMFF ftyp
  if (head.length >= 4) {
    const m3 = String.fromCharCode(head[0]!, head[1]!, head[2]!);
    const m4 = String.fromCharCode(head[0]!, head[1]!, head[2]!, head[3]!);
    if (m3 === "ID3" || m4 === "fLaC" || m4 === "OggS") return "audio";
    if (head.length >= 8 && String.fromCharCode(head[4]!, head[5]!, head[6]!, head[7]!) === "ftyp") {
      return "video";
    }
  }

  const text = new TextDecoder("utf-8", { fatal: false }).decode(head).trimStart();
  if (/^<\?xml[\s\S]{0,200}<(rss|feed)\b/i.test(text) || /^<(rss|feed)\b/i.test(text) || ct.includes("rss+xml") || ct.includes("atom+xml")) {
    return "feed";
  }
  if (ct.includes("application/json") || text.startsWith("{") || text.startsWith("[")) {
    return "json";
  }
  if (ct.includes("text/html") || /^<!doctype\s+html/i.test(text) || /^<html\b/i.test(text)) {
    return "html";
  }
  // Minified single-line text heuristic: > 2000 chars with <= 1 newline in the 4 KiB head
  if (text.length > 2000 && (text.match(/\n/g)?.length ?? 0) <= 1) {
    return "minified";
  }
  return "text";
}

/**
 * Prescan Content-Type header and HTML `<meta charset>` within the first 1024 bytes.
 */
export function detectCharsetFromHtml(contentType: string, headBytes: Uint8Array): string {
  const ctMatch = contentType.match(/charset\s*=\s*["']?([a-zA-Z0-9._-]+)/i);
  if (ctMatch?.[1]) return normalizeCharset(ctMatch[1]);

  const asciiHead = new TextDecoder("latin1").decode(headBytes.subarray(0, 1024));
  const metaCharset = asciiHead.match(/<meta[^>]+charset\s*=\s*["']?\s*([a-zA-Z0-9._-]+)/i);
  if (metaCharset?.[1]) return normalizeCharset(metaCharset[1]);

  return "utf-8";
}

function normalizeCharset(raw: string): string {
  const c = raw.trim().toLowerCase();
  if (c === "utf8" || c === "utf-8") return "utf-8";
  if (c === "latin1" || c === "iso-8859-1" || c === "iso8859-1" || c === "cp1252" || c === "windows-1252") {
    return "windows-1252";
  }
  return c;
}

export interface EmbeddedFacts {
  jsonLd: unknown[];
  nextData: unknown | null;
}

/**
 * Safely extract JSON-LD (`<script type="application/ld+json">`) and
 * `__NEXT_DATA__` blocks from HTML without executing scripts.
 */
export function extractEmbeddedFacts(html: string): EmbeddedFacts {
  const jsonLd: unknown[] = [];
  const ldRe = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = ldRe.exec(html)) !== null && jsonLd.length < 10) {
    const raw = (match[1] ?? "").trim();
    if (!raw || raw.length > 256_000) continue;
    try {
      jsonLd.push(JSON.parse(raw));
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  }

  let nextData: unknown | null = null;
  const nextMatch = html.match(/<script\b[^>]*id\s*=\s*["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (nextMatch?.[1]) {
    const raw = nextMatch[1].trim();
    if (raw && raw.length <= 512_000) {
      try {
        nextData = JSON.parse(raw);
      } catch {
        nextData = null;
      }
    }
  }

  return { jsonLd, nextData };
}
