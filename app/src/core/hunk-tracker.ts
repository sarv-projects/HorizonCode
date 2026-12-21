/**
 * hunk-tracker.ts — Per-hunk agent-vs-external attribution (VCS surface).
 *
 * Pure per-hunk agent-vs-external attribution with per-prompt indexing and a
 * cwd-change path rewrite that tries both raw and canonical prefixes (macOS
 * /var→/private/var). No filesystem I/O, no git subprocess, no authority — the
 * attribution data model + rewrite seam, not a full diff engine.
 */

export type HunkSource =
  | { type: "agent_edit"; promptIndex: number }
  | { type: "external_edit_on_agent_file" }
  | { type: "external" };

export interface TrackedHunk {
  id: string;
  path: string;
  source: HunkSource;
}

/** Rewrite one absolute path from an old cwd prefix to a new one; raw + canonical. */
export function rewriteSinglePath(
  path: string,
  oldCwd: string,
  canonicalOldCwd: string,
  newCwd: string,
): string | undefined {
  const isWinStyle = /^[A-Za-z]:[\\/]/.test(path) || path.includes("\\") || newCwd.includes("\\");
  const norm = (p: string): string => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const normPath = norm(path);
  const cmpPath = isWinStyle ? normPath.toLowerCase() : normPath;
  const outSep = newCwd.includes("\\") ? "\\" : "/";
  const cleanNew = newCwd.replace(/[\\/]+$/, "");

  for (const prefix of [canonicalOldCwd, oldCwd]) {
    if (prefix === "") continue;
    const normPrefix = norm(prefix);
    if (normPrefix === "") continue;
    const cmpPrefix = isWinStyle ? normPrefix.toLowerCase() : normPrefix;
    if (cmpPath === cmpPrefix || cmpPath.startsWith(`${cmpPrefix}/`)) {
      const rel = normPath.slice(normPrefix.length).replace(/^\/+/, "");
      if (rel === "") return newCwd;
      const joinedRel = outSep === "\\" ? rel.replace(/\//g, "\\") : rel;
      return `${cleanNew}${outSep}${joinedRel}`;
    }
  }
  return undefined;
}

export class HunkTracker {
  private hunks: TrackedHunk[] = [];
  private seq = 0;

  record(path: string, source: HunkSource): TrackedHunk {
    const hunk: TrackedHunk = { id: `hunk-${this.seq++}`, path, source };
    this.hunks.push(hunk);
    return hunk;
  }

  forFile(path: string): TrackedHunk[] {
    return this.hunks.filter((h) => h.path === path);
  }

  forPrompt(promptIndex: number): TrackedHunk[] {
    return this.hunks.filter((h) => h.source.type === "agent_edit" && h.source.promptIndex === promptIndex);
  }

  rewritePaths(oldCwd: string, canonicalOldCwd: string, newCwd: string): void {
    this.hunks = this.hunks.map((h) => {
      const next = rewriteSinglePath(h.path, oldCwd, canonicalOldCwd, newCwd);
      return next === undefined ? h : { ...h, path: next };
    });
  }
}
