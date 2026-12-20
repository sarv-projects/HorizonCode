/**
 * mouse-parse.ts — SGR and X10 mouse sequence parser (docs/33 §5.19 / docs/13 D3 step 1).
 *
 * Pure incremental parser: non-mouse bytes are never swallowed (R35). For use
 * inside a fullscreen input loop only; scrollback mode must not enable capture.
 */

export type MouseButton = 0 | 1 | 2 | 3 | 4 | 5;

export interface MouseEvent {
  encoding: "sgr" | "x10";
  /** press | release | move (X10 motion) | wheel */
  action: "press" | "release" | "move" | "wheel";
  button: MouseButton;
  /** 1-based row */
  row: number;
  /** 1-based column */
  col: number;
  shift: boolean;
  meta: boolean;
  ctrl: boolean;
}

export interface MouseFeedResult {
  events: MouseEvent[];
  /** Bytes that were not part of a mouse sequence (or incomplete prefixes kept). */
  plain: string;
}

function parseSgrParams(cb: number, col: number, row: number, term: string): MouseEvent | undefined {
  if (!Number.isFinite(cb) || !Number.isFinite(col) || !Number.isFinite(row)) return undefined;
  const wheel = (cb & 64) !== 0;
  const release = !wheel && (term === "m" || ((cb & 32) === 0 && (cb & 0b11) === 3));
  const drag = !wheel && !release && (cb & 32) !== 0;
  const button = (cb & 0b11) as MouseButton;
  return {
    encoding: "sgr",
    action: wheel ? "wheel" : release ? "release" : drag ? "move" : "press",
    button,
    row,
    col,
    shift: (cb & 0b0100) !== 0,
    meta: (cb & 0b1000) !== 0,
    ctrl: (cb & 0b1_0000) !== 0,
  };
}

function parseX10(seq: string): MouseEvent | undefined {
  if (seq.length < 6) return undefined;
  const b = seq.charCodeAt(3) - 32;
  const col = seq.charCodeAt(4) - 32;
  const row = seq.charCodeAt(5) - 32;
  if (b < 0 || col < 1 || row < 1) return undefined;
  const wheel = (b & 64) !== 0;
  const drag = !wheel && (b & 32) !== 0;
  const release = !wheel && !drag && (b & 0b11) === 0b11;
  const button = (b & 0b11) as MouseButton;
  return {
    encoding: "x10",
    action: wheel ? "wheel" : release ? "release" : drag ? "move" : "press",
    button,
    row,
    col,
    shift: (b & 0b0100) !== 0,
    meta: (b & 0b1000) !== 0,
    ctrl: false,
  };
}

const SGR_MOUSE_RE = /^\u001b\[<(\d+);(\d+);(\d+)([Mm])/;
const SGR_PREFIX_RE = /^\u001b\[<[\d;]*$/;

/**
 * Feed a chunk of stdin bytes. Incomplete escape sequences stay in `carry` until
 * completed or proven non-mouse.
 */
export function feedMouseBytes(chunk: string, carry = ""): { result: MouseFeedResult; carry: string } {
  const events: MouseEvent[] = [];
  let plain = "";
  let buf = carry + chunk;
  let i = 0;
  while (i < buf.length) {
    const rest = buf.slice(i);
    if (rest.startsWith("\u001b[<")) {
      const m = SGR_MOUSE_RE.exec(rest);
      if (m) {
        const ev = parseSgrParams(Number(m[1]), Number(m[2]), Number(m[3]), m[4] as string);
        if (ev) events.push(ev);
        i += m[0].length;
        continue;
      }
      if (SGR_PREFIX_RE.test(rest) && rest.length < 24) break;
    }
    if (rest.startsWith("\u001b[M")) {
      if (rest.length < 6) break;
      const ev = parseX10(rest.slice(0, 6));
      if (ev) events.push(ev);
      i += 6;
      continue;
    }
    if (rest === "\u001b" || rest === "\u001b[") break;
    plain += rest[0];
    i += 1;
  }
  const nextCarry = i < buf.length ? buf.slice(i) : "";
  return { result: { events, plain }, carry: nextCarry };
}

/** Drain carry as plain text (used when closing capture). */
export function flushMouseCarry(carry: string): string {
  return carry;
}
