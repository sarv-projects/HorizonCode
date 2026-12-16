/**
 * fullscreen-layout.ts — pure alt-screen frame layout (docs/33 §5.17).
 *
 * No terminal I/O: builds a CellBuffer for transcript tail, status, and input.
 */

import { bufferFromLines, diffBuffers, encodeDiffRuns, type CellBuffer, type CellStyle } from "./cellbuffer";
import { charWidth, visibleWidth } from "./style";

export const FULLSCREEN_INPUT_PROMPT = "> ";

/** Dim style for the reduced inset scrollback pane (ruling 299). */
export const INSET_SCROLLBACK_PANE_STYLE: CellStyle = { dim: true };

/** High-visibility warning banner style for persistent R170 latch / UNKNOWN banner (Track A4). */
export const LATCH_BANNER_STYLE: CellStyle = { fg: 15, bg: 1, bold: true };

export interface FullscreenLayoutRows {
  statusRow: number;
  transcriptStart: number;
  transcriptRows: number;
  inputRow: number;
}

/** Reduced in-app scrollback pane slice (HorizonCode R1–R12 residual; ruling 284). */
export interface FullscreenInsetPaneLayout extends FullscreenLayoutRows {
  insetPaneRows: number;
  insetPaneStart: number;
  mainTranscriptRows: number;
}

/** Reserve bottom transcript rows as a read-only inset pane (main transcript shortens). */
export function fullscreenLayoutWithInsetPane(totalHeight: number, insetPaneRows: number): FullscreenInsetPaneLayout {
  const base = fullscreenLayoutRows(totalHeight);
  const pane = Math.max(0, Math.min(base.transcriptRows - 1, Math.floor(insetPaneRows)));
  if (pane === 0) {
    return { ...base, insetPaneRows: 0, insetPaneStart: base.transcriptStart, mainTranscriptRows: base.transcriptRows };
  }
  const insetPaneStart = base.transcriptStart + base.transcriptRows - pane;
  const mainTranscriptRows = base.transcriptRows - pane;
  return { ...base, insetPaneRows: pane, insetPaneStart, mainTranscriptRows };
}

/** Reserve row 0 for status, the last row for input, the middle for transcript. */
export function fullscreenLayoutRows(totalHeight: number): FullscreenLayoutRows {
  const h = Math.max(3, Math.floor(totalHeight));
  const inputRow = h - 1;
  const statusRow = 0;
  const transcriptStart = 1;
  const transcriptRows = Math.max(1, h - 2);
  return { statusRow, transcriptStart, transcriptRows, inputRow };
}

/**
 * Hard-wrap text into fixed-width rows by terminal display columns (wide CJK/emoji safe),
 * preserving safe SGR (`\x1b[...m`) spans without ever splitting an escape sequence.
 */
export function wrapPlainLine(line: string, width: number): string[] {
  const w = Math.max(1, Math.floor(width));
  const text = String(line ?? "");
  if (text === "") return [""];
  if (!text.includes("\u001b[")) {
    const out: string[] = [];
    let cur = "";
    let col = 0;
    for (const ch of text) {
      const cw = charWidth(ch.codePointAt(0) ?? 0);
      if (col + cw > w && cur !== "") {
        out.push(cur);
        cur = ch;
        col = cw;
      } else {
        cur += ch;
        col += cw;
      }
    }
    if (cur !== "" || out.length === 0) out.push(cur);
    return out;
  }
  const out: string[] = [];
  let cur = "";
  let col = 0;
  let activeSgr = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === "\u001b" && text[i + 1] === "[") {
      const m = /^\u001b\[([0-9;]*)m/.exec(text.slice(i));
      if (m) {
        const seq = m[0];
        const params = m[1] ?? "";
        cur += seq;
        activeSgr = params === "" || params === "0" ? "" : activeSgr + seq;
        i += seq.length;
        continue;
      }
    }
    const cp = text.codePointAt(i) ?? 0;
    const ch = String.fromCodePoint(cp);
    const cw = charWidth(cp);
    if (col + cw > w && cur !== "") {
      out.push(activeSgr ? cur + "\u001b[0m" : cur);
      cur = activeSgr + ch;
      col = cw;
    } else {
      cur += ch;
      col += cw;
    }
    i += ch.length;
  }
  if (cur !== "" || out.length === 0) out.push(cur);
  return out;
}

/** Flatten logical lines, wrap, then keep only the last `maxRows` screen rows. */
export function sliceTranscriptTail(lines: readonly string[], width: number, maxRows: number): string[] {
  return sliceTranscriptViewport(lines, width, maxRows, 0);
}

/** Wrapped line count visible above the tail when `scrollBack` is at its maximum. */
export function fullscreenTranscriptScrollBackMax(
  lines: readonly string[],
  width: number,
  maxRows: number,
): number {
  const wrapped: string[] = [];
  for (const line of lines) wrapped.push(...wrapPlainLine(line, width));
  const cap = Math.max(1, Math.floor(maxRows));
  return Math.max(0, wrapped.length - cap);
}

/**
 * Transcript viewport: `scrollBack` is additional wrapped lines kept above the tail
 * (wheel-up reveals older lines in the reduced fullscreen chat).
 */
export function sliceTranscriptViewport(
  lines: readonly string[],
  width: number,
  maxRows: number,
  scrollBack: number,
): string[] {
  const wrapped: string[] = [];
  for (const line of lines) wrapped.push(...wrapPlainLine(line, width));
  const cap = Math.max(1, Math.floor(maxRows));
  const back = Math.max(0, Math.floor(scrollBack));
  if (wrapped.length <= cap) return wrapped;
  const end = back === 0 ? wrapped.length : Math.max(0, wrapped.length - back);
  const start = Math.max(0, end - cap);
  if (start >= end) return new Array(cap).fill("");
  const slice = wrapped.slice(start, end);
  while (slice.length < cap) slice.unshift("");
  return slice;
}

export interface FullscreenFrameInput {
  width: number;
  height: number;
  status: string;
  /** Optional persistent high-visibility warning banner painted on row 1 (e.g. R170 latch / UNKNOWN). */
  banner?: string;
  transcript: readonly string[];
  input: string;
  prompt?: string;
}

export interface FullscreenInsetFrameInput extends FullscreenFrameInput {
  insetPaneRows: number;
  /** Logical lines shown in the bottom inset scrollback slice (painted dim). */
  insetScrollback: readonly string[];
  /** Wrapped lines scrolled up within the inset pane (wheel over inset region). */
  insetScrollBack?: number;
}

/** Build a full-screen cell grid: status, optional warning banner, wrapped transcript tail, prompt + input. */
export function buildFullscreenFrame(opts: FullscreenFrameInput): CellBuffer {
  const w = Math.max(20, Math.floor(opts.width));
  const h = Math.max(3, Math.floor(opts.height));
  const layout = fullscreenLayoutRows(h);
  const prompt = opts.prompt ?? FULLSCREEN_INPUT_PROMPT;
  const status = (opts.status ?? "").slice(0, w);
  const hasBanner = typeof opts.banner === "string" && opts.banner.trim() !== "" && h >= 4;
  const bannerRow = hasBanner ? layout.transcriptStart : -1;
  const transcriptStart = hasBanner ? layout.transcriptStart + 1 : layout.transcriptStart;
  const transcriptRows = hasBanner ? Math.max(1, layout.transcriptRows - 1) : layout.transcriptRows;
  const tail = sliceTranscriptTail(opts.transcript, w, transcriptRows);
  while (tail.length < transcriptRows) tail.unshift("");

  const inputLine = (prompt + opts.input).slice(0, w);
  const grid: string[] = new Array(h).fill("");
  grid[layout.statusRow] = padRow(status, w);
  if (hasBanner) {
    grid[bannerRow] = padRow(opts.banner!.slice(0, w), w);
  }
  for (let i = 0; i < transcriptRows; i += 1) {
    const row = transcriptStart + i;
    const src = tail[i] ?? "";
    grid[row] = padRow(src, w);
  }
  grid[layout.inputRow] = padRow(inputLine, w);
  const buf = bufferFromLines(grid, w, h);
  if (hasBanner) {
    applyFullRowStyle(buf, bannerRow, LATCH_BANNER_STYLE);
  }
  return buf;
}

function padRow(text: string, width: number): string {
  if (!text.includes("\u001b[")) {
    return text.padEnd(width, " ").slice(0, width);
  }
  const vis = visibleWidth(text);
  return vis < width ? text + " ".repeat(width - vis) : text;
}

function applyRowStyle(buf: CellBuffer, row: number, style: CellStyle): void {
  for (let col = 0; col < buf.width; col += 1) {
    const i = row * buf.width + col;
    const cell = buf.cells[i];
    if (cell && cell.ch !== " ") buf.cells[i] = { ...cell, style };
  }
}

function applyFullRowStyle(buf: CellBuffer, row: number, style: CellStyle): void {
  for (let col = 0; col < buf.width; col += 1) {
    const i = row * buf.width + col;
    const cell = buf.cells[i];
    if (cell) buf.cells[i] = { ...cell, style };
  }
}

/**
 * Fullscreen frame with a dim inset scrollback pane (HorizonCode R1–R12 reduced; ruling 299).
 * Main transcript uses `transcript`; bottom `insetPaneRows` show `insetScrollback` tail.
 */
export function buildFullscreenFrameWithInsetPane(opts: FullscreenInsetFrameInput): CellBuffer {
  const w = Math.max(20, Math.floor(opts.width));
  const h = Math.max(3, Math.floor(opts.height));
  const layout = fullscreenLayoutWithInsetPane(h, opts.insetPaneRows);
  const prompt = opts.prompt ?? FULLSCREEN_INPUT_PROMPT;
  const status = (opts.status ?? "").slice(0, w);
  const hasBanner = typeof opts.banner === "string" && opts.banner.trim() !== "" && layout.mainTranscriptRows >= 2;
  const bannerRow = hasBanner ? layout.transcriptStart : -1;
  const mainStart = hasBanner ? layout.transcriptStart + 1 : layout.transcriptStart;
  const mainRows = hasBanner ? Math.max(1, layout.mainTranscriptRows - 1) : layout.mainTranscriptRows;

  const mainTail = sliceTranscriptTail(opts.transcript, w, mainRows);
  while (mainTail.length < mainRows) mainTail.unshift("");

  const insetBack = Math.max(0, Math.floor(opts.insetScrollBack ?? 0));
  const insetTail = sliceTranscriptViewport(opts.insetScrollback, w, layout.insetPaneRows, insetBack);
  while (insetTail.length < layout.insetPaneRows) insetTail.unshift("");

  const inputLine = (prompt + opts.input).slice(0, w);
  const grid: string[] = new Array(h).fill("");
  grid[layout.statusRow] = padRow(status, w);
  if (hasBanner) {
    grid[bannerRow] = padRow(opts.banner!.slice(0, w), w);
  }
  for (let i = 0; i < mainRows; i += 1) {
    grid[mainStart + i] = padRow(mainTail[i] ?? "", w);
  }
  for (let i = 0; i < layout.insetPaneRows; i += 1) {
    grid[layout.insetPaneStart + i] = padRow(insetTail[i] ?? "", w);
  }
  grid[layout.inputRow] = padRow(inputLine, w);

  const buf = bufferFromLines(grid, w, h);
  if (hasBanner) {
    applyFullRowStyle(buf, bannerRow, LATCH_BANNER_STYLE);
  }
  for (let i = 0; i < layout.insetPaneRows; i += 1) {
    applyRowStyle(buf, layout.insetPaneStart + i, INSET_SCROLLBACK_PANE_STYLE);
  }
  return buf;
}

/** Differential alt-screen paint stream between two frames (R8 reduced). */
export function encodeFullscreenFrameDiff(prev: CellBuffer | null, next: CellBuffer): string {
  return encodeDiffRuns(diffBuffers(prev, next));
}

/** Alt-screen paint surfaces tracked for overlay differential paint (ruling **310**). */
export type FullscreenPaintKind = "main" | "picker" | "palette" | "inspector" | "completion";

const FULLSCREEN_OVERLAY_PAINT_KINDS = new Set<FullscreenPaintKind>([
  "picker",
  "palette",
  "inspector",
  "completion",
]);

/** True when paint kinds can diff at unchanged terminal size (main↔overlay **316**; overlay↔overlay **317**). */
export function fullscreenPaintKindSoftTransition(
  prevKind: FullscreenPaintKind | null,
  nextKind: FullscreenPaintKind,
): boolean {
  if (prevKind === null) return false;
  if (prevKind === nextKind) return true;
  const prevOverlay = FULLSCREEN_OVERLAY_PAINT_KINDS.has(prevKind);
  const nextOverlay = FULLSCREEN_OVERLAY_PAINT_KINDS.has(nextKind);
  if (prevKind === "main" && nextOverlay) return true;
  if (nextKind === "main" && prevOverlay) return true;
  if (prevOverlay && nextOverlay) return true;
  return false;
}

/**
 * Paint stream for consecutive frames of the same kind and size (main loop or a single overlay).
 * Resize still clears via `encodeFullscreenFrameDiff(null, …)`; main↔overlay and overlay↔overlay soft-transition diff (**316**, **317**).
 */
export function encodeFullscreenConsecutiveFrameDiff(
  prev: CellBuffer | null,
  next: CellBuffer,
  prevKind: FullscreenPaintKind | null,
  nextKind: FullscreenPaintKind,
): string {
  const sameSize = prev !== null && prev.width === next.width && prev.height === next.height;
  const soft = sameSize && fullscreenPaintKindSoftTransition(prevKind, nextKind);
  const prevForDiff = soft ? prev : null;
  return encodeFullscreenFrameDiff(prevForDiff, next);
}

/**
 * Cursor column for the input row (1-based terminal column), measured in terminal
 * display columns so wide CJK/emoji glyphs never drift the cursor.
 * When `width` is provided, wraps/clamps within `[1, width]`.
 */
export function inputCursorColumn(prompt: string, input: string, width?: number): number {
  const col = Math.max(1, visibleWidth(prompt) + visibleWidth(input) + 1);
  if (typeof width === "number" && Number.isFinite(width) && width >= 1) {
    const w = Math.floor(width);
    return Math.min(w, col);
  }
  return col;
}

/**
 * Compute 1-based `{ row, col }` cursor coordinates for an input line starting
 * at 0-based `baseRow` on a `width`-column terminal, accounting for CJK/emoji
 * display widths and line wrapping.
 */
export function inputCursorPosition(
  prompt: string,
  input: string,
  width: number,
  baseRow: number,
): { row: number; col: number } {
  const w = Math.max(1, Math.floor(width));
  const totalCols = visibleWidth(prompt) + visibleWidth(input);
  const rowOffset = Math.floor(totalCols / w);
  const col = (totalCols % w) + 1;
  return { row: Math.max(1, Math.floor(baseRow) + 1 + rowOffset), col };
}
