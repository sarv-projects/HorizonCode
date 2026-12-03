/**
 * hunk-review.ts -- per-hunk review model for Plan Mode (docs/28 §14).
 *
 * Pure data layer: parses a unified diff into indexed hunks, records
 * accept/reject/edit decisions and produces a selection string compatible with
 * the existing `/apply <path>:<hunks>` parser. Nothing here mutates files.
 */

import { createVirtualDiffChunks, renderVirtualDiffWindow, VIRTUAL_MIN_LINES } from "./diff";

export type HunkReviewDecision = "accept" | "reject" | "edit";

export interface HunkReviewItem {
  index: number;
  path: string;
  header: string;
  lines: string[];
  decision?: HunkReviewDecision;
}

/** Split a unified diff into 1-based hunks; file headers before the first @@ are ignored. */
export function parseDiffHunks(diff: string, rel: string): HunkReviewItem[] {
  const hunks: HunkReviewItem[] = [];
  let current: HunkReviewItem | undefined;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("@@")) {
      current = { index: hunks.length + 1, path: rel, header: line, lines: [] };
      hunks.push(current);
      continue;
    }
    if (current !== undefined) current.lines.push(line);
  }
  return hunks;
}

export interface HunkReviewOutcome {
  accepted: number[];
  rejected: number[];
  pending: number;
  /** Selection string for core/plan.ts parseHunkApplySelection; "" if nothing accepted. */
  selection: string;
}

/** Fold decisions into an apply selection. Edit/undecided hunks are never applied. */
export function applyHunkDecisions(hunks: readonly HunkReviewItem[]): HunkReviewOutcome {
  const accepted = new Map<string, number[]>();
  const rejected: number[] = [];
  let pending = 0;
  for (const hunk of hunks) {
    if (hunk.decision === "accept") {
      const list = accepted.get(hunk.path) ?? [];
      list.push(hunk.index);
      accepted.set(hunk.path, list);
    } else if (hunk.decision === "reject") {
      rejected.push(hunk.index);
    } else {
      pending += 1;
    }
  }
  const selection = [...accepted.entries()]
    .map(([path, indexes]) => `${path}:${indexes.join(",")}`)
    .join(" ");
  return {
    accepted: [...accepted.values()].flat(),
    rejected,
    pending,
    selection,
  };
}

/** Wrapping cursor movement; empty lists stay at 0. */
export function nextHunkCursor(
  hunks: readonly HunkReviewItem[],
  key: "up" | "down",
  current: number,
): number {
  if (hunks.length === 0) return 0;
  const delta = key === "down" ? 1 : -1;
  return (current + delta + hunks.length) % hunks.length;
}

const DECISION_MARK: Record<HunkReviewDecision, string> = {
  accept: "a",
  reject: "r",
  edit: "e",
};

export interface HunkReviewRenderOptions {
  /** 0-based scroll offset into the active hunk diff when virtualized. */
  scrollTop?: number;
  /** Visible viewport height in rows for virtualized large-hunk diff rendering. */
  viewportHeight?: number;
  /** Terminal width for virtualized diff rendering (default 80). */
  width?: number;
}

/**
 * Scrollback-safe rendering of the review modal block.
 * Large hunks (>= VIRTUAL_MIN_LINES) or explicit viewport options use virtual
 * diff windowing (`createVirtualDiffChunks` + `renderVirtualDiffWindow`) so
 * multi-thousand-line hunks materialize only the visible window.
 */
export function renderHunkReview(
  hunks: readonly HunkReviewItem[],
  cursor: number,
  opts: HunkReviewRenderOptions = {},
): string {
  const lines: string[] = ["Per-hunk review: [a]ccept [r]eject [e]dit, arrows move, Enter applies accepted hunks"];
  for (const hunk of hunks) {
    const mark = hunk.decision === undefined ? "?" : DECISION_MARK[hunk.decision];
    const pointer = hunk.index - 1 === cursor ? "❯" : " ";
    lines.push(`${pointer} [${hunk.index}] ${mark} ${hunk.path} ${hunk.header}`);
    const useVirtual =
      hunk.lines.length >= VIRTUAL_MIN_LINES ||
      (opts.viewportHeight !== undefined && hunk.index - 1 === cursor);
    if (useVirtual) {
      const syntheticDiff = `--- a/${hunk.path}\n+++ b/${hunk.path}\n${hunk.header}\n${hunk.lines.join("\n")}`;
      const plan = createVirtualDiffChunks(syntheticDiff, {
        minLines: opts.viewportHeight !== undefined ? 1 : VIRTUAL_MIN_LINES,
      });
      const win = renderVirtualDiffWindow(plan, {
        scrollTop: opts.scrollTop ?? 0,
        viewportHeight: opts.viewportHeight ?? 6,
        width: opts.width ?? 80,
        level: 0,
      });
      const visible = win.lines.slice(0, opts.viewportHeight ?? 6);
      for (const line of visible) lines.push(`    ${line}`);
      if (win.trailingPlaceholderRows > 0) {
        lines.push(`    … ${win.trailingPlaceholderRows} more lines`);
      }
    } else {
      for (const line of hunk.lines.slice(0, 6)) lines.push(`    ${line}`);
    }
  }
  if (hunks.length === 0) lines.push("(no hunks to review)");
  return lines.join("\n");
}
