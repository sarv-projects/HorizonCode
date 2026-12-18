/**
 * context-fragments.ts — Marked context fragments for provenance tracking and
 * prompt-injection auditing across compaction boundaries.
 *
 * Wraps injected memory, skills, or system context in:
 *   `<context-fragment role="<feature>.<name>">...</context-fragment>`
 *
 * Closing tags inside untrusted bodies are escaped (`<\/context-fragment>`) on
 * formatting and unescaped on parsing so embedded content cannot break out of
 * its fragment boundary or spoof a different role.
 */

export const CONTEXT_FRAGMENT_TAG = "context-fragment";

export interface ParsedContextFragment {
  /** Full role identifier (`<feature>.<name>`). */
  role: string;
  /** Feature prefix before the first `.` (or full role if no `.`). */
  feature: string;
  /** Fragment name after the first `.` (or empty string if no `.`). */
  name: string;
  /** Unescaped fragment body text. */
  body: string;
  /** Character start offset of the full tag in the source text. */
  start: number;
  /** Character end offset (exclusive) of the full tag in the source text. */
  end: number;
  /** Raw matched `<context-fragment ...>...</context-fragment>` substring. */
  raw: string;
}

const FRAGMENT_RE = /<context-fragment\s+role="([^"]+)">([\s\S]*?)<\/context-fragment>/g;
const ESCAPED_CLOSE_RE = /<\\\/context-fragment>/g;
const RAW_CLOSE_RE = /<\/context-fragment>/gi;

function sanitizeRoleSegment(segment: string, fallback: string): string {
  const cleaned = (typeof segment === "string" ? segment : "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned === "" ? fallback : cleaned;
}

function escapeFragmentBody(body: string): string {
  return body.replace(RAW_CLOSE_RE, "<\\/context-fragment>");
}

function unescapeFragmentBody(body: string): string {
  return body.replace(ESCAPED_CLOSE_RE, "</context-fragment>");
}

/**
 * Wrap injected memory/skills/system context with a marked `<context-fragment>`
 * envelope whose `role` records `<feature>.<name>` provenance.
 */
export function formatContextFragment(feature: string, name: string, body: string): string {
  const safeFeature = sanitizeRoleSegment(feature, "context");
  const safeName = sanitizeRoleSegment(name, "fragment");
  const role = `${safeFeature}.${safeName}`;
  const text = typeof body === "string" ? body : "";
  if (text === "") {
    return `<context-fragment role="${role}"></context-fragment>`;
  }
  return `<context-fragment role="${role}">\n${escapeFragmentBody(text)}\n</context-fragment>`;
}

/**
 * Parse all `<context-fragment role="...">...</context-fragment>` envelopes
 * from `text` in document order, preserving exact offsets and provenance.
 */
export function parseContextFragments(text: string): ParsedContextFragment[] {
  if (typeof text !== "string" || text === "") return [];
  const results: ParsedContextFragment[] = [];
  FRAGMENT_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = FRAGMENT_RE.exec(text)) !== null) {
    const raw = match[0];
    const role = match[1] ?? "";
    const rawBody = match[2] ?? "";
    const dotIndex = role.indexOf(".");
    const feature = dotIndex === -1 ? role : role.slice(0, dotIndex);
    const name = dotIndex === -1 ? "" : role.slice(dotIndex + 1);
    const trimmedBody = rawBody.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
    results.push({
      role,
      feature,
      name,
      body: unescapeFragmentBody(trimmedBody),
      start: match.index,
      end: match.index + raw.length,
      raw,
    });
  }

  return results;
}

/**
 * Strip `<context-fragment>` blocks from `text`. When `predicate` is omitted,
 * all fragments are removed; when provided, only fragments for which
 * `predicate(fragment)` returns true are removed.
 */
export function stripContextFragments(
  text: string,
  predicate?: (fragment: ParsedContextFragment) => boolean,
): string {
  if (typeof text !== "string" || text === "") return "";
  const fragments = parseContextFragments(text);
  if (fragments.length === 0) return text;

  let out = "";
  let cursor = 0;
  let removedAny = false;

  for (const fragment of fragments) {
    const shouldStrip = predicate ? predicate(fragment) : true;
    if (!shouldStrip) continue;
    out += text.slice(cursor, fragment.start);
    cursor = fragment.end;
    removedAny = true;
  }

  if (!removedAny) return text;
  out += text.slice(cursor);
  return out.replace(/\n{3,}/g, "\n\n").trim();
}
