/**
 * release-highlights.ts — Zero-nag release highlights state machine.
 *
 * Adapted from OpenCode's `packages/tui/src/util/highlights.ts` (MIT).
 *
 * Brand-new installs (no prior seen version and no prior prompt history)
 * silently record the current version without popping a modal. Subsequent
 * stable upgrades return `"show"` exactly once.
 */

export interface HighlightsDecisionInput {
  readonly version: string;
  /** Number of release highlight entries bundled in this build. */
  readonly count: number;
  /** True if the user has prior CLI/TUI history (e.g. prompt history exists). */
  readonly hasHistory: boolean;
  /** Previously recorded stable version, if any. */
  readonly seen?: string;
}

export type HighlightsDecision = "show" | "record" | "none";

function parseStableSemver(version: string): [number, number, number] | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isNewerSemver(
  current: readonly [number, number, number],
  seen: readonly [number, number, number],
): boolean {
  for (let i = 0; i < 3; i += 1) {
    if (current[i]! !== seen[i]!) return current[i]! > seen[i]!;
  }
  return false;
}

/**
 * Decides whether to show release highlights, silently record the current
 * version, or do nothing. Only stable `X.Y.Z` versions participate.
 */
export function decideReleaseHighlights(input: HighlightsDecisionInput): HighlightsDecision {
  const current = parseStableSemver(input.version);
  if (!current) return "none";
  const seen = input.seen === undefined ? undefined : parseStableSemver(input.seen);
  if (!seen && !input.hasHistory) return "record";
  if (seen && !isNewerSemver(current, seen)) return "none";
  return input.count > 0 ? "show" : "record";
}

export const RELEASE_HIGHLIGHTS: readonly string[] = [
  "Serialized per-session daemon turns with graceful interruption",
  "Hardened provider streaming abort/timeout handling across all native adapters",
  "Windows NTFS verification, path containment, and UTF-8 framing fixes",
  "Cancel-safe ACP v2 stdio + HTTP/SSE server support (`hzcode acp --http`)",
];

export function formatReleaseHighlights(version: string, highlights: readonly string[] = RELEASE_HIGHLIGHTS): string {
  const header = `What's new in HorizonCode ${version}:`;
  if (highlights.length === 0) return `${header} no highlights bundled for this build.`;
  return `${header}\n${highlights.map((h) => `  • ${h}`).join("\n")}`;
}
