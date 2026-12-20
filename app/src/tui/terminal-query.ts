/**
 * terminal-query.ts — terminal probe reply recognition
 * (HorizonCode terminal/probe.rs HorizonCode implementation). Pure: classify a reply sequence (DA1 /
 * XTVERSION / OSC-4 RGB truecolor) vs keystrokes, detect in-flight reply
 * prefixes so a late reply isn't delivered as input, and split a terminated
 * reply from what follows. No raw-fd IO, no escape writing — the caller owns
 * the query write and the read loop.
 */

import { detectColorLevel, detectTheme, type ColorLevel } from "./style";
import { registerTerminalRestore } from "./terminal-guard";

export type TermReplyKind = "da1" | "xtversion" | "truecolor" | "decrpm" | "osc11" | "keystroke" | "partial";

/** DECRQM probe for DEC Mode 2026 (Synchronized Output). */
export const DECRQM_SYNC_OUTPUT = "\x1b[?2026$p";

/** OSC 11 background colour query (ST-terminated) for dark/light theme detection. */
export const OSC11_BG_QUERY = "\x1b]11;?\x1b\\";

export interface TermReplyClassification {
  kind: TermReplyKind;
  /** True when more bytes are needed to decide (in-flight reply). */
  incomplete: boolean;
}

const RE = {
  da1: /^\x1b\[\?[\d;]+c/,
  decrpm: /^\x1b\[\?(\d+);([0-4])\$y/,
  xtversion: /^\x1bP>\|[\s\S]*?\x1b\\/,
  truecolor: /^\x1b\]4;[\d;]+;rgb:[\da-fA-F/]+\x1b\\/,
  osc11: /^\x1b\]11;rgb:([\da-fA-F]+)\/([\da-fA-F]+)\/([\da-fA-F]+)(?:\x07|\x1b\\)/,
};

/**
 * Parse a DECRPM response for DEC Mode 2026 (`CSI ? 2026 ; Pm $ y`).
 * Pm=1 (set) or Pm=2 (reset) indicate the terminal recognizes Mode 2026.
 * Returns `undefined` if `seq` is not a Mode 2026 DECRPM reply.
 */
export function parseSyncOutputDecrpm(seq: string): boolean | undefined {
  const m = RE.decrpm.exec(seq);
  if (!m || m[1] !== "2026") return undefined;
  return m[2] === "1" || m[2] === "2";
}

/**
 * Parse an OSC 11 background RGB reply (`ESC ] 11 ; rgb:RRRR/GGGG/BBBB BEL|ST`)
 * into `"light"` or `"dark"` using relative luminance.
 */
export function parseOsc11Theme(seq: string): "dark" | "light" | undefined {
  const m = RE.osc11.exec(seq);
  if (!m) return undefined;
  const norm = (hex: string): number => {
    const max = Math.pow(16, hex.length) - 1;
    return max > 0 ? parseInt(hex, 16) / max : 0;
  };
  const r = norm(m[1]!);
  const g = norm(m[2]!);
  const b = norm(m[3]!);
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance >= 0.5 ? "light" : "dark";
}

export function classifyTermReply(seq: string): TermReplyClassification {
  if (RE.da1.test(seq)) return { kind: "da1", incomplete: false };
  if (RE.decrpm.test(seq)) return { kind: "decrpm", incomplete: false };
  if (RE.xtversion.test(seq)) return { kind: "xtversion", incomplete: false };
  if (RE.truecolor.test(seq)) return { kind: "truecolor", incomplete: false };
  if (RE.osc11.test(seq)) return { kind: "osc11", incomplete: false };
  if (isReplyPrefix(seq)) return { kind: "partial", incomplete: true };
  return { kind: "keystroke", incomplete: false };
}

/** True when `seq` could be the start of a probe reply (ESC/CSI/OSC/DCS). */
export function isReplyPrefix(seq: string): boolean {
  if (seq === "") return false;
  if (seq === "\x1b") return true;
  if (!seq.startsWith("\x1b")) return false;
  return /^\x1b(?:\[\?|P>|\]4|\]11)/.test(seq);
}

/**
 * Split a complete terminated reply from trailing input. Returns the reply
 * slice and the remainder; if no terminator, the whole string is the reply
 * (caller holds it for the late-reply grace) and rest is empty.
 */
export function drainLateReply(input: string): { reply: string; rest: string } {
  const da1 = RE.da1.exec(input);
  if (da1) return { reply: da1[0], rest: input.slice(da1[0].length) };
  for (const re of [RE.decrpm, RE.xtversion, RE.truecolor, RE.osc11]) {
    const m = re.exec(input);
    if (m) return { reply: m[0], rest: input.slice(m[0].length) };
  }
  return { reply: input, rest: "" };
}

export interface TerminalCapabilities {
  syncOutput: boolean;
  theme: "dark" | "light";
  colorLevel: ColorLevel;
  probed: boolean;
}

export interface StartupProbeOptions {
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
  env?: Record<string, string | undefined>;
  /** Maximum time to listen for terminal replies before falling back to env (ms). */
  timeoutMs?: number;
  /** Called asynchronously once replies arrive or the short timeout expires. */
  onResult?: (caps: TerminalCapabilities) => void;
}

/**
 * Non-blocking startup terminal capability probe (DECRQM 2026 + OSC 11 + color level).
 *
 * Immediately computes a safe env fallback. When both stdin and stdout are real
 * TTYs (and not under dumb/CI/test-disabled environments), emits DECRQM 2026 and
 * OSC 11 queries and listens briefly with an unref'd timer so non-TTY/PTY tests
 * never hang. Returns a cancel/cleanup callback.
 */
export function startTerminalCapabilityProbe(opts: StartupProbeOptions = {}): () => void {
  const env = opts.env ?? (process.env as Record<string, string | undefined>);
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const isTty = Boolean(stdin?.isTTY && stdout?.isTTY);
  const fallback: TerminalCapabilities = {
    syncOutput: !env.TMUX,
    theme: detectTheme(env),
    colorLevel: detectColorLevel(env, isTty),
    probed: false,
  };

  if (
    !isTty ||
    env.TERM === "dumb" ||
    env.TERM === "unknown" ||
    env.CI !== undefined ||
    env.HZ_DISABLE_TERM_PROBE === "1" ||
    env.HZ_TERM_PROBE === "0" ||
    (process.platform === "win32" && env.HZ_TERM_PROBE !== "1")
  ) {
    opts.onResult?.(fallback);
    return () => {};
  }

  const rawStdin = stdin as NodeJS.ReadStream & {
    isRaw?: boolean;
    setRawMode?: (mode: boolean) => void;
  };
  const wasRaw = rawStdin.isRaw === true;
  if (!wasRaw && typeof rawStdin.setRawMode !== "function") {
    opts.onResult?.(fallback);
    return () => {};
  }

  let settled = false;
  let enabledRaw = false;
  let buf = "";
  let syncOutput = fallback.syncOutput;
  let theme = fallback.theme;
  let gotSync = false;
  let gotTheme = false;

  const restoreRaw = (): void => {
    if (enabledRaw) {
      enabledRaw = false;
      try {
        rawStdin.setRawMode?.(wasRaw);
      } catch {
        /* ignore */
      }
    }
  };
  const disposeGuard = registerTerminalRestore(restoreRaw);

  const finish = (probed: boolean): void => {
    if (settled) return;
    settled = true;
    disposeGuard();
    clearTimeout(timer);
    try {
      stdin.off("data", onData);
    } catch {
      /* ignore */
    }
    restoreRaw();
    opts.onResult?.({
      syncOutput,
      theme,
      colorLevel: fallback.colorLevel,
      probed,
    });
  };

  const onData = (chunk: Buffer | string): void => {
    if (settled) return;
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    buf += text;
    // Drain any complete probe replies out of the buffer.
    let guard = 0;
    while (buf.length > 0 && guard++ < 8) {
      const cls = classifyTermReply(buf);
      if (cls.incomplete) return;
      if (cls.kind === "keystroke") break;
      const { reply, rest } = drainLateReply(buf);
      if (cls.kind === "decrpm") {
        const parsed = parseSyncOutputDecrpm(reply);
        if (parsed !== undefined) {
          syncOutput = parsed;
          gotSync = true;
        }
      } else if (cls.kind === "osc11") {
        const parsed = parseOsc11Theme(reply);
        if (parsed !== undefined) {
          theme = parsed;
          gotTheme = true;
        }
      }
      if (rest === buf) break;
      buf = rest;
    }
    if (gotSync && gotTheme) finish(true);
  };

  const timeoutMs = Math.max(10, Math.min(250, Math.floor(opts.timeoutMs ?? 50)));
  const timer = setTimeout(() => finish(gotSync || gotTheme), timeoutMs);
  (timer as { unref?: () => void }).unref?.();

  try {
    if (!wasRaw) {
      rawStdin.setRawMode?.(true);
      enabledRaw = true;
    }
    stdin.on("data", onData);
    stdout.write(DECRQM_SYNC_OUTPUT + OSC11_BG_QUERY);
  } catch {
    finish(false);
  }

  return () => finish(gotSync || gotTheme);
}
