/**
 * `shell_bg` — start, poll, wait on declarative `wake_on` triggers, read output from,
 * or kill background shell jobs. Supports both auto-backgrounded commands from
 * `shell-auto-background.ts` (C-7) and declarative `wake_on` background jobs (Track E).
 */

import type { GuardAction, Tool, ToolContext, ToolResult } from "../contracts";
import { tunnelPermissionError } from "../core/guards/defect-tunnel";
import {
  BACKGROUND_CAPTURE_MAX_BYTES,
  backgroundCapture,
  backgroundCapturesForSession,
  tailBackgroundOutput,
} from "../core/shell-auto-background";
import { killProcessTree, resolvePath, resolveShellArgv, scrubEnv, truncate } from "./helpers";
import { getExecutionCapability } from "../core/execution-capability";
import { kernelStateDir } from "../core/owned-spawn";
import { applyNonInteractiveEnv } from "../core/non-interactive-env";

const KILL_GRACE_MS = 2000;
const MAX_OUTPUT = 30_000;
const DEFAULT_TAIL_LINES = 80;
const MAX_QUEUED_WAKE_EVENTS = 1000;

export interface ShellBgWakeOn {
  exit?: boolean;
  match?: string[];       // regex (or literal fallback if invalid regex) matched against stdout/stderr lines/chunks
  silenceMs?: number;     // fire once output has been silent for >= silenceMs
  everyNMatches?: number; // fire every Nth match of `match` (default 1 when `match` is set and `everyNMatches` omitted)
}

export interface ShellBgWakeEvent {
  jobId: string;
  trigger: "exit" | "match" | "silence" | "every_n_matches";
  timestampMs: number;
  exitCode?: number | null;
  matchedPattern?: string;
  matchedLine?: string;
  matchCount?: number;
  silenceMs?: number;
}

export type ShellBgWakeListener = (event: ShellBgWakeEvent) => void;

interface CompiledPattern {
  raw: string;
  regex: RegExp | null;
}

interface StreamLineState {
  pending: string;
  pendingMatched: boolean;
}

interface ManagedBgJob {
  readonly jobId: string;
  readonly pid: number;
  readonly sessionId: string;
  readonly command: string;
  readonly cwd: string;
  readonly startedAtMs: number;
  readonly wakeOn?: ShellBgWakeOn;
  readonly compiledPatterns: CompiledPattern[];
  readonly everyNMatches: number;
  readonly useEveryNTrigger: boolean;
  readonly proc: ReturnType<typeof Bun.spawn>;
  readonly exitedPromise: Promise<void>;
  buffer: string;
  stdoutState: StreamLineState;
  stderrState: StreamLineState;
  matchCount: number;
  silenceTimer?: ReturnType<typeof setTimeout>;
  exitCode: number | null | undefined;
  signalCode: string | null | undefined;
  closed: boolean;
  stopped: boolean;
  exitEventEmitted: boolean;
}

interface WakeWaiter {
  resolve: (event: ShellBgWakeEvent | null) => void;
  timer?: ReturnType<typeof setTimeout>;
}

let nextJobSeq = 0;
const managedJobs = new Map<string, ManagedBgJob>();
const managedJobIdByPid = new Map<number, string>();
const wakeListeners = new Set<ShellBgWakeListener>();
const wakeQueues = new Map<string, ShellBgWakeEvent[]>();
const wakeWaiters = new Map<string, WakeWaiter[]>();

function fail(error: string): ToolResult {
  return { ok: false, output: "", error };
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    (t as { unref?: () => void }).unref?.();
  });
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function compilePattern(raw: string): CompiledPattern {
  try {
    return { raw, regex: new RegExp(raw) };
  } catch {
    return { raw, regex: null };
  }
}

function matchesPattern(compiled: CompiledPattern, text: string): boolean {
  return compiled.regex !== null ? compiled.regex.test(text) : text.includes(compiled.raw);
}

function parseWakeOn(raw: unknown): { value?: ShellBgWakeOn } | { error: string } {
  if (raw === undefined || raw === null) return { value: undefined };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "wake_on must be an object" };
  }
  const obj = raw as Record<string, unknown>;
  const out: ShellBgWakeOn = {};

  if (obj.exit !== undefined) {
    if (typeof obj.exit !== "boolean") return { error: "wake_on.exit must be a boolean" };
    out.exit = obj.exit;
  }

  if (obj.match !== undefined) {
    if (!Array.isArray(obj.match) || !obj.match.every((p) => typeof p === "string")) {
      return { error: "wake_on.match must be an array of strings" };
    }
    const nonEmpty = obj.match.filter((p) => p.length > 0);
    if (nonEmpty.length > 0) out.match = nonEmpty;
  }

  const rawSilence = obj.silenceMs ?? obj.silence_ms;
  if (rawSilence !== undefined) {
    if (typeof rawSilence !== "number" || !Number.isFinite(rawSilence) || rawSilence <= 0) {
      return { error: "wake_on.silenceMs must be a positive number" };
    }
    out.silenceMs = Math.floor(rawSilence);
  }

  const rawEvery = obj.everyNMatches ?? obj.every_n_matches;
  if (rawEvery !== undefined) {
    if (typeof rawEvery !== "number" || !Number.isFinite(rawEvery) || rawEvery < 1) {
      return { error: "wake_on.everyNMatches must be a number >= 1" };
    }
    out.everyNMatches = Math.floor(rawEvery);
  }

  const hasAny =
    out.exit !== undefined ||
    (out.match !== undefined && out.match.length > 0) ||
    out.silenceMs !== undefined ||
    out.everyNMatches !== undefined;
  return { value: hasAny ? out : undefined };
}

function clearJobSilenceTimer(job: ManagedBgJob): void {
  if (job.silenceTimer !== undefined) {
    clearTimeout(job.silenceTimer);
    job.silenceTimer = undefined;
  }
}

function armJobSilenceTimer(job: ManagedBgJob): void {
  clearJobSilenceTimer(job);
  const silenceMs = job.wakeOn?.silenceMs;
  if (silenceMs === undefined || silenceMs <= 0 || job.closed || job.stopped) return;
  const t = setTimeout(() => {
    job.silenceTimer = undefined;
    if (job.closed || job.stopped) return;
    emitWakeEvent(job.jobId, {
      jobId: job.jobId,
      trigger: "silence",
      timestampMs: Date.now(),
      silenceMs,
    });
  }, silenceMs);
  (t as { unref?: () => void }).unref?.();
  job.silenceTimer = t;
}

function emitWakeEvent(jobId: string, event: ShellBgWakeEvent): void {
  for (const listener of [...wakeListeners]) {
    try {
      listener(event);
    } catch {
      /* isolate listener errors */
    }
  }

  const waiters = wakeWaiters.get(jobId);
  if (waiters && waiters.length > 0) {
    const waiter = waiters.shift()!;
    if (waiters.length === 0) wakeWaiters.delete(jobId);
    if (waiter.timer !== undefined) clearTimeout(waiter.timer);
    waiter.resolve(event);
    return;
  }

  let queue = wakeQueues.get(jobId);
  if (queue === undefined) {
    queue = [];
    wakeQueues.set(jobId, queue);
  }
  if (queue.length >= MAX_QUEUED_WAKE_EVENTS) {
    queue.shift();
  }
  queue.push(event);
}

function evaluateLineForMatch(job: ManagedBgJob, line: string): void {
  if (job.compiledPatterns.length === 0 || line === "") return;
  for (const compiled of job.compiledPatterns) {
    if (matchesPattern(compiled, line)) {
      job.matchCount += 1;
      if (job.matchCount % job.everyNMatches === 0) {
        emitWakeEvent(job.jobId, {
          jobId: job.jobId,
          trigger: job.useEveryNTrigger ? "every_n_matches" : "match",
          timestampMs: Date.now(),
          matchedPattern: compiled.raw,
          matchedLine: line,
          matchCount: job.matchCount,
        });
      }
      return;
    }
  }
}

function handleJobChunk(job: ManagedBgJob, chunk: string, state: StreamLineState): void {
  if (chunk === "") return;

  if (job.buffer.length < BACKGROUND_CAPTURE_MAX_BYTES) {
    const room = BACKGROUND_CAPTURE_MAX_BYTES - job.buffer.length;
    job.buffer += chunk.slice(0, room);
  }

  if (job.wakeOn?.silenceMs && job.wakeOn.silenceMs > 0 && !job.closed && !job.stopped) {
    armJobSilenceTimer(job);
  }

  if (job.compiledPatterns.length === 0) return;

  const combined = state.pending + chunk;
  const parts = combined.split(/\r?\n/);
  const nextPending = parts.pop() ?? "";

  for (let i = 0; i < parts.length; i++) {
    const line = parts[i]!;
    if (i === 0 && state.pendingMatched) {
      state.pendingMatched = false;
      continue;
    }
    evaluateLineForMatch(job, line);
  }

  state.pending = nextPending;
  if (parts.length > 0) {
    state.pendingMatched = false;
  }

  if (state.pending !== "" && !state.pendingMatched) {
    for (const compiled of job.compiledPatterns) {
      if (matchesPattern(compiled, state.pending)) {
        state.pendingMatched = true;
        job.matchCount += 1;
        if (job.matchCount % job.everyNMatches === 0) {
          emitWakeEvent(job.jobId, {
            jobId: job.jobId,
            trigger: job.useEveryNTrigger ? "every_n_matches" : "match",
            timestampMs: Date.now(),
            matchedPattern: compiled.raw,
            matchedLine: state.pending,
            matchCount: job.matchCount,
          });
        }
        break;
      }
    }
  }
}

async function pumpStream(
  stream: ReadableStream<Uint8Array> | number | null | undefined,
  job: ManagedBgJob,
  state: StreamLineState,
): Promise<void> {
  if (!stream || typeof stream === "number") return;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const text = decoder.decode(value, { stream: true });
        handleJobChunk(job, text, state);
      }
    }
    const tail = decoder.decode();
    if (tail) handleJobChunk(job, tail, state);
  } catch {
    /* stream closed */
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
}

/** Subscribe to declarative wake events across all background shell jobs. Returns an unsubscribe function. */
export function onJobWake(listener: ShellBgWakeListener): () => void {
  wakeListeners.add(listener);
  return () => {
    wakeListeners.delete(listener);
  };
}

/** Drain and return all queued wake events for a job in FIFO order. */
export function drainWakeEvents(jobId: string): ShellBgWakeEvent[] {
  const queue = wakeQueues.get(jobId);
  if (!queue || queue.length === 0) return [];
  wakeQueues.delete(jobId);
  return queue;
}

/**
 * Wait deterministically for the next wake event on `jobId` without polling.
 * Returns immediately if an undrained wake event is already queued; resolves to
 * `null` if `timeoutMs` elapses before an event arrives.
 */
export function waitForJobWake(jobId: string, timeoutMs?: number): Promise<ShellBgWakeEvent | null> {
  const queue = wakeQueues.get(jobId);
  if (queue && queue.length > 0) {
    const ev = queue.shift()!;
    if (queue.length === 0) wakeQueues.delete(jobId);
    return Promise.resolve(ev);
  }

  return new Promise<ShellBgWakeEvent | null>((resolve) => {
    const waiter: WakeWaiter = { resolve };
    let list = wakeWaiters.get(jobId);
    if (list === undefined) {
      list = [];
      wakeWaiters.set(jobId, list);
    }
    list.push(waiter);

    if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs >= 0) {
      const t = setTimeout(() => {
        const current = wakeWaiters.get(jobId);
        if (current) {
          const idx = current.indexOf(waiter);
          if (idx >= 0) current.splice(idx, 1);
          if (current.length === 0) wakeWaiters.delete(jobId);
        }
        resolve(null);
      }, timeoutMs);
      (t as { unref?: () => void }).unref?.();
      waiter.timer = t;
    }
  });
}

/** Inspect whether a managed background job currently has an active silence timer (useful for tests/diagnostics). */
export function hasActiveSilenceTimer(jobId: string): boolean {
  return managedJobs.get(jobId)?.silenceTimer !== undefined;
}

/** Reset all managed background jobs, clearing timers and terminating any still-running processes (for tests). */
export async function clearAllManagedBgJobs(): Promise<void> {
  const pendingExits: Promise<void>[] = [];
  for (const job of managedJobs.values()) {
    job.stopped = true;
    clearJobSilenceTimer(job);
    if (!job.closed) {
      try {
        killProcessTree(job.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
      try {
        job.proc.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      pendingExits.push(job.exitedPromise);
    }
  }
  for (const waiters of wakeWaiters.values()) {
    for (const w of waiters) {
      if (w.timer !== undefined) clearTimeout(w.timer);
      w.resolve(null);
    }
  }
  managedJobs.clear();
  managedJobIdByPid.clear();
  wakeQueues.clear();
  wakeWaiters.clear();
  wakeListeners.clear();
  if (pendingExits.length > 0) {
    await Promise.race([Promise.allSettled(pendingExits), sleep(2000)]);
  }
}

/**
 * D-3: a pid is addressable only through a capture row owned by the CALLING
 * session. Without this, an arbitrary host pid could be killed (or probed)
 * behind one shell.exec approval, and a foreign session's command line leaked.
 */
function ownedCapture(
  pid: number,
  ctx: ToolContext,
): { row: ReturnType<typeof backgroundCapture> } | { error: string } {
  const row = backgroundCapture(pid);
  if (row === undefined) {
    return { error: `pid ${pid} is not an auto-backgrounded job of this session` };
  }
  if (row.sessionId !== ctx.sessionId) {
    return { error: `pid ${pid} belongs to another session` };
  }
  return { row };
}

function ownedManagedJob(
  jobIdOrPid: { jobId?: string; pid?: number },
  ctx: ToolContext,
): { job: ManagedBgJob } | { error: string } | undefined {
  let job: ManagedBgJob | undefined;
  if (jobIdOrPid.jobId !== undefined) {
    job = managedJobs.get(jobIdOrPid.jobId);
    if (job === undefined) {
      return { error: `job ${jobIdOrPid.jobId} is not a background job of this session` };
    }
  } else if (jobIdOrPid.pid !== undefined) {
    const mappedId = managedJobIdByPid.get(jobIdOrPid.pid);
    if (mappedId !== undefined) {
      job = managedJobs.get(mappedId);
    }
  }
  if (job === undefined) return undefined;
  if (job.sessionId !== ctx.sessionId) {
    return { error: `job ${job.jobId} belongs to another session` };
  }
  return { job };
}

function resolvePid(args: Record<string, unknown>): number | undefined {
  const raw = args.pid;
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) return raw;
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) return Number(raw.trim());
  return undefined;
}

function resolveJobId(args: Record<string, unknown>): string | undefined {
  const raw = args.job_id ?? args.jobId;
  if (typeof raw === "string" && raw.trim() !== "") return raw.trim();
  return undefined;
}

async function startManagedJob(
  command: string,
  cwdArg: string | undefined,
  wakeOn: ShellBgWakeOn | undefined,
  ctx: ToolContext,
): Promise<ToolResult> {
  const cwd = cwdArg ? resolvePath(ctx.cwd, cwdArg) : ctx.cwd;
  const action: GuardAction = { kind: "shell.exec", target: `shell_bg: start ${command}` };
  const decision = await ctx.guard(action);
  if (decision.decision === "deny") {
    return fail(`denied by policy${decision.reason ? `: ${decision.reason}` : ""}`);
  }
  if (decision.decision === "ask") {
    const approved = await ctx.approve(
      { title: "Start background shell", detail: command, kind: "shell.exec" },
      action,
    );
    if (!approved) return fail("declined by user");
  }

  const argv = resolveShellArgv(command);
  if (process.platform === "win32" && argv[1] === "-lc") {
    argv[1] = "-c";
  }
  const { proc: ownedProc } = await getExecutionCapability().spawnOwned(argv, {
    stateDir: kernelStateDir(ctx.workspace),
    label: "shell_bg",
    cwd,
    env: applyNonInteractiveEnv(scrubEnv()),
    stdio: { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    detached: process.platform !== "win32",
    longLived: true,
    sandboxWrap: ctx.permissionMode === "full-auto" ? "required" : "auto",
    sandboxMode: ctx.sandboxMode ?? "workspace-write",
    kernel: ctx.kernel,
  });
  const proc = ownedProc as ReturnType<typeof Bun.spawn>;

  const jobId = `bg-${++nextJobSeq}-${proc.pid}`;
  const compiledPatterns = (wakeOn?.match ?? []).map(compilePattern);
  const everyNMatches = wakeOn?.everyNMatches ?? 1;
  const useEveryNTrigger = wakeOn?.everyNMatches !== undefined && wakeOn.everyNMatches > 1;

  let resolveExited!: () => void;
  const exitedPromise = new Promise<void>((resolve) => {
    resolveExited = resolve;
  });

  const job: ManagedBgJob = {
    jobId,
    pid: proc.pid,
    sessionId: ctx.sessionId,
    command,
    cwd,
    startedAtMs: Date.now(),
    wakeOn,
    compiledPatterns,
    everyNMatches,
    useEveryNTrigger,
    proc,
    exitedPromise,
    buffer: "",
    stdoutState: { pending: "", pendingMatched: false },
    stderrState: { pending: "", pendingMatched: false },
    matchCount: 0,
    exitCode: undefined,
    signalCode: undefined,
    closed: false,
    stopped: false,
    exitEventEmitted: false,
  };

  managedJobs.set(jobId, job);
  managedJobIdByPid.set(proc.pid, jobId);

  if (wakeOn?.silenceMs && wakeOn.silenceMs > 0) {
    armJobSilenceTimer(job);
  }

  const stdoutDone = pumpStream(proc.stdout, job, job.stdoutState);
  const stderrDone = pumpStream(proc.stderr, job, job.stderrState);

  void proc.exited.then(async (code) => {
    // Clear silence timer immediately upon process exit so it can never fire post-exit.
    clearJobSilenceTimer(job);
    await Promise.allSettled([stdoutDone, stderrDone]);
    clearJobSilenceTimer(job);
    job.closed = true;
    job.exitCode = typeof code === "number" ? code : null;
    job.signalCode = proc.signalCode !== null && proc.signalCode !== undefined ? String(proc.signalCode) : null;
    if (job.wakeOn?.exit === true && !job.exitEventEmitted) {
      job.exitEventEmitted = true;
      emitWakeEvent(job.jobId, {
        jobId: job.jobId,
        trigger: "exit",
        timestampMs: Date.now(),
        exitCode: job.exitCode,
      });
    }
    resolveExited();
  });

  const lines = [
    `Started background job ${jobId} (pid ${proc.pid})`,
    `job_id=${jobId}`,
    `pid=${proc.pid}`,
    `session=${ctx.sessionId}`,
    `command=${command}`,
    `cwd=${cwd}`,
  ];
  if (wakeOn !== undefined) {
    lines.push(`wake_on=${JSON.stringify(wakeOn)}`);
  }
  return { ok: true, output: lines.join("\n") };
}

function pollManagedJob(job: ManagedBgJob): ToolResult {
  const running = !job.closed && job.exitCode === undefined && pidAlive(job.pid);
  const state = running ? "running" : "exited";
  const exit =
    job.exitCode !== undefined && job.exitCode !== null
      ? `exit_code=${job.exitCode}`
      : job.signalCode
        ? `signal=${job.signalCode}`
        : "exit_code=unknown";
  const elapsed = Math.max(0, Math.round((Date.now() - job.startedAtMs) / 1000));
  const pendingEvents = wakeQueues.get(job.jobId)?.length ?? 0;
  return {
    ok: true,
    output: [
      `job ${job.jobId} (pid ${job.pid}): ${state} (${exit})`,
      `session=${job.sessionId}`,
      `elapsed=${elapsed}s`,
      `command=${job.command}`,
      `cwd=${job.cwd}`,
      `pending_wake_events=${pendingEvents}`,
    ].join("\n"),
  };
}

function outputManagedJob(job: ManagedBgJob, lines: number): ToolResult {
  const n = Math.min(Math.max(1, Math.floor(lines)), 500);
  const text = job.buffer;
  let tail = "(no captured output)";
  if (text !== "") {
    const split = text.split(/\r?\n/);
    while (split.length > 0 && split[split.length - 1] === "") split.pop();
    tail = split.slice(-n).join("\n");
  }
  const header = `job ${job.jobId} (pid ${job.pid}, ${job.command})\n---\n`;
  return { ok: true, output: truncate(header + tail, MAX_OUTPUT) };
}

async function killManagedJob(job: ManagedBgJob, ctx: ToolContext): Promise<ToolResult> {
  const action: GuardAction = {
    kind: "shell.exec",
    target: `shell_bg: kill background job ${job.jobId} (pid ${job.pid})`,
  };
  const decision = await ctx.guard(action);
  if (decision.decision === "deny") {
    return fail(`denied by policy${decision.reason ? `: ${decision.reason}` : ""}`);
  }
  if (decision.decision === "ask") {
    const approved = await ctx.approve(
      { title: "Kill background shell", detail: `${job.jobId} (pid ${job.pid})`, kind: "shell.exec" },
      action,
    );
    if (!approved) return fail("declined by user");
  }

  job.stopped = true;
  clearJobSilenceTimer(job);

  if (!job.closed) {
    if (process.platform === "win32") {
      // On Windows, killing only the parent shell orphans grandchildren; terminate the whole tree first.
      killProcessTree(job.pid, "SIGKILL");
      try {
        job.proc.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      await Promise.race([job.exitedPromise, sleep(KILL_GRACE_MS)]);
    } else {
      killProcessTree(job.pid, "SIGTERM");
      try {
        job.proc.kill("SIGTERM");
      } catch {
        /* ignore */
      }
      await Promise.race([job.exitedPromise, sleep(KILL_GRACE_MS)]);
      if (!job.closed && pidAlive(job.pid)) {
        killProcessTree(job.pid, "SIGKILL");
        try {
          job.proc.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        await Promise.race([job.exitedPromise, sleep(250)]);
      }
    }
  }

  clearJobSilenceTimer(job);
  const alive = !job.closed && pidAlive(job.pid);
  const exitHint =
    job.exitCode !== undefined && job.exitCode !== null
      ? `exit ${job.exitCode}`
      : job.signalCode
        ? `signal ${job.signalCode}`
        : alive
          ? "still running"
          : "exited";
  return {
    ok: !alive,
    output: `Sent SIGTERM/SIGKILL to background job ${job.jobId} (pid ${job.pid}, ${exitHint})`,
    ...(alive ? { error: "process still alive" } : {}),
  };
}

async function killBackground(pid: number, ctx: ToolContext): Promise<ToolResult> {
  // Ownership first: never prompt, never signal, for a pid this session does not own.
  const owned = ownedCapture(pid, ctx);
  if ("error" in owned) return fail(owned.error);
  const action: GuardAction = { kind: "shell.exec", target: `shell_bg: kill background pid ${pid}` };
  const decision = await ctx.guard(action);
  if (decision.decision === "deny") {
    return fail(`denied by policy${decision.reason ? `: ${decision.reason}` : ""}`);
  }
  if (decision.decision === "ask") {
    const approved = await ctx.approve({ title: "Kill background shell", detail: `pid ${pid}`, kind: "shell.exec" }, action);
    if (!approved) return fail("declined by user");
  }
  const row = owned.row;
  const signal = (sig: NodeJS.Signals): void => {
    killProcessTree(pid, sig);
  };
  signal("SIGTERM");
  await sleep(KILL_GRACE_MS);
  if (pidAlive(pid)) {
    signal("SIGKILL");
    await sleep(100);
  }
  const alive = pidAlive(pid);
  const cap = row ?? backgroundCapture(pid);
  const exitHint =
    cap?.exitCode !== undefined && cap.exitCode !== null
      ? `exit ${cap.exitCode}`
      : cap?.signalCode
        ? `signal ${cap.signalCode}`
        : alive
          ? "still running"
          : "exited";
  return {
    ok: !alive,
    output: `Sent SIGTERM/SIGKILL to background pid ${pid} (${exitHint})`,
    ...(alive ? { error: "process still alive" } : {}),
  };
}

function pollJob(pid: number, ctx: ToolContext): ToolResult {
  const owned = ownedCapture(pid, ctx);
  if ("error" in owned) return fail(owned.error);
  const row = owned.row;
  const running = row.exitCode === undefined ? pidAlive(pid) : false;
  const state = running ? "running" : "exited";
  const exit =
    row.exitCode !== undefined && row.exitCode !== null
      ? `exit_code=${row.exitCode}`
      : row.signalCode
        ? `signal=${row.signalCode}`
        : running
          ? "exit_code=unknown"
          : "exit_code=unknown";
  const elapsed = Math.max(0, Math.round((Date.now() - row.startedAtMs) / 1000));
  return {
    ok: true,
    output: [
      `pid ${pid}: ${state} (${exit})`,
      `session=${row.sessionId}`,
      `elapsed=${elapsed}s`,
      `command=${row.command}`,
      `cwd=${row.cwd}`,
      row.logPath ? `log=${row.logPath}` : "",
    ]
      .filter((l) => l !== "")
      .join("\n"),
  };
}

function outputJob(pid: number, lines: number, ctx: ToolContext): ToolResult {
  const owned = ownedCapture(pid, ctx);
  if ("error" in owned) return fail(owned.error);
  const row = owned.row;
  const tail = tailBackgroundOutput(pid, lines);
  const header = row ? `pid ${pid} (${row.command})\n---\n` : `pid ${pid}\n---\n`;
  return { ok: true, output: truncate(header + tail, MAX_OUTPUT) };
}

function listJobs(sessionId: string): ToolResult {
  const rows = backgroundCapturesForSession(sessionId);
  const managed = [...managedJobs.values()].filter((j) => j.sessionId === sessionId);
  if (rows.length === 0 && managed.length === 0) {
    // D-3: never enumerate another session's jobs (command lines are its data).
    return { ok: true, output: "No auto-backgrounded shell jobs in this session." };
  }
  const lines: string[] = [];
  for (const j of managed) {
    const live = !j.closed && j.exitCode === undefined && pidAlive(j.pid);
    lines.push(`- job ${j.jobId} (pid ${j.pid}) ${live ? "running" : "exited"} — ${j.command}`);
  }
  for (const r of rows) {
    const live = r.exitCode === undefined && pidAlive(r.pid);
    lines.push(`- pid ${r.pid} ${live ? "running" : "exited"} — ${r.command}`);
  }
  return { ok: true, output: lines.join("\n") };
}

export const shellBgTool: Tool = {
  name: "shell_bg",
  description:
    "Start, poll, wait on declarative wake_on triggers, read output from, or kill background shell commands. " +
    "Use start with optional wake_on (exit, match, silenceMs, everyNMatches), poll for running/exited status, " +
    "output for the latest captured lines, wait/events for wake events, kill/stop to terminate, or list for session jobs.",
  parameters: {
    type: "object",
    properties: {
      op: {
        type: "string",
        enum: ["start", "poll", "output", "kill", "stop", "list", "wait", "events"],
        description:
          "Operation: start a background command, poll status, tail output, wait for or drain wake events, kill/stop the process, or list known jobs.",
      },
      command: {
        type: "string",
        description: "Shell command to run in the background (required for op=start).",
      },
      cwd: {
        type: "string",
        description: "Working directory for op=start (defaults to tool context cwd).",
      },
      job_id: {
        type: "string",
        description: "Background job id returned by op=start (alternative to pid).",
      },
      pid: {
        type: "number",
        description: "Process id from the shell auto-background notice or op=start (required except for list/start).",
      },
      lines: {
        type: "number",
        description: `Lines of output to return for op=output (default ${DEFAULT_TAIL_LINES}, max 500).`,
      },
      timeout_ms: {
        type: "number",
        description: "Maximum milliseconds to wait for a wake event when op=wait.",
      },
      wake_on: {
        type: "object",
        description: "Optional declarative wake triggers for op=start.",
        properties: {
          exit: {
            type: "boolean",
            description: "Fire a wake event when the background process exits.",
          },
          match: {
            type: "array",
            items: { type: "string" },
            description: "Regex patterns (with literal fallback if invalid regex) matched against stdout/stderr lines/chunks.",
          },
          silenceMs: {
            type: "number",
            description: "Fire a wake event once output has been silent for at least silenceMs milliseconds.",
          },
          everyNMatches: {
            type: "number",
            description: "Fire every Nth match of `match` (defaults to 1 when `match` is set and omitted).",
          },
        },
      },
    },
    required: ["op"],
  },

  concurrencyClass: "exclusive",

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    try {
      const op = typeof args.op === "string" ? args.op.trim() : "";
      if (op === "list") return listJobs(ctx.sessionId);

      if (op === "start") {
        const command = typeof args.command === "string" ? args.command.trim() : "";
        if (command === "") return fail("command is required for op=start");
        const cwd = typeof args.cwd === "string" && args.cwd.trim() !== "" ? args.cwd.trim() : undefined;
        const parsedWake = parseWakeOn(args.wake_on ?? args.wakeOn);
        if ("error" in parsedWake) return fail(parsedWake.error);
        return await startManagedJob(command, cwd, parsedWake.value, ctx);
      }

      const jobId = resolveJobId(args);
      const pid = resolvePid(args);

      if (jobId === undefined && pid === undefined) return fail("pid is required");

      const managed = ownedManagedJob({ jobId, pid }, ctx);
      if (managed !== undefined) {
        if ("error" in managed) return fail(managed.error);
        const { job } = managed;
        if (op === "poll") return pollManagedJob(job);
        if (op === "output") {
          const lines =
            typeof args.lines === "number" && Number.isFinite(args.lines)
              ? Math.min(500, Math.max(1, Math.floor(args.lines)))
              : DEFAULT_TAIL_LINES;
          return outputManagedJob(job, lines);
        }
        if (op === "kill" || op === "stop") return await killManagedJob(job, ctx);
        if (op === "events") {
          const events = drainWakeEvents(job.jobId);
          return { ok: true, output: JSON.stringify(events) };
        }
        if (op === "wait") {
          const rawTimeout = args.timeout_ms ?? args.timeoutMs;
          const timeoutMs =
            typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout >= 0
              ? rawTimeout
              : undefined;
          const ev = await waitForJobWake(job.jobId, timeoutMs);
          return {
            ok: true,
            output: ev ? JSON.stringify(ev) : `No wake event received for ${job.jobId} within timeout`,
          };
        }
        return fail(`unknown op: ${op || "(missing)"}`);
      }

      if (pid === undefined) return fail("pid is required");
      if (op === "poll") return pollJob(pid, ctx);
      if (op === "output") {
        const lines =
          typeof args.lines === "number" && Number.isFinite(args.lines)
            ? Math.min(500, Math.max(1, Math.floor(args.lines)))
            : DEFAULT_TAIL_LINES;
        return outputJob(pid, lines, ctx);
      }
      if (op === "kill" || op === "stop") return await killBackground(pid, ctx);
      if (op === "events" || op === "wait") {
        return fail(`job_id is required for op=${op}`);
      }
      return fail(`unknown op: ${op || "(missing)"}`);
    } catch (e) {
      tunnelPermissionError(e);
      return fail(msg(e));
    }
  },
};
