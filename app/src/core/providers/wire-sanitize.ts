/**
 * wire-sanitize.ts — provider wire-level sanitization & stream guardrails.
 *
 * Zero runtime dependencies:
 * - `toWellFormedDeep`: replaces lone UTF-16 surrogates across nested JSON
 *   payloads so strict UTF-8 APIs (Anthropic, Bedrock, Google) never reject
 *   requests with HTTP 400 invalid JSON/UTF-8.
 * - `escapeHarmonyControlTokens`: neutralizes leaked Harmony/OpenAI control
 *   tokens (`<|start|>`, `<|channel|>`, `<|message|>`, `<|end|>`, `<|call|>`,
 *   `<|return|>`) inside user/tool strings.
 * - `detectRepetitionStop`: detects degenerate tail repetition loops on
 *   OpenAI-compatible streams.
 * - `clampAnthropicImageBudget`: checks Anthropic's 8000px (<20 images) /
 *   2000px (>=20 images) dimension and 10 MiB payload limits.
 */

function toWellFormedString(s: string): string {
  // Prefer native ES2024 String.prototype.toWellFormed when present.
  if (typeof (s as unknown as { toWellFormed?: () => string }).toWellFormed === "function") {
    return (s as unknown as { toWellFormed: () => string }).toWellFormed();
  }
  let out = "";
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += s[i]! + s[i + 1]!;
        i += 1;
      } else {
        out += "\uFFFD";
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += "\uFFFD";
    } else {
      out += s[i]!;
    }
  }
  return out;
}

/** Recursively replace lone UTF-16 surrogates in strings across nested objects/arrays. */
export function toWellFormedDeep<T>(value: T, active = new Set<object>()): T {
  if (typeof value === "string") return toWellFormedString(value) as T;
  if (value === null || typeof value !== "object") return value;
  if (active.has(value as object)) return value;
  active.add(value as object);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => toWellFormedDeep(item, active)) as T;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[toWellFormedString(k)] = toWellFormedDeep(v, active);
      }
      return out as T;
    }
    return value;
  } finally {
    active.delete(value as object);
  }
}

const HARMONY_CONTROL_TOKEN_RE = /<\|(start|channel|message|end|call|return|constrain)\|>/g;

/** Escape Harmony/OpenAI special control tokens so user/tool text cannot spoof turn boundaries. */
export function escapeHarmonyControlTokens(text: string): string {
  return text.replace(HARMONY_CONTROL_TOKEN_RE, "<\u200B|$1|\u200B>");
}

export interface RepetitionStopResult {
  repeated: boolean;
  unitLength?: number;
  count?: number;
}

/**
 * Detect degenerate repetition loops at the tail of streamed assistant output
 * (e.g. an identical 24..200-char phrase repeating `minRepeats` consecutive times).
 */
export function detectRepetitionStop(
  text: string,
  opts: { minUnitChars?: number; maxUnitChars?: number; minRepeats?: number } = {},
): RepetitionStopResult {
  const minUnit = Math.max(8, opts.minUnitChars ?? 24);
  const maxUnit = Math.max(minUnit, opts.maxUnitChars ?? 200);
  const minRepeats = Math.max(3, opts.minRepeats ?? 6);
  if (text.length < minUnit * minRepeats) return { repeated: false };

  // Inspect only a bounded tail window for O(1) cost on long outputs.
  const windowSize = maxUnit * minRepeats + maxUnit;
  const tail = text.length > windowSize ? text.slice(-windowSize) : text;
  const n = tail.length;

  for (let unitLen = minUnit; unitLen <= maxUnit; unitLen += 1) {
    if (unitLen * minRepeats > n) break;
    const unit = tail.slice(n - unitLen);
    if (unit.trim().length === 0) continue;
    let count = 1;
    let pos = n - unitLen;
    while (pos >= unitLen && tail.slice(pos - unitLen, pos) === unit) {
      count += 1;
      pos -= unitLen;
      if (count >= minRepeats) {
        return { repeated: true, unitLength: unitLen, count };
      }
    }
  }
  return { repeated: false };
}

export const ANTHROPIC_SINGLE_IMAGE_MAX_PX = 8_000;
export const ANTHROPIC_MANY_IMAGES_THRESHOLD = 20;
export const ANTHROPIC_MANY_IMAGES_MAX_PX = 2_000;
export const ANTHROPIC_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

export interface AnthropicImageBudgetResult {
  maxDimensionPx: number;
  maxBytesPerImage: number;
  violations: number[];
}

/** Validate an Anthropic image batch against the 8000px / 2000px@20 and 10 MiB rules. */
export function clampAnthropicImageBudget(
  images: ReadonlyArray<{ width: number; height: number; bytes: number }>,
): AnthropicImageBudgetResult {
  const maxDimensionPx =
    images.length >= ANTHROPIC_MANY_IMAGES_THRESHOLD
      ? ANTHROPIC_MANY_IMAGES_MAX_PX
      : ANTHROPIC_SINGLE_IMAGE_MAX_PX;
  const violations: number[] = [];
  for (let i = 0; i < images.length; i += 1) {
    const img = images[i]!;
    if (
      img.width > maxDimensionPx ||
      img.height > maxDimensionPx ||
      img.bytes > ANTHROPIC_IMAGE_MAX_BYTES
    ) {
      violations.push(i);
    }
  }
  return { maxDimensionPx, maxBytesPerImage: ANTHROPIC_IMAGE_MAX_BYTES, violations };
}
