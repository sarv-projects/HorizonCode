/**
 * `shell_session` — an additive, fail-closed, guard-authorized INTERACTIVE
 * terminal the model can drive (HorizonCode `unified_exec` exec_command + write_stdin,
 * per HorizonCode bash-interactive / bash-pty-selection).
 *
 * Why a single tool with a `mode` parameter (rather than two tools): the three
 * actions (`start`, `write`, `close`) all operate on the SAME session registry
 * and share the same guard/kill/buffer discipline. One tool with a discriminated
 * `mode` is simpler to register, keeps the session map in one module, and maps
 * cleanly onto HorizonCode's exec_command (`start`) + write_stdin (`write`) pair plus
 * an explicit close. The model picks the action with `mode`.
 *
 * Relationship to `shell.ts`: shell.ts is the ONE-SHOT path and KEEPS its
 * INTERACTIVE_BLOCKLIST (vim/less/top/REPLs...). This tool is the EXPLICIT
 * opt-in for interactivity, so it does NOT apply that blocklist — a session is
 * exactly what the model asked for. shell.ts is untouched by this file.
 *
 * Guard admission (fail-closed): every command START goes through the kernel
 * guard as a `shell.exec` effect — `ctx.guard({ kind: "shell.exec", target:
 * command })`. A `deny` refuses WITHOUT spawning; an `ask` routes through
 * `ctx.approve({ title: "Run interactive command", ... }, action)` and refuses
 * on decline. No new GuardAction kind is introduced: a PTY session is still a
 * shell.exec effect (contracts.ts unchanged; additive surface: none).
 * Admission at `start` covers only the start command: a shell/REPL session
 * runs whatever is typed next. So EVERY `write` is admitted again as a
 * `shell.exec` effect whose target is the typed input line(s) (per line, the
 * unterminated tail carried across writes and admitted once completed); deny refuses, ask prompts (showing
 * session command + input), decline writes nothing. Input containing control
 * characters (other than tab/newline) is refused: a PTY's line editing would
 * let the shell run something other than the text that was admitted. An `always` answer mints
 * the usual exact-target grant, i.e. exactly that input line. `close` only
 * kills an admitted session and needs no admission.
 *
 * Concurrency: `concurrencyClass: "exclusive"` (R-tools-39) — a terminal
 * session is serial with shell and with other sessions. loop.ts needs no change
 * (concurrencyClassOf reads this field from the registry).
 *
 * PTY selection (capability-detected, env opt-out, piped fallback): when a PTY
 * backend is available AND not opted out, the command runs under util-linux
 * `script` (`["script","-qec", command, "/dev/null"]`) so the child gets a real
 * /dev/pts tty; otherwise it runs piped (`["bash","-lc", command]`). The opt-out
 * env var is `HZ_NO_PTY=1` (per the internal PI_NO_PTY). Capability
 * detection checks `Bun.which("script")`. `canUseInteractivePty` is pure and
 * injectable so tests force PTY-vs-piped deterministically on a headless host.
 * Both argv forms go through spawnOwned and the SAME guard/kill/buffer path.
 *
 * Kill ladder / lifecycle: sessions are spawnOwned foreground owned processes
 * (longLived:false, detached:true — own process group), killed exactly like
 * shell.ts: `process.kill(-pid, "SIGTERM")` → KILL_GRACE_MS → SIGKILL to the
 * group and the child. A descendant that calls setsid() can still escape the
 * group kill — the documented residual (owned-spawn.ts header / docs/11);
 * NF-016 owns the OS-level fix. Sessions are bounded (MAX_SESSIONS), have an
 * idle timeout and an overall/wall timeout, and are killed on explicit `close`.
 *
 * Output format MATCHES HorizonCode unified_exec: `Exit code: <n>` (or `Signal:
 * <sig>` when killed), `Wall time: <s>s` (0.1s rounding), `Total output lines:
 * <n>` ONLY when the buffer was truncated/capped, then `Output:` + the
 * (minimised) buffered text. A still-running session reports its id + running
 * status + newly buffered output under `Output:` with no exit code. Over-budget
 * buffers spill via planToolOutputCap/writeSpillFile (core/output-budget.ts).
 */

import * as path from "node:path";
import type { GuardAction, Tool, ToolContext, ToolResult } from "../contracts";
import { tunnelPermissionError } from "../core/guards/defect-tunnel";
import { guardEffectivelyAllows } from "../core/guard-g1-wire";
import { newId } from "../contracts";
import { sha256Hex } from "../core/canon";
import {
  effectHostKernelMode,
  tryKernelShellSessionCloseRoute,
  tryKernelShellSessionResizeRoute,
  tryKernelShellSessionStartRoute,
  tryKernelShellSessionWriteRoute,
} from "../core/effect-kernel-mutation-route";
import type { KernelClient } from "../core/kernel";
import { kernelStateDir, spawnOwned, type OwnedProc } from "../core/owned-spawn";
import { reattachPtyDaemonSession } from "../core/pty-daemon-client";
import { kernelEnforcesProcessSandbox } from "../core/sandbox-spawn";
import { planToolOutputCap, writeSpillFile } from "../core/output-budget";
import { spillDir } from "../core/paths";
import { shellCompoundRefusal } from "../core/shell-split";
import { invisibleUnicodeError, killProcessTree, resolvePath, resolveShellArgv, scrubEnv, truncate, resolveRealTarget } from "./helpers";
import { wallSeconds } from "./exec-output-format";
import { minimiseShellOutput } from "./shell";

const MAX_OUTPUT = 30_000;
const MAX_RAW_FOR_SPILL = MAX_OUTPUT * 2;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
/** Default idle window: a session with no read/write for this long is killed. */
const DEFAULT_IDLE_MS = 120_000;
/** How long a terminated session gets on SIGTERM before SIGKILL (shell.ts shape). */
const KILL_GRACE_MS = 2000;
/** Most live sessions at once; starting one more is refused with a typed error. */
const MAX_SESSIONS = 4;
/**
 * How long `start`/`write` wait for the child to settle before reporting it as
 * still running. A command that exits within this window reports its exit code
 * synchronously; a longer-lived one reports as running and keeps draining.
 */
const SETTLE_MS = 500;
const SETTLE_SANDBOX_MS = 1500;

async function settleMsFor(ctx: ToolContext): Promise<number> {
  if (ctx.kernel !== undefined && (await kernelEnforcesProcessSandbox(ctx.kernel))) return SETTLE_SANDBOX_MS;
  return SETTLE_MS;
}
/** Opt-out env var: `HZ_NO_PTY=1` disables the PTY backend (per HorizonCode PI_NO_PTY). */
export const NO_PTY_ENV = "HZ_NO_PTY";

type SessionMode = "start" | "write" | "resize" | "close";

/** One live interactive session. */
interface Session {
  id: string;
  ownerSessionId: string;
  proc: OwnedProc;
  /** The command that was guard-admitted at start (for diagnostics). */
  command: string;
  /** Rolling, capped output buffer (stop buffering past MAX_OUTPUT, keep draining). */
  buffer: string;
  /** True once the buffer hit the cap: the model sees `Total output lines:`. */
  truncated: boolean;
  /**
   * Raw (uncapped) capture for THIS read window, kept only to spill the original
   * bytes on cap. Reset with `buffer` on every `takeBuffer`, so it is both
   * bounded (never accumulates across the session lifetime) and scoped to the
   * report it backs (the spilled bytes match the truncated window reported).
   */
  rawForSpill: string;
  startedAt: number;
  lastActivity: number;
  /** Absolute wall-clock budget; the session is killed when it is exceeded. */
  overallTimeoutMs: number;
  /** Idle budget; the session is killed after this long with no read/write. */
  idleTimeoutMs: number;
  exited: boolean;
  /**
   * The unterminated tail of the input admitted so far (text written with no
   * newline yet). The next write is admitted as `partial + chunk`, so splitting
   * one command across writes cannot dodge the per-line guard.
   */
  partial: string;
  killTimer?: ReturnType<typeof setTimeout>;
  /** Per-session guard timer: fires on idle/overall timeout and kills the tree. */
  watchdog?: ReturnType<typeof setTimeout>;
}

/** The process-wide session registry (bounded by MAX_SESSIONS). */
const sessions = new Map<string, Session>();

/** Kernel-OwnerLog sessions under EXTENDED (1116) — close prefers kernel route. */
type KernelShellSessionEntry = {
  id: string;
  pid: number;
  command: string;
  ownerSessionId: string;
  workspace: string;
  logPath: string;
  kernelClient: KernelClient;
  /** Native/script/piped stamps from start (1138/1142). */
  pty: boolean;
  ptyBackend: "posix_openpt" | "script" | null;
  cols: number;
  rows: number;
  winsizeApplied: boolean;
  sigwinchSent: boolean;
  /** Session lives in hz-pty-daemon (1319). */
  ptyDaemon: boolean;
};
const kernelSessions = new Map<string, KernelShellSessionEntry>();

/**
 * Rulings 1116-1119/1142: register a kernel-OwnerLog-started shell_session so
 * write/close/resize can prefer kernel routes and retain PTY/SIGWINCH stamps.
 */
export function registerKernelShellSession(args: {
  id: string;
  pid: number;
  command: string;
  ownerSessionId: string;
  workspace: string;
  logPath: string;
  kernel: KernelClient;
  pty?: boolean;
  ptyBackend?: "posix_openpt" | "script" | null;
  cols?: number;
  rows?: number;
  winsizeApplied?: boolean;
  sigwinchSent?: boolean;
  ptyDaemon?: boolean;
}): void {
  kernelSessions.set(args.id, {
    id: args.id,
    pid: args.pid,
    command: args.command,
    ownerSessionId: args.ownerSessionId,
    workspace: args.workspace,
    logPath: args.logPath,
    kernelClient: args.kernel,
    pty: args.pty === true,
    ptyBackend: args.ptyBackend === "posix_openpt" || args.ptyBackend === "script" ? args.ptyBackend : null,
    cols: typeof args.cols === "number" && Number.isFinite(args.cols) && args.cols > 0 ? Math.trunc(args.cols) : 80,
    rows: typeof args.rows === "number" && Number.isFinite(args.rows) && args.rows > 0 ? Math.trunc(args.rows) : 24,
    winsizeApplied: args.winsizeApplied === true,
    sigwinchSent: args.sigwinchSent === true,
    ptyDaemon: args.ptyDaemon === true,
  });
}

export function isKernelShellSession(sessionId: string): boolean {
  return kernelSessions.has(sessionId);
}

/** Ruling 1142: PTY/winsize/SIGWINCH stamps for a kernel-listed shell_session. */
export function kernelShellSessionPtyInfo(sessionId: string): {
  pty: boolean;
  ptyBackend: "posix_openpt" | "script" | null;
  cols: number;
  rows: number;
  winsizeApplied: boolean;
  sigwinchSent: boolean;
  ptyDaemon: boolean;
} | undefined {
  const entry = kernelSessions.get(sessionId);
  if (entry === undefined) return undefined;
  return {
    pty: entry.pty,
    ptyBackend: entry.ptyBackend,
    cols: entry.cols,
    rows: entry.rows,
    winsizeApplied: entry.winsizeApplied,
    sigwinchSent: entry.sigwinchSent,
    ptyDaemon: entry.ptyDaemon,
  };
}

/** Ruling 1142: refresh winsize/SIGWINCH after a kernel resize. */
export function updateKernelShellSessionWinsize(
  sessionId: string,
  args: { cols: number; rows: number; winsizeApplied: boolean; sigwinchSent: boolean },
): boolean {
  const entry = kernelSessions.get(sessionId);
  if (entry === undefined) return false;
  entry.cols = args.cols;
  entry.rows = args.rows;
  entry.winsizeApplied = args.winsizeApplied;
  entry.sigwinchSent = args.sigwinchSent;
  return true;
}

/** Non-exited `shell_session` count for run-level terminal.run snapshots (ruling **298**). */
export function activeShellSessionCount(): number {
  let n = kernelSessions.size;
  for (const s of sessions.values()) {
    if (!s.exited) n += 1;
  }
  return n;
}

function fail(error: string): ToolResult {
  return { ok: false, output: "", error };
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function numberOr(value: unknown, fallback: number): number {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : fallback;
}

export interface PtyCapabilityOptions {
  /**
   * Whether a PTY backend binary is available. Injected so tests are
   * deterministic on a headless host; production passes
   * `Bun.which("script") !== null`.
   */
  backendAvailable: boolean;
  /** The opt-out env value (`process.env.HZ_NO_PTY`); "1" disables the PTY. */
  noPtyEnv?: string | undefined;
  /**
   * Ruling **1212**: platform for Windows honesty. Injected in tests; live
   * probe passes `process.platform`. `win32` never claims util-linux/`script`
   * PTY (no ConPTY ambient Bun path — matches kernel OwnerLog **1210**).
   */
  platform?: NodeJS.Platform;
}

/**
 * Pure, injectable PTY-selection predicate, per the internal
 * `canUseInteractiveBashPty`. Returns true ONLY when a PTY backend is actually
 * available AND the HZ_NO_PTY opt-out is not set. Kept side-effect-free so the
 * tests force PTY-vs-piped without a real tty.
 */
export function canUseInteractivePty(opts: PtyCapabilityOptions): boolean {
  if (opts.platform === "win32") return false;
  if (opts.noPtyEnv === "1") return false;
  return opts.backendAvailable === true;
}

/**
 * Ruling **1249**: Windows ConPTY is **not** a kernel OwnerLog shell_session
 * path. Kernel OwnerLog on win32 is piped-only (**1210**); Bun ambient never
 * claims util-linux/`script` PTY (**1212**). Always false until a ConPTY
 * OwnerLog route exists.
 */
export function shellSessionWindowsConPtyIsOwnerLog(): boolean {
  return false;
}

/** Live capability probe: `script` present on PATH and not opted out. */
function ptyAvailableNow(): boolean {
  return canUseInteractivePty({
    backendAvailable: Bun.which("script") !== null,
    noPtyEnv: process.env[NO_PTY_ENV],
    platform: process.platform,
  });
}

/**
 * The argv for a command, by selection. PTY: run under util-linux `script` so
 * the child sees a real /dev/pts tty. Piped: the always-works headless path.
 */
export function sessionArgv(command: string, usePty: boolean): string[] {
  return usePty ? ["script", "-qec", command, "/dev/null"] : resolveShellArgv(command);
}

/** SIGKILL to the session's process group and to the child itself. */
function hardKill(proc: OwnedProc): void {
  killProcessTree(proc.pid, "SIGKILL");
  try {
    proc.kill(9);
  } catch {
    /* already gone */
  }
}

/**
 * SIGTERM to the process GROUP first (so a child can flush/clean up), then
 * SIGKILL after KILL_GRACE_MS — the exact ladder shell.ts uses. The setsid
 * escape is a documented residual (owned-spawn.ts / docs/11), not bulletproof.
 */
function killSession(session: Session): void {
  killProcessTree(session.proc.pid, "SIGTERM");
  const timer = setTimeout(() => hardKill(session.proc), KILL_GRACE_MS);
  if (typeof (timer as { unref?: () => void }).unref === "function") (timer as { unref: () => void }).unref();
  session.killTimer = timer;
}

/** Drop a session: clear its timers and remove it from the registry. */
function dropSession(session: Session): void {
  if (session.watchdog !== undefined) clearTimeout(session.watchdog);
  if (session.killTimer !== undefined) clearTimeout(session.killTimer);
  sessions.delete(session.id);
}

/** (Re)arm the idle/overall watchdog: whichever budget expires first kills it. */
function armWatchdog(session: Session): void {
  if (session.watchdog !== undefined) clearTimeout(session.watchdog);
  if (session.exited) return;
  const now = Date.now();
  const idleDeadline = session.lastActivity + session.idleTimeoutMs;
  const overallDeadline = session.startedAt + session.overallTimeoutMs;
  const fireIn = Math.max(0, Math.min(idleDeadline, overallDeadline) - now);
  const timer = setTimeout(() => {
    if (session.exited) return;
    killSession(session);
  }, fireIn);
  if (typeof (timer as { unref?: () => void }).unref === "function") (timer as { unref: () => void }).unref();
  session.watchdog = timer;
}

/** Start draining stdout+stderr into the session buffer; capped like shell.ts. */
function startDraining(session: Session): void {
  const decoder = new TextDecoder();
  const pump = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
    const reader = stream.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        if (session.rawForSpill.length < MAX_RAW_FOR_SPILL) {
          session.rawForSpill += chunk.slice(0, MAX_RAW_FOR_SPILL - session.rawForSpill.length);
        }
        if (session.buffer.length >= MAX_OUTPUT) {
          session.truncated = true; // keep draining, stop buffering (shell.ts)
          continue;
        }
        session.buffer += chunk;
        if (session.buffer.length >= MAX_OUTPUT) session.truncated = true;
      }
    } catch {
      /* stream closed by a kill */
    }
  };
  void Promise.all([pump(session.proc.stdout), pump(session.proc.stderr)]).catch(() => {});
  const onExit = (): void => {
    session.exited = true;
    if (session.watchdog !== undefined) {
      clearTimeout(session.watchdog);
      session.watchdog = undefined;
    }
    if (session.killTimer !== undefined) {
      clearTimeout(session.killTimer);
      session.killTimer = undefined;
    }
  };
  void session.proc.exited.then(onExit, onExit);
}

/** Wait up to `ms` for `p` to settle; resolve true when it did. */
function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    const done = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    p.then(done, done);
  });
}

/**
 * The spill discipline from shell.ts: when the buffer was capped, write the
 * ORIGINAL bytes to the exact spill path/hash the loop will compute, so the
 * model-facing text stays the minimised/capped one but the spill is the raw
 * capture. Best effort; create-exclusive so the loop cannot replace it.
 */
function spillRawBeforeCap(ctx: ToolContext, modelText: string, raw: string): string {
  if (raw === "" || raw === modelText) return modelText;
  try {
    const plan = planToolOutputCap(modelText);
    if (!plan.truncated) return modelText;
    const file = path.join(spillDir(ctx.workspace), `${sha256Hex(modelText)}.txt`);
    writeSpillFile({ file, contents: raw });
  } catch {
    /* the loop's own spill remains the fallback */
  }
  return modelText;
}

/**
 * Drain + clear the buffered output for a report; minimised like shell.ts.
 * `rawForSpill` is cleared here too, in lockstep with `buffer`, so the raw
 * capture is scoped to exactly this read window: it never grows unbounded over
 * a long-lived session, and the bytes a later cap spills match the report they
 * back (not the whole session history).
 */
function takeBuffer(session: Session): { text: string; truncated: boolean; raw: string } {
  const minimised = minimiseShellOutput(session.buffer);
  const truncated = session.truncated;
  const raw = session.rawForSpill;
  session.buffer = "";
  session.truncated = false;
  session.rawForSpill = "";
  return { text: truncate(minimised.text, MAX_OUTPUT).replace(/\n+$/, ""), truncated, raw };
}

/**
 * Render a report in the HorizonCode unified_exec shape.
 *  - running: session id + "status: running", then `Output:` + buffered text.
 *  - exited: `Exit code: <n>` / `Signal: <sig>`, `Wall time: <s>s`,
 *    `Total output lines: <n>` ONLY when truncated, then `Output:` + text.
 */
function render(
  ctx: ToolContext,
  session: Session,
  phase: "running" | "exited",
  body: { text: string; truncated: boolean; raw: string },
): string {
  const lines: string[] = [];
  if (phase === "running") {
    lines.push(`Session: ${session.id}`);
    lines.push("Status: running");
  } else {
    const code = session.proc.exitCode;
    const signal = session.proc.signalCode;
    if (signal) lines.push(`Signal: ${signal}`);
    else lines.push(`Exit code: ${code === null ? "null" : code}`);
    lines.push(`Wall time: ${wallSeconds(Date.now() - session.startedAt)}s`);
  }
  if (body.truncated) {
    const count = body.text === "" ? 0 : body.text.split("\n").length;
    lines.push(`Total output lines: ${count}`);
  }
  lines.push("Output:");
  lines.push(body.text);
  const text = lines.join("\n");
  // Spill the raw bytes for THIS read window (captured by takeBuffer before it
  // cleared the buffer), not the whole session history.
  return spillRawBeforeCap(ctx, text, body.raw);
}

/**
 * Check `shellCompoundRefusal`, allowing literal parentheses that appear only
 * inside properly-closed single/double quotes (e.g. `bun -e "fn()"`), while
 * still refusing unquoted subshells, `$(...)`, backticks, `${...}`, and heredocs.
 */
function interactiveCompoundRefusal(command: string): string | undefined {
  const refusal = shellCompoundRefusal(command);
  if (refusal === undefined) return undefined;
  if (!refusal.includes("subshell parentheses")) return refusal;
  let stripped = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote === null) {
      if (ch === "\\" && i + 1 < command.length) {
        stripped += ch + command[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        stripped += ch;
        continue;
      }
      stripped += ch;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
      stripped += ch === "(" || ch === ")" ? "_" : ch;
    } else {
      if (ch === "\\" && i + 1 < command.length) {
        const next = command[i + 1]!;
        stripped += next === "(" || next === ")" ? "__" : ch + next;
        i += 1;
        continue;
      }
      if (ch === '"') {
        quote = null;
        stripped += ch;
        continue;
      }
      if (ch === "$" && command[i + 1] === "(") {
        stripped += "$(";
        i += 1;
        continue;
      }
      stripped += ch === "(" || ch === ")" ? "_" : ch;
    }
  }
  if (quote !== null) return refusal;
  return shellCompoundRefusal(stripped);
}

/** Duck-type ToolContext.kernel when the runtime passed a real KernelClient. */
function kernelClientFromCtx(ctx: ToolContext): KernelClient | undefined {
  const candidate = ctx.kernel as unknown;
  if (
    candidate !== null &&
    typeof candidate === "object" &&
    typeof (candidate as KernelClient).executeEffect === "function" &&
    typeof (candidate as KernelClient).makeLease === "function"
  ) {
    return candidate as KernelClient;
  }
  return undefined;
}

async function startSession(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  if (typeof args.command !== "string" || args.command.trim() === "") return fail("command is required");
  const command = args.command;
  const invisibleStart = invisibleUnicodeError(command, "a shell command");
  if (invisibleStart !== undefined) return fail(invisibleStart);
  const compoundStart = interactiveCompoundRefusal(command);
  if (compoundStart !== undefined) return fail(compoundStart);
  if (ctx.signal.aborted) return fail("aborted");

  const cwdTarget =
    typeof args.cwd === "string" && args.cwd !== ""
      ? resolveRealTarget(ctx.cwd, args.cwd, ctx.workspace)
      : undefined;
  const dir = cwdTarget !== undefined ? cwdTarget.real : ctx.cwd;
  const customCwd = cwdTarget !== undefined && dir !== ctx.cwd;

  if (cwdTarget !== undefined && !cwdTarget.inside) {
    const readAction: GuardAction = { kind: "fs.read", target: dir };
    const readDecision = await ctx.guard(readAction);
    if (readDecision.decision === "deny") {
      return fail(`denied by policy${readDecision.reason ? `: ${readDecision.reason}` : ""}`);
    }
    if (readDecision.decision === "ask" && !guardEffectivelyAllows(readDecision)) {
      const readApproved = await ctx.approve(
        { title: "Access working directory outside workspace", detail: dir, kind: "fs.read" },
        readAction,
      );
      if (!readApproved) return fail("declined by user");
    }
  }

  // Guard admission — fail-closed, BEFORE any spawn (reuses shell.exec).
  const action: GuardAction = customCwd
    ? { kind: "shell.exec", target: command, detail: { cwd: dir } }
    : { kind: "shell.exec", target: command };
  const decision = await ctx.guard(action);
  if (decision.decision === "deny") {
    return fail(`denied by policy${decision.reason ? `: ${decision.reason}` : ""}`);
  }
  if (decision.decision === "ask" && !guardEffectivelyAllows(decision)) {
    const detail = customCwd ? `${command} (cwd: ${dir})` : command;
    const approved = await ctx.approve({ title: "Run interactive command", detail, kind: "shell.exec" }, action);
    if (!approved) return fail("declined by user");
  }
  if (ctx.signal.aborted) return fail("aborted");

  // Ruling 1146/1149/1155: tool-path mode:start OwnerLog under EXTENDED + KernelClient;
  // EffectHost-on never falls through to ambient Bun spawn.
  const kernel = kernelClientFromCtx(ctx);
  const extended = (process.env.HZ_EFFECT_HOST_KERNEL_EXTENDED ?? "").trim() === "1";
  let startedMissDetail: string | undefined;
  if (kernel !== undefined && extended) {
    const colsRaw = args.cols;
    const rowsRaw = args.rows;
    const cols =
      typeof colsRaw === "number" && Number.isFinite(colsRaw) && colsRaw > 0
        ? Math.trunc(colsRaw)
        : undefined;
    const rows =
      typeof rowsRaw === "number" && Number.isFinite(rowsRaw) && rowsRaw > 0
        ? Math.trunc(rowsRaw)
        : undefined;
    const cwdArg =
      typeof args.cwd === "string" && args.cwd.trim() !== "" ? args.cwd.trim() : undefined;
    const started = await tryKernelShellSessionStartRoute(
      kernel,
      ctx.workspace,
      `shell-session-start-${Date.now().toString(36)}`,
      {
        command,
        ...(cwdArg !== undefined ? { cwd: cwdArg } : {}),
        ...(cols !== undefined ? { cols } : {}),
        ...(rows !== undefined ? { rows } : {}),
      },
      { sessionId: ctx.sessionId, admittedByLoop: true },
    );
    if (started?.result.ok === true) {
      registerKernelShellSession({
        id: started.sessionId,
        pid: started.pid,
        command: started.command,
        ownerSessionId: ctx.sessionId,
        workspace: ctx.workspace,
        logPath: started.logPath,
        kernel,
        pty: started.pty,
        ptyBackend: started.ptyBackend,
        cols: started.cols,
        rows: started.rows,
        winsizeApplied: started.winsizeApplied,
        sigwinchSent: started.sigwinchSent,
        ptyDaemon: started.ptyDaemon,
      });
      return { ok: true, output: started.result.output };
    }
    startedMissDetail =
      started?.result.error ??
      started?.result.output ??
      "kernel shell_session.start refused";
  }
  if (effectHostKernelMode(process.env) !== "off") {
    const output =
      startedMissDetail ??
      (kernel === undefined
        ? "shell_session.start requires KernelClient under EffectHost (no ambient Bun fallback)"
        : !extended
          ? "shell_session.start requires HZ_EFFECT_HOST_KERNEL_EXTENDED=1 under EffectHost (no ambient Bun fallback)"
          : "kernel shell_session.start refused (no ambient Bun fallback under EffectHost)");
    return fail(output);
  }

  // Prune any exited/timed-out sessions so 4 exits never permanently exhaust MAX_SESSIONS.
  for (const existing of [...sessions.values()]) {
    if (existing.exited) dropSession(existing);
  }
  // Bound the registry: refuse (typed) the start that would exceed the cap,
  // AFTER admission so nothing is spawned.
  if (sessions.size >= MAX_SESSIONS) {
    return fail(`session limit reached (${MAX_SESSIONS} live sessions); close one before starting another`);
  }
  const overallTimeoutMs = Math.min(numberOr(args.timeoutMs, DEFAULT_TIMEOUT_MS), MAX_TIMEOUT_MS);
  const idleTimeoutMs = Math.min(numberOr(args.idleMs, DEFAULT_IDLE_MS), MAX_TIMEOUT_MS);
  const usePty = ptyAvailableNow();
  const argv = sessionArgv(command, usePty);

  let proc: OwnedProc;
  try {
    proc = (
      await spawnOwned(argv, {
        stateDir: kernelStateDir(ctx.workspace),
        label: "shell_session",
        cwd: dir,
        env: scrubEnv(),
        // stdin must be a pipe so `write` can feed the running session — this
        // differs from shell.ts (which ignores stdin) but it is still a
        // foreground owned spawn (longLived:false), its own process group.
        stdio: { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
        detached: process.platform !== "win32",
        longLived: false,
        sandboxWrap: ctx.sandboxMode === "danger-full-access" ? false : "auto",
        sandboxMode: ctx.sandboxMode ?? "workspace-write",
        kernel: ctx.kernel,
      })
    ).proc;
  } catch (e) {
    tunnelPermissionError(e);
    return fail(`failed to start session: ${msg(e)}`);
  }

  const now = Date.now();
  const session: Session = {
    id: newId(),
    ownerSessionId: ctx.sessionId,
    proc,
    command,
    buffer: "",
    truncated: false,
    rawForSpill: "",
    startedAt: now,
    lastActivity: now,
    overallTimeoutMs,
    idleTimeoutMs,
    exited: false,
    partial: "",
  };
  sessions.set(session.id, session);
  startDraining(session);

  // Let a short-lived command report its exit synchronously (HorizonCode shape).
  // Overall timeout does not run during this window — a short budget must not
  // expire before we can return Session / Status: running.
  const settled = await settlesWithin(session.proc.exited, await settleMsFor(ctx));
  if (settled || session.exited) {
    session.exited = true;
    const body = takeBuffer(session);
    const out = render(ctx, session, "exited", body);
    dropSession(session);
    return { ok: true, output: out };
  }
  // Still running: report id + running status + buffered output so far.
  session.startedAt = Date.now();
  session.lastActivity = Date.now();
  const body = takeBuffer(session);
  armWatchdog(session);
  return { ok: true, output: render(ctx, session, "running", body) };
}

/** Split typed text into lines on any newline form (\n, \r\n, \r). */
function inputLines(text: string): string[] {
  return text.split(/\r\n|\n|\r/);
}

/**
 * C0 control characters (and DEL) other than tab/CR/LF. Under a PTY the line
 * discipline and readline act on these (Ctrl-U kill-line, Ctrl-W, backspace,
 * Ctrl-C/D, ESC sequences), so the shell can execute something other than the
 * text the guard saw. `write` input containing any of them is refused.
 */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
/**
 * Longest input line (complete or unterminated) a session accepts; longer is
 * refused. A tty in canonical mode holds ~4095 bytes per line and drops the
 * excess (verified on a real `script` PTY with bash: 4000 intact, 4100 cut),
 * so a longer line could run truncated, differing from the admitted text.
 * Approval prompts show the whole line, so approved text equals executed text.
 */
const MAX_LINE = 4000;
/** Per-write ceilings; they bound how many approval prompts one write can raise. */
const MAX_WRITE_LINES = 64;
const MAX_WRITE_BYTES = 64 * 1024;

/** The part of `text` after its last newline: the line still being typed. */
function unterminatedTail(text: string): string {
  const lines = inputLines(text);
  return lines[lines.length - 1] ?? "";
}

/**
 * Admit the input line(s) of one write. Each non-blank line (the carried-over
 * unterminated tail joined to the new text) goes through the kernel guard as
 * `shell.exec` with the line as target, so deny rules, allowlists, the ask
 * prompt and exact-input `always` grants apply per typed command. Returns a
 * refusal result, or undefined when every line is admitted. Nothing is written
 * to stdin before this returns undefined.
 */
async function admitInput(session: Session, input: string, ctx: ToolContext): Promise<ToolResult | undefined> {
  // Only COMPLETE lines are admitted now; the unterminated tail is carried
  // (see `partial`) and admitted once a later write completes it, so a
  // fragment never prompts on its own. Nothing executes before a newline.
  const complete = inputLines(session.partial + input).slice(0, -1);
  const lines = [...new Set(complete.map((l) => l.trim()).filter((l) => l !== ""))];
  for (const line of lines) {
    const compoundLine = interactiveCompoundRefusal(line);
    if (compoundLine !== undefined) return fail(compoundLine);
    const action: GuardAction = { kind: "shell.exec", target: line };
    const decision = await ctx.guard(action);
    if (decision.decision === "deny") {
      return fail(`denied by policy${decision.reason ? `: ${decision.reason}` : ""}`);
    }
    if (decision.decision === "ask" && !guardEffectivelyAllows(decision)) {
      const approved = await ctx.approve(
        { title: "Send input to interactive session", detail: `${session.command} <- ${line}`, kind: "shell.exec" },
        action,
      );
      if (!approved) return fail("declined by user");
    }
  }
  return undefined;
}

async function writeKernelSession(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  if (ctx.signal.aborted) return fail("aborted");
  if (typeof args.sessionId !== "string" || args.sessionId === "") return fail("sessionId is required");
  const kernelEntry = kernelSessions.get(args.sessionId);
  if (kernelEntry === undefined) {
    return fail("mode:write requires a kernel OwnerLog shell_session (EXTENDED)");
  }
  if (kernelEntry.ownerSessionId !== ctx.sessionId) {
    return fail("session belongs to a different chat session");
  }
  const rawInput = typeof args.input === "string" ? args.input : "";
  const input = rawInput.replace(/\r\n|\r/g, "\n");
  if (CONTROL_CHARS.test(input)) {
    return fail("control characters are not allowed in shell_session input (only tab and newline)");
  }
  const invisible = invisibleUnicodeError(input, "shell_session input");
  if (invisible !== undefined) return fail(invisible);
  const sentLines = input.endsWith("\n") ? input.slice(0, -1).split("\n") : input.split("\n");
  if (sentLines.length > MAX_WRITE_LINES || Buffer.byteLength(input, "utf8") > MAX_WRITE_BYTES) {
    return fail(`input too large for one write (max ${MAX_WRITE_LINES} lines and ${MAX_WRITE_BYTES / 1024} KiB); send it in smaller writes`);
  }
  if (sentLines.some((l) => Buffer.byteLength(l, "utf8") > MAX_LINE)) {
    return fail(`input line too long (max ${MAX_LINE} bytes per line); send shorter lines`);
  }
  if (ctx.signal.aborted) return fail("aborted");
  // Ruling 1145: tool-path mode:write routes kernel sessions (parity with close/resize).
  const wrote = await tryKernelShellSessionWriteRoute(
    kernelEntry.kernelClient,
    kernelEntry.workspace,
    `shell-session-write-${Date.now().toString(36)}`,
    { sessionId: kernelEntry.id, input },
    { sessionId: ctx.sessionId, admittedByLoop: true },
  );
  if (wrote?.result.ok !== true) {
    const output =
      wrote?.result.error ?? wrote?.result.output ?? "kernel shell_session.write refused";
    return fail(output);
  }
  return { ok: true, output: wrote.result.output };
}

async function writeToSession(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  if (ctx.signal.aborted) return fail("aborted");
  if (typeof args.sessionId !== "string" || args.sessionId === "") return fail("sessionId is required");
  // Ruling 1145: registered kernel OwnerLog sessions write via kernel (not ambient Bun map).
  if (kernelSessions.has(args.sessionId)) {
    return await writeKernelSession(args, ctx);
  }
  const session = sessions.get(args.sessionId);
  if (session === undefined) return fail(`no such session: ${args.sessionId}`);
  if (session.ownerSessionId !== ctx.sessionId) return fail("session belongs to a different chat session");
  if (session.exited) {
    const body = takeBuffer(session);
    const out = render(ctx, session, "exited", body);
    dropSession(session);
    return { ok: true, output: out };
  }
  const rawInput = typeof args.input === "string" ? args.input : "";
  // Normalize every newline form to "\n" BEFORE admission and the write. Admission
  // splits on \r too, but a piped bash does not: it would run "a\rb" as ONE
  // command while the guard saw "a" and "b". Writing the normalized text makes
  // the admitted lines exactly the lines the shell executes, on PTY and pipe.
  const input = rawInput.replace(/\r\n|\r/g, "\n");
  if (CONTROL_CHARS.test(input)) {
    return fail("control characters are not allowed in shell_session input (only tab and newline)");
  }
  const invisible = invisibleUnicodeError(input, "shell_session input");
  if (invisible !== undefined) return fail(invisible);
  const sentLines = input.endsWith("\n") ? input.slice(0, -1).split("\n") : input.split("\n");
  if (sentLines.length > MAX_WRITE_LINES || Buffer.byteLength(input, "utf8") > MAX_WRITE_BYTES) {
    return fail(`input too large for one write (max ${MAX_WRITE_LINES} lines and ${MAX_WRITE_BYTES / 1024} KiB); send it in smaller writes`);
  }
  if (inputLines(session.partial + input).some((l) => Buffer.byteLength(l, "utf8") > MAX_LINE)) {
    return fail(`input line too long (max ${MAX_LINE} bytes per line); send shorter lines`);
  }
  // Fail-closed: admission at start covers ONLY the start command. A shell or
  // REPL session executes whatever is typed next, so every write is admitted
  // as a shell.exec effect whose target is the typed input line(s).
  const admission = await admitInput(session, input, ctx);
  if (admission !== undefined) return admission;
  if (ctx.signal.aborted) return fail("aborted");
  const combined = session.partial + input;
  const lastNl = combined.lastIndexOf("\n");
  const toSend = lastNl === -1 ? "" : combined.slice(0, lastNl + 1);
  const nextPartial = lastNl === -1 ? combined : combined.slice(lastNl + 1);
  if (toSend !== "") {
    try {
      const writer = (session.proc.stdin as unknown as { write(chunk: string): void; flush?: () => void }) ?? undefined;
      if (writer === undefined || typeof writer.write !== "function") {
        return fail("session stdin is not writable");
      }
      writer.write(toSend);
      if (typeof writer.flush === "function") writer.flush();
    } catch (e) {
      tunnelPermissionError(e);
      return fail(`failed to write to session: ${msg(e)}`);
    }
  }
  session.partial = nextPartial;
  session.lastActivity = Date.now();
  armWatchdog(session);

  const settled = await settlesWithin(session.proc.exited, await settleMsFor(ctx));
  if (settled || session.exited) {
    session.exited = true;
    const body = takeBuffer(session);
    const out = render(ctx, session, "exited", body);
    dropSession(session);
    return { ok: true, output: out };
  }
  const body = takeBuffer(session);
  armWatchdog(session);
  return { ok: true, output: render(ctx, session, "running", body) };
}

async function resizeKernelSession(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  if (typeof args.sessionId !== "string" || args.sessionId === "") return fail("sessionId is required");
  const kernelEntry = kernelSessions.get(args.sessionId);
  if (kernelEntry === undefined) {
    return fail("mode:resize requires a kernel OwnerLog shell_session (EXTENDED native PTY)");
  }
  if (kernelEntry.ownerSessionId !== ctx.sessionId) {
    return fail("session belongs to a different chat session");
  }
  const colsRaw = args.cols;
  const rowsRaw = args.rows;
  const cols =
    typeof colsRaw === "number" && Number.isFinite(colsRaw) && colsRaw > 0
      ? Math.trunc(colsRaw)
      : undefined;
  const rows =
    typeof rowsRaw === "number" && Number.isFinite(rowsRaw) && rowsRaw > 0
      ? Math.trunc(rowsRaw)
      : undefined;
  const resized = await tryKernelShellSessionResizeRoute(
    kernelEntry.kernelClient,
    kernelEntry.workspace,
    `shell-session-resize-${Date.now().toString(36)}`,
    {
      sessionId: kernelEntry.id,
      ...(cols !== undefined ? { cols } : {}),
      ...(rows !== undefined ? { rows } : {}),
    },
    { sessionId: ctx.sessionId, admittedByLoop: true },
  );
  if (resized?.result.ok !== true) {
    const output =
      resized?.result.error ??
      resized?.result.output ??
      "kernel shell_session.resize refused";
    return fail(output);
  }
  updateKernelShellSessionWinsize(kernelEntry.id, {
    cols: resized.cols,
    rows: resized.rows,
    winsizeApplied: resized.winsizeApplied,
    sigwinchSent: resized.sigwinchSent,
  });
  return { ok: true, output: resized.result.output };
}

async function closeSession(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  if (typeof args.sessionId !== "string" || args.sessionId === "") return fail("sessionId is required");
  const kernelEntry = kernelSessions.get(args.sessionId);
  if (kernelEntry !== undefined) {
    if (kernelEntry.ownerSessionId !== ctx.sessionId) {
      return fail("session belongs to a different chat session");
    }
    const closed = await tryKernelShellSessionCloseRoute(
      kernelEntry.kernelClient,
      kernelEntry.workspace,
      `shell-session-close-${Date.now().toString(36)}`,
      kernelEntry.id,
      { sessionId: ctx.sessionId, admittedByLoop: true },
    );
    kernelSessions.delete(kernelEntry.id);
    if (closed?.result.ok === true) {
      return { ok: true, output: `Session ${kernelEntry.id} closed (terminated via kernel).` };
    }
    // Fall through to local kill if kernel close missed (process may still live).
    killProcessTree(kernelEntry.pid, "SIGTERM");
    return { ok: true, output: `Session ${kernelEntry.id} closed (terminated).` };
  }
  const session = sessions.get(args.sessionId);
  if (session === undefined) return fail(`no such session: ${args.sessionId}`);
  if (session.ownerSessionId !== ctx.sessionId) return fail("session belongs to a different chat session");
  if (!session.exited) killSession(session);
  const wasRunning = !session.exited;
  dropSession(session);
  return { ok: true, output: `Session ${session.id} closed${wasRunning ? " (terminated)" : ""}.` };
}

async function reattachDaemonSession(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  if (ctx.signal.aborted) return fail("aborted");
  if (typeof args.sessionId !== "string" || args.sessionId.trim() === "") return fail("sessionId is required");
  const afterOffset = typeof args.afterOffset === "number" && Number.isFinite(args.afterOffset) ? Math.max(0, Math.floor(args.afterOffset)) : 0;
  const stateDir = kernelStateDir(ctx.workspace);
  const parentStateDir = path.dirname(stateDir);
  const res =
    (await reattachPtyDaemonSession({ stateDir, sessionId: args.sessionId, afterOffset })) ??
    (await reattachPtyDaemonSession({ stateDir: parentStateDir, sessionId: args.sessionId, afterOffset }));
  if (res === null) return fail("no running hz-pty-daemon endpoint found for this workspace");
  const header = `Session ${res.sessionId} [reattached via pty-daemon${res.backend ? `:${res.backend}` : ""}; offset ${res.afterOffset}->${res.nextOffset}; ${res.exited ? `exited(${res.exitCode ?? "?"})` : "running"}${res.truncated ? "; truncated" : ""}]`;
  return { ok: true, output: res.data !== "" ? `${header}\n${res.data}` : header };
}

export const interactiveExecTool: Tool = {
  name: "shell_session",
  description:
    "Drive an interactive terminal session: start a command in a persistent PTY-backed session (mode:start), feed it stdin (mode:write), resize a native OwnerLog PTY (mode:resize), reattach to a surviving hz-pty-daemon session (mode:reattach), or terminate it (mode:close). Unlike the one-shot shell tool, this is the explicit opt-in for interactive programs. Every start, and every input line written later, is authorized as its own shell.exec effect.",
  parameters: {
    type: "object",
    properties: {
      mode: {
        type: "string",
        enum: ["start", "write", "resize", "reattach", "close"],
        description: "start a new session, write stdin, resize native PTY, reattach via hz-pty-daemon, or close it.",
      },
      command: { type: "string", description: "The command line to run (mode:start)." },
      input: { type: "string", description: "Text to feed to the session's stdin (mode:write). Include a trailing newline to submit a line." },
      sessionId: { type: "string", description: "The session id returned by a start (mode:write / mode:resize / mode:reattach / mode:close)." },
      afterOffset: { type: "number", description: "Byte cursor offset to replay from (mode:reattach; default 0)." },
      cwd: { type: "string", description: "Working directory relative to the workspace (mode:start; default: workspace)." },
      cols: { type: "number", description: "PTY columns (mode:start / mode:resize; default 80; TIOCSWINSZ on native posix_openpt OwnerLog)." },
      rows: { type: "number", description: "PTY rows (mode:start / mode:resize; default 24; TIOCSWINSZ on native posix_openpt OwnerLog)." },
      timeoutMs: { type: "number", description: `Overall wall-clock budget in ms (mode:start; default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}).` },
      idleMs: { type: "number", description: `Idle timeout in ms with no read/write before the session is killed (mode:start; default ${DEFAULT_IDLE_MS}).` },
    },
    required: ["mode"],
  },

  // R-tools-39: a terminal session is serial with shell and other sessions.
  concurrencyClass: "exclusive",

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    try {
      const mode = args.mode as SessionMode | "reattach" | undefined;
      if (mode === "start") return await startSession(args, ctx);
      if (mode === "write") return await writeToSession(args, ctx);
      if (mode === "close") return await closeSession(args, ctx);
      // Ruling 1144: kernel-listed sessions resize via OwnerLog (parity with close).
      if (mode === "resize") return await resizeKernelSession(args, ctx);
      if (mode === "reattach") return await reattachDaemonSession(args, ctx);
      return fail('mode is required (one of "start", "write", "resize", "reattach", "close")');
    } catch (e) {
      tunnelPermissionError(e);
      return fail(msg(e));
    }
  },
};

/** Test-only: number of live sessions in the registry. */
export function liveSessionCount(): number {
  return sessions.size;
}

/**
 * Test-only: the length of a live session's raw-spill capture. Lets a test
 * prove `rawForSpill` is scoped per read window (reset in `takeBuffer`) and so
 * neither grows unbounded across the session lifetime nor spills stale bytes.
 * Returns -1 when the session is unknown.
 */
export function rawForSpillLengthForTest(sessionId: string): number {
  const session = sessions.get(sessionId);
  return session === undefined ? -1 : session.rawForSpill.length;
}

/** Test-only: force-drop every session (kills live ones). Keeps suites isolated. */
export function resetSessionsForTest(): void {
  for (const session of [...sessions.values()]) {
    if (!session.exited) killSession(session);
    dropSession(session);
  }
  for (const entry of [...kernelSessions.values()]) {
    killProcessTree(entry.pid, "SIGKILL");
    kernelSessions.delete(entry.id);
  }
}
