/**
 * cellbuffer.ts — fixed-grid cells and differential diff (docs/33 §5.17 partial).
 *
 * Pure: no terminal I/O. Intended as the R12 render-probe building block before
 * any alternate-screen writer ships. Width is in terminal columns (one UTF-16
 * code unit per cell for v1; wide graphemes are a known residual).
 */

export interface CellStyle {
  fg?: number;
  bg?: number;
  fgSgr?: string;
  bgSgr?: string;
  bold?: boolean;
  dim?: boolean;
}

export interface Cell {
  ch: string;
  style?: CellStyle;
}

export interface CellBuffer {
  width: number;
  height: number;
  /** Row-major flat array, length width × height. */
  cells: Cell[];
}

export type DiffRun =
  | { kind: "clear" }
  | { kind: "goto"; row: number; col: number }
  | { kind: "set"; row: number; col: number; text: string; style?: CellStyle };

function emptyCell(): Cell {
  return { ch: " " };
}

function styleKey(s: CellStyle | undefined): string {
  if (s === undefined) return "";
  return JSON.stringify(s);
}

function cellsEqual(a: Cell, b: Cell): boolean {
  return a.ch === b.ch && styleKey(a.style) === styleKey(b.style);
}

function applySgrParams(prev: CellStyle | undefined, raw: string): CellStyle | undefined {
  if (raw === "" || raw === "0") return undefined;
  const tokens = raw.split(";");
  let next: CellStyle | undefined = prev ? { ...prev } : {};
  for (let i = 0; i < tokens.length; i += 1) {
    const n = Number(tokens[i]);
    if (!Number.isFinite(n)) continue;
    if (n === 0) {
      next = undefined;
      continue;
    }
    if (!next) next = {};
    if (n === 1) next.bold = true;
    else if (n === 2) next.dim = true;
    else if (n === 22) {
      delete next.bold;
      delete next.dim;
    } else if (n >= 30 && n <= 37) {
      next.fg = n - 30;
      delete next.fgSgr;
    } else if (n === 39) {
      delete next.fg;
      delete next.fgSgr;
    } else if (n >= 40 && n <= 47) {
      next.bg = n - 40;
      delete next.bgSgr;
    } else if (n === 49) {
      delete next.bg;
      delete next.bgSgr;
    } else if (n >= 90 && n <= 97) {
      next.fgSgr = String(n);
      delete next.fg;
    } else if (n >= 100 && n <= 107) {
      next.bgSgr = String(n);
      delete next.bg;
    } else if (n === 38 && tokens[i + 1] === "5" && tokens[i + 2] !== undefined) {
      next.fgSgr = `38;5;${tokens[i + 2]}`;
      delete next.fg;
      i += 2;
    } else if (n === 38 && tokens[i + 1] === "2" && tokens[i + 4] !== undefined) {
      next.fgSgr = `38;2;${tokens[i + 2]};${tokens[i + 3]};${tokens[i + 4]}`;
      delete next.fg;
      i += 4;
    } else if (n === 48 && tokens[i + 1] === "5" && tokens[i + 2] !== undefined) {
      next.bgSgr = `48;5;${tokens[i + 2]}`;
      delete next.bg;
      i += 2;
    } else if (n === 48 && tokens[i + 1] === "2" && tokens[i + 4] !== undefined) {
      next.bgSgr = `48;2;${tokens[i + 2]};${tokens[i + 3]};${tokens[i + 4]}`;
      delete next.bg;
      i += 4;
    }
  }
  if (!next || Object.keys(next).length === 0) return undefined;
  return next;
}

/** Build a buffer from plain or safe-SGR styled text lines, padded with spaces. */
export function bufferFromLines(lines: readonly string[], width: number, height?: number): CellBuffer {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, height ?? lines.length);
  const cells: Cell[] = [];
  for (let row = 0; row < h; row += 1) {
    const line = row < lines.length ? String(lines[row] ?? "") : "";
    if (!line.includes("\u001b[")) {
      for (let col = 0; col < w; col += 1) {
        const ch = col < line.length ? line[col]! : " ";
        cells.push({ ch });
      }
      continue;
    }
    let col = 0;
    let idx = 0;
    let active: CellStyle | undefined;
    while (idx < line.length && col < w) {
      if (line[idx] === "\u001b" && line[idx + 1] === "[") {
        const m = /^\u001b\[([0-9;]*)m/.exec(line.slice(idx));
        if (m) {
          active = applySgrParams(active, m[1] ?? "");
          idx += m[0].length;
          continue;
        }
      }
      const ch = line[idx]!;
      cells.push(active ? { ch, style: { ...active } } : { ch });
      col += 1;
      idx += 1;
    }
    while (col < w) {
      cells.push({ ch: " " });
      col += 1;
    }
  }
  return { width: w, height: h, cells };
}

function cellAt(buf: CellBuffer, row: number, col: number): Cell {
  if (row < 0 || col < 0 || row >= buf.height || col >= buf.width) return emptyCell();
  return buf.cells[row * buf.width + col] ?? emptyCell();
}

/**
 * Differential update runs: full clear when size changes or on first paint;
 * otherwise goto + set only for changed cells (left-to-right, top-to-bottom).
 */
export function diffBuffers(prev: CellBuffer | null, next: CellBuffer): DiffRun[] {
  if (prev === null || prev.width !== next.width || prev.height !== next.height) {
    const runs: DiffRun[] = [{ kind: "clear" }];
    for (let row = 0; row < next.height; row += 1) {
      let col = 0;
      while (col < next.width) {
        const c = cellAt(next, row, col);
        if (c.ch === " " && c.style === undefined) {
          col += 1;
          continue;
        }
        let end = col;
        let text = "";
        const startStyle = c.style;
        const startKey = styleKey(startStyle);
        while (end < next.width) {
          const cur = cellAt(next, row, end);
          if (cur.ch === " " && cur.style === undefined) break;
          if (styleKey(cur.style) !== startKey) break;
          text += cur.ch;
          end += 1;
        }
        runs.push({ kind: "goto", row, col });
        runs.push({ kind: "set", row, col, text, style: startStyle });
        col = end;
      }
    }
    return runs;
  }

  const runs: DiffRun[] = [];
  for (let row = 0; row < next.height; row += 1) {
    for (let col = 0; col < next.width; col += 1) {
      const a = cellAt(prev, row, col);
      const b = cellAt(next, row, col);
      if (cellsEqual(a, b)) continue;
      runs.push({ kind: "goto", row, col });
      runs.push({ kind: "set", row, col, text: b.ch, style: b.style });
    }
  }
  return runs;
}

function sgr(style: CellStyle | undefined): string {
  if (style === undefined) return "\u001b[0m";
  const parts: (number | string)[] = [];
  if (style.bold) parts.push(1);
  if (style.dim) parts.push(2);
  if (style.fgSgr) parts.push(style.fgSgr);
  else if (typeof style.fg === "number") parts.push(30 + (style.fg % 8));
  if (style.bgSgr) parts.push(style.bgSgr);
  else if (typeof style.bg === "number") parts.push(40 + (style.bg % 8));
  if (parts.length === 0) return "";
  return `\u001b[${parts.join(";")}m`;
}

/** Full-grid paint (includes spaces); for alt-screen loops where space-skipping diff is unreadable. */
export function encodeBufferFull(buf: CellBuffer): string {
  const w = buf.width;
  const h = buf.height;
  let out = "\u001b[2J\u001b[H";
  for (let row = 0; row < h; row += 1) {
    out += `\u001b[${row + 1};1H`;
    for (let col = 0; col < w; col += 1) {
      out += cellAt(buf, row, col).ch;
    }
  }
  return out;
}

/** Encode diff runs to a minimal ANSI stream (for tests and future EscapeWriter). */
export function encodeDiffRuns(runs: readonly DiffRun[]): string {
  let out = "";
  for (const run of runs) {
    if (run.kind === "clear") {
      out += "\u001b[2J\u001b[H";
      continue;
    }
    if (run.kind === "goto") {
      out += `\u001b[${run.row + 1};${run.col + 1}H`;
      continue;
    }
  const pre = sgr(run.style);
  const post = run.style !== undefined ? "\u001b[0m" : "";
    out += pre + run.text + post;
  }
  return out;
}
