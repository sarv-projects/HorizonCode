/**
 * cli-hygiene.ts — Zero-dependency P1 CLI hygiene utilities.
 *
 * Covers five cross-platform CLI reliability invariants:
 *   1. Loopback NO_PROXY / no_proxy merging (Bun reads lowercase `no_proxy` alone).
 *   2. Windows port remapping out of Hyper-V / WinNAT / WSL excluded ranges (>= 0x8000 -> 0x7000 | (port & 0xfff)).
 *   3. Bounded stdout/stderr flush before `process.exit` so piped output is never truncated or hung.
 *   4. Signal & teardown deadline handling (SIGTERM -> 143, SIGINT -> 130, 10s unref'd deadline, 2nd-signal immediate exit 1).
 *   5. Stdin-close lease watcher for `--stdio` / headless sidecar modes to prevent orphaned daemons.
 */

export const LOOPBACK_NO_PROXY_ENTRIES = ["127.0.0.1", "localhost", "::1"] as const;
export const DEFAULT_FLUSH_TIMEOUT_MS = 1_500;
export const DEFAULT_SHUTDOWN_DEADLINE_MS = 10_000;

/**
 * Merges `127.0.0.1`, `localhost`, and `::1` into BOTH `env.NO_PROXY` and
 * `env.no_proxy`, preserving existing entries and deduplicating them.
 * Bun reads lowercase `no_proxy` alone whenever set, so both spellings receive
 * the identical merged list.
 */
export function applyLoopbackNoProxy(
  env: Record<string, string | undefined> = process.env,
): string {
  const merged = [
    ...new Set(
      [env.NO_PROXY, env.no_proxy, LOOPBACK_NO_PROXY_ENTRIES.join(",")].flatMap((value) =>
        (value ?? "").split(",").flatMap((entry) => {
          const trimmed = entry.trim();
          return trimmed.length > 0 ? [trimmed] : [];
        }),
      ),
    ),
  ].join(",");
  env.NO_PROXY = merged;
  env.no_proxy = merged;
  return merged;
}

/**
 * On Windows (`win32`), remaps default ports >= 0x8000 (32768) into
 * `0x7000 | (port & 0xfff)` to avoid Hyper-V, WinNAT, and WSL mirrored
 * networking excluded ephemeral port ranges.
 * Leaves `port === 0` (ephemeral), non-positive values, ports < 0x8000, and
 * non-Windows platforms unchanged.
 */
export function remapWindowsPort(
  port: number,
  platform: NodeJS.Platform | string = process.platform,
): number {
  if (!Number.isInteger(port) || port <= 0) return port;
  if (platform === "win32" && port >= 0x8000) {
    return 0x7000 | (port & 0xfff);
  }
  return port;
}

export interface FlushableStream {
  writableEnded?: boolean;
  destroyed?: boolean;
  end?: (cb?: () => void) => unknown;
  once?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
}

export interface FlushExitDeps {
  stdout?: FlushableStream;
  stderr?: FlushableStream;
  exit?: (code: number) => void;
}

function flushSingleStream(stream: FlushableStream | undefined): Promise<void> {
  if (!stream || stream.writableEnded || stream.destroyed || typeof stream.end !== "function") {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (typeof stream.off === "function") stream.off("error", finish);
      else if (typeof stream.removeListener === "function") stream.removeListener("error", finish);
      resolve();
    };
    if (typeof stream.once === "function") stream.once("error", finish);
    try {
      stream.end(finish);
    } catch {
      finish();
    }
  });
}

/**
 * Awaits `stdout` and `stderr` drain/end (bounded by `timeoutMs` so a blocked
 * pipe can never hang exit) before calling `process.exit(code)`.
 */
export async function flushStreamsAndExit(
  code: number,
  timeoutMs = DEFAULT_FLUSH_TIMEOUT_MS,
  deps?: FlushExitDeps,
): Promise<void> {
  const stdout = deps?.stdout ?? (process.stdout as unknown as FlushableStream);
  const stderr = deps?.stderr ?? (process.stderr as unknown as FlushableStream);
  const exit = deps?.exit ?? ((exitCode: number) => process.exit(exitCode));
  const boundedMs = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : DEFAULT_FLUSH_TIMEOUT_MS;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, boundedMs);
  });

  try {
    await Promise.race([
      Promise.all([flushSingleStream(stdout), flushSingleStream(stderr)]),
      timeoutPromise,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  exit(code);
}

export type TrackedSignal = "SIGTERM" | "SIGINT";

export interface SignalTarget {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface PendingTeardown {
  readonly label: string;
  readonly ms: number;
}

const activeTeardowns = new Map<symbol, { readonly label: string; readonly startedAt: number }>();

/**
 * Registers a named teardown step while it is running (ported from OpenCode's
 * `Teardown` tracker). Call the returned disposer in `finally` once done.
 */
export function trackTeardown(label: string): () => void {
  const token = Symbol(label);
  activeTeardowns.set(token, { label, startedAt: Date.now() });
  return () => {
    activeTeardowns.delete(token);
  };
}

/** Returns currently running teardown steps ordered longest-stuck first. */
export function pendingTeardowns(now = Date.now()): PendingTeardown[] {
  return [...activeTeardowns.values()]
    .map((entry) => ({ label: entry.label, ms: Math.max(0, now - entry.startedAt) }))
    .sort((a, b) => b.ms - a.ms);
}

/** Formats a diagnostic report naming any pending teardown tasks on forced exit. */
export function formatShutdownPendingReport(reason: string, pending: readonly PendingTeardown[]): string {
  if (pending.length === 0) return `hzcode: ${reason}; forcing exit\n`;
  const lines = pending.map((item) => `  ${(item.ms / 1000).toFixed(1)}s  ${item.label}`);
  return [`hzcode: ${reason}; forcing exit. Still pending:`, ...lines, ""].join("\n");
}

export interface SignalHandlerOptions {
  /** Async or sync teardown callback invoked on first signal. */
  onShutdown?: (signal: TrackedSignal) => void | Promise<void>;
  /** Max teardown window before forcing exit (default: 10_000ms). */
  deadlineMs?: number;
  /** Exit code for SIGTERM (default: 143). */
  sigtermExitCode?: number;
  /** Exit code for SIGINT (default: 130). */
  sigintExitCode?: number;
  /** Exit code on second signal or deadline expiry (default: 1). */
  forceExitCode?: number;
  /** Whether to listen to SIGINT in addition to SIGTERM (default: true). */
  handleSigint?: boolean;
  /**
   * Whether to listen to SIGTERM (default: true). Non-interactive surfaces
   * (`-p`, pipe) own SIGTERM/SIGINT/SIGHUP so they can abort, settle the
   * admission row, and report the signal instead of exiting mid-turn.
   */
  handleSigterm?: boolean;
  /**
   * Forward SIGHUP as SIGTERM when attached to a TTY (default: true when stdin
   * or stdout is a TTY; disabled under nohup/daemons without a TTY).
   */
  handleSighup?: boolean;
  /** Optional stderr writer for deadline / second-signal notices. */
  stderrWrite?: (chunk: string) => unknown;
  /** Normal exit handler called after teardown completes (default: flushStreamsAndExit). */
  exit?: (code: number) => void;
  /** Immediate exit handler for second signal or deadline expiry (default: process.exit). */
  forceExit?: (code: number) => void;
  /** Injectable process-like emitter for unit tests (default: process). */
  target?: SignalTarget;
}

export interface SignalHandlerController {
  /** True once SIGTERM has been received. */
  readonly terminated: boolean;
  /** True once SIGTERM or SIGINT has initiated shutdown. */
  readonly shuttingDown: boolean;
  /** First signal received, if any. */
  readonly signal: TrackedSignal | undefined;
  /** Maps exit code so SIGTERM -> 143 and SIGINT -> 130 when applicable. */
  resolveExitCode(code: number): number;
  /** Unregisters signal listeners and clears any pending deadline timer. */
  dispose(): void;
}

/**
 * Installs SIGTERM (and optionally SIGINT / TTY SIGHUP) handlers with:
 * - `terminated` tracking so SIGTERM exits with 143 (and SIGINT with 130),
 * - a second-signal immediate exit (code 1) during teardown with pending task report,
 * - an `unref()`'d 10s shutdown deadline so hung teardown never zombies the CLI.
 */
export function installSignalAndExitHandlers(
  opts: SignalHandlerOptions = {},
): SignalHandlerController {
  const deadlineMs = opts.deadlineMs ?? DEFAULT_SHUTDOWN_DEADLINE_MS;
  const sigtermExitCode = opts.sigtermExitCode ?? 143;
  const sigintExitCode = opts.sigintExitCode ?? 130;
  const forceExitCode = opts.forceExitCode ?? 1;
  const handleSigint = opts.handleSigint !== false;
  const handleSigterm = opts.handleSigterm !== false;
  const hasTty = Boolean(process.stdin?.isTTY || process.stdout?.isTTY);
  const handleSighup = opts.handleSighup ?? (opts.target === undefined && hasTty);
  const stderrWrite = opts.stderrWrite ?? ((chunk: string) => process.stderr.write(chunk));
  const forceExit = opts.forceExit ?? ((code: number) => process.exit(code));
  const exit = opts.exit ?? ((code: number) => {
    void flushStreamsAndExit(code);
  });
  const target: SignalTarget = opts.target ?? (process as unknown as SignalTarget);

  let terminated = false;
  let shuttingDown = false;
  let firstSignal: TrackedSignal | undefined;
  let disposed = false;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

  const clearDeadline = (): void => {
    if (deadlineTimer !== undefined) {
      clearTimeout(deadlineTimer);
      deadlineTimer = undefined;
    }
  };

  const handleSignal = (signal: TrackedSignal): void => {
    if (disposed) return;

    if (shuttingDown) {
      clearDeadline();
      try {
        const pending = pendingTeardowns();
        stderrWrite(
          pending.length > 0
            ? formatShutdownPendingReport(`received ${signal} again during shutdown`, pending)
            : `hzcode: received ${signal} again during shutdown; exiting immediately\n`,
        );
      } catch {
        /* best effort */
      }
      forceExit(forceExitCode);
      return;
    }

    shuttingDown = true;
    firstSignal = signal;
    if (signal === "SIGTERM") terminated = true;

    const exitCode = signal === "SIGTERM" ? sigtermExitCode : sigintExitCode;

    deadlineTimer = setTimeout(() => {
      deadlineTimer = undefined;
      try {
        stderrWrite(formatShutdownPendingReport(`shutdown did not finish within ${deadlineMs}ms`, pendingTeardowns()));
      } catch {
        /* best effort */
      }
      forceExit(forceExitCode);
    }, deadlineMs);
    if (typeof (deadlineTimer as { unref?: () => void }).unref === "function") {
      (deadlineTimer as { unref: () => void }).unref();
    }

    if (opts.onShutdown) {
      void Promise.resolve()
        .then(() => opts.onShutdown!(signal))
        .catch(() => undefined)
        .finally(() => {
          if (disposed) return;
          clearDeadline();
          exit(exitCode);
        });
    } else {
      clearDeadline();
      exit(exitCode);
    }
  };

  const onSigterm = (): void => handleSignal("SIGTERM");
  const onSigint = (): void => handleSignal("SIGINT");
  const onSighup = (): void => handleSignal("SIGTERM");

  if (handleSigterm) target.on("SIGTERM", onSigterm);
  if (handleSigint) target.on("SIGINT", onSigint);
  if (handleSighup) target.on("SIGHUP", onSighup);

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    clearDeadline();
    if (typeof target.off === "function") {
      if (handleSigterm) target.off("SIGTERM", onSigterm);
      if (handleSigint) target.off("SIGINT", onSigint);
      if (handleSighup) target.off("SIGHUP", onSighup);
    } else if (typeof target.removeListener === "function") {
      if (handleSigterm) target.removeListener("SIGTERM", onSigterm);
      if (handleSigint) target.removeListener("SIGINT", onSigint);
      if (handleSighup) target.removeListener("SIGHUP", onSighup);
    }
  };

  return {
    get terminated() {
      return terminated;
    },
    get shuttingDown() {
      return shuttingDown;
    },
    get signal() {
      return firstSignal;
    },
    resolveExitCode(code: number): number {
      if (terminated && (code === 0 || code === sigintExitCode)) return sigtermExitCode;
      if (firstSignal === "SIGINT" && code === 0) return sigintExitCode;
      return code;
    },
    dispose,
  };
}

export interface WatchableStdin {
  once(event: "end" | "close", listener: () => void): unknown;
  off?(event: "end" | "close", listener: () => void): unknown;
  removeListener?(event: "end" | "close", listener: () => void): unknown;
  resume?(): unknown;
  pause?(): unknown;
  readableEnded?: boolean;
  destroyed?: boolean;
}

export interface WatchStdinCloseOptions {
  /**
   * Call `stdin.resume()` so paused streams emit `"end"` (default: true).
   * Pass `false` when a separate worker/reader consumes fd 0 directly.
   */
  resume?: boolean;
}

/**
 * Watches `stdin` for `end` / `close` so parent death in `--stdio` / headless
 * sidecar modes triggers clean server shutdown with zero orphaned daemons.
 * Returns a dispose callback that removes listeners cleanly.
 */
export function watchStdinClose(
  onClose: () => void,
  stdin: WatchableStdin = process.stdin as unknown as WatchableStdin,
  opts?: WatchStdinCloseOptions,
): () => void {
  let closed = false;
  let disposed = false;
  const shouldResume = opts?.resume !== false;

  const removeListeners = (): void => {
    if (typeof stdin.off === "function") {
      stdin.off("end", handleClose);
      stdin.off("close", handleClose);
    } else if (typeof stdin.removeListener === "function") {
      stdin.removeListener("end", handleClose);
      stdin.removeListener("close", handleClose);
    }
    if (shouldResume && typeof stdin.pause === "function") {
      try {
        stdin.pause();
      } catch {
        /* ignore */
      }
    }
  };

  const handleClose = (): void => {
    if (closed || disposed) return;
    closed = true;
    removeListeners();
    onClose();
  };

  if (stdin.readableEnded || stdin.destroyed) {
    closed = true;
    onClose();
    return () => {
      disposed = true;
    };
  }

  stdin.once("end", handleClose);
  stdin.once("close", handleClose);
  if (shouldResume && typeof stdin.resume === "function") {
    try {
      stdin.resume();
    } catch {
      /* ignore */
    }
  }

  return () => {
    if (disposed) return;
    disposed = true;
    removeListeners();
  };
}
