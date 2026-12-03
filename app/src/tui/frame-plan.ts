/**
 * frame-plan.ts — Explicit History vs. Viewport Frame Renderer (Wave 25)
 *
 * Adapted from Oh-My-Pi's `TerminalFramePlan` contract (`docs/tui-core-renderer.md`):
 *   - Explicit split between immutable `history` batches (monotonic id, acknowledged
 *     exactly once) and the mutable bottom `viewport` (diff-painted row-by-row).
 *   - Identical frames emit zero bytes.
 *   - Unchanged viewport rows (e.g. steady subagent status rows above a ticking
 *     spinner) are never erased or repainted.
 *   - When DEC Mode 2026 synchronized output is unavailable, supports CSI DL/IL
 *     row shifting below row 0 (never deleting on row 0 so Terminal.app never
 *     archives mutable rows into scrollback).
 */

import { CURSOR_HIDE, CURSOR_SHOW, eraseRegion, syncFrame } from "./live";

export interface HistoryBatch {
  /** Monotonically increasing id; emitted at most once per renderer lifecycle. */
  readonly id: number;
  /** Finalized scrollback rows to emit above the mutable viewport. */
  readonly rows: readonly string[];
  readonly kind?: "append" | "replay";
}

export interface TerminalFramePlan {
  readonly history?: HistoryBatch;
  readonly viewport: readonly string[];
}

export interface FrameDiffOptions {
  /** Wrap frame in DEC Mode 2026 synchronized output (`\x1b[?2026h ... \x1b[?2026l`). */
  sync?: boolean;
  /** Hide hardware cursor while the viewport is painted (default: true). */
  hideCursor?: boolean;
  /** Allow CSI DL/IL shift optimization when `sync` is false (default: true). */
  allowShift?: boolean;
}

export interface FrameRenderResult {
  /** Exact ANSI byte sequence to write in one `stdout.write(output)` call (empty if no-op). */
  output: string;
  /** Present when a new `history` batch was accepted and emitted in this frame. */
  ackHistoryId?: number;
  /** Number of viewport rows actually rewritten in this frame. */
  changedRows: number;
  /** True when CSI DL/IL shift optimization was used instead of full repaint. */
  usedShift: boolean;
}

export interface FramePlanRenderer {
  render(plan: TerminalFramePlan, opts?: FrameDiffOptions): FrameRenderResult;
  erase(sync?: boolean): string;
  reset(): void;
  state(): {
    readonly lastAckHistoryId: number;
    readonly drawnLines: number;
    readonly cursorHidden: boolean;
  };
}

/**
 * Detect a single-row upward or downward interior shift (strictly below row 0 so
 * Terminal.app never pushes row 0 into scrollback on DL).
 */
function detectInteriorShift(
  prev: readonly string[],
  next: readonly string[],
): { direction: "up" | "down"; startRow: number } | undefined {
  const n = prev.length;
  if (n !== next.length || n < 3) return undefined;
  // Check interior rows 1..n-1 for a 1-row upward shift: next[i] === prev[i + 1]
  for (let start = 1; start <= n - 2; start += 1) {
    let matchesUp = true;
    for (let i = start; i < n - 1; i += 1) {
      if (next[i] !== prev[i + 1]) {
        matchesUp = false;
        break;
      }
    }
    if (matchesUp && next[start] !== prev[start]) {
      return { direction: "up", startRow: start };
    }
    let matchesDown = true;
    for (let i = start + 1; i < n; i += 1) {
      if (next[i] !== prev[i - 1]) {
        matchesDown = false;
        break;
      }
    }
    if (matchesDown && next[start] !== prev[start]) {
      return { direction: "down", startRow: start };
    }
  }
  return undefined;
}

/**
 * Move cursor vertically relative to the bottom row (index `height - 1`) of the
 * currently painted viewport, rewrite specific row indices, and return cursor to
 * the bottom row.
 */
function emitRowDiffs(
  rows: readonly string[],
  changedIndices: readonly number[],
  height: number,
): string {
  if (changedIndices.length === 0) return "";
  let curRow = height - 1;
  let out = "";
  for (const target of changedIndices) {
    const delta = target - curRow;
    if (delta < 0) out += `\u001b[${-delta}A`;
    else if (delta > 0) out += `\u001b[${delta}B`;
    out += `\r\u001b[2K${rows[target]!}`;
    curRow = target;
  }
  const back = height - 1 - curRow;
  if (back > 0) out += `\u001b[${back}B`;
  return out;
}

export function createFramePlanRenderer(): FramePlanRenderer {
  let lastAckHistoryId = 0;
  let prevViewport: string[] = [];
  let cursorHidden = false;

  const stripClearScreen = (s: string): string => s.replace(/\u001b\[2J/g, "");

  return {
    render(plan: TerminalFramePlan, opts: FrameDiffOptions = {}): FrameRenderResult {
      const sync = opts.sync ?? true;
      const hideCursor = opts.hideCursor ?? true;
      const allowShift = opts.allowShift ?? true;
      const next = plan.viewport.map((r) => stripClearScreen(r));

      let body = "";
      let ackHistoryId: number | undefined;
      let changedRows = 0;
      let usedShift = false;

      // 1. Emit unacknowledged history batch at most once (monotonic id)
      const hist = plan.history;
      if (hist !== undefined && hist.id > lastAckHistoryId) {
        if (prevViewport.length > 0) {
          body += eraseRegion(prevViewport.length);
          prevViewport = [];
        }
        if (hist.rows.length > 0) {
          body += hist.rows.map((r) => stripClearScreen(r)).join("\n") + "\n";
        }
        lastAckHistoryId = hist.id;
        ackHistoryId = hist.id;
      }

      // 2. Diff-paint the mutable bottom viewport
      if (next.length === 0) {
        if (prevViewport.length > 0) {
          body += eraseRegion(prevViewport.length);
          prevViewport = [];
        }
        if (cursorHidden) {
          cursorHidden = false;
          body += CURSOR_SHOW;
        }
        return {
          output: body === "" ? "" : syncFrame(body, sync),
          ackHistoryId,
          changedRows: 0,
          usedShift: false,
        };
      }

      if (prevViewport.length === next.length) {
        const diffIndices: number[] = [];
        for (let i = 0; i < next.length; i += 1) {
          if (prevViewport[i] !== next[i]) diffIndices.push(i);
        }
        if (diffIndices.length === 0 && ackHistoryId === undefined) {
          return { output: "", changedRows: 0, usedShift: false };
        }
        if (hideCursor && !cursorHidden) {
          body += CURSOR_HIDE;
          cursorHidden = true;
        }
        const shift = !sync && allowShift && diffIndices.length >= 2 ? detectInteriorShift(prevViewport, next) : undefined;
        if (shift !== undefined) {
          usedShift = true;
          const h = next.length;
          const upToStart = h - 1 - shift.startRow;
          if (upToStart > 0) body += `\u001b[${upToStart}A`;
          body += shift.direction === "up" ? "\r\u001b[1M" : "\r\u001b[1L";
          const newRowIdx = shift.direction === "up" ? h - 1 : shift.startRow;
          const toNew = newRowIdx - shift.startRow;
          if (toNew > 0) body += `\u001b[${toNew}B`;
          body += `\r\u001b[2K${next[newRowIdx]!}`;
          const backToBottom = h - 1 - newRowIdx;
          if (backToBottom > 0) body += `\u001b[${backToBottom}B`;
          // Rewrite any remaining rows above startRow that also changed
          const extra = diffIndices.filter((idx) => idx < shift.startRow);
          if (extra.length > 0) body += emitRowDiffs(next, extra, h);
          changedRows = 1 + extra.length;
        } else {
          body += emitRowDiffs(next, diffIndices, next.length);
          changedRows = diffIndices.length;
        }
      } else {
        // Height changed or fresh paint below history
        if (prevViewport.length > 0) {
          body += eraseRegion(prevViewport.length);
        } else {
          body += "\r\u001b[2K";
        }
        if (hideCursor && !cursorHidden) {
          body += CURSOR_HIDE;
          cursorHidden = true;
        }
        body += next.join("\n");
        changedRows = next.length;
      }

      prevViewport = next.slice();
      return {
        output: syncFrame(body, sync),
        ackHistoryId,
        changedRows,
        usedShift,
      };
    },

    erase(sync = false): string {
      if (prevViewport.length === 0 && !cursorHidden) return "";
      let body = "";
      if (prevViewport.length > 0) {
        body += eraseRegion(prevViewport.length);
        prevViewport = [];
      }
      if (cursorHidden) {
        cursorHidden = false;
        body += CURSOR_SHOW;
      }
      return sync ? syncFrame(body, true) : body;
    },

    reset(): void {
      prevViewport = [];
      cursorHidden = false;
    },

    state() {
      return {
        lastAckHistoryId,
        drawnLines: prevViewport.length,
        cursorHidden,
      };
    },
  };
}
