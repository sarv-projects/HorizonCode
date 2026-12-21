/**
 * session-run-coordinator.ts — per-session serialized execution coordinator
 * with the "doorbell" (`pendingWake`) pattern (per HorizonCode `session/run-coordinator.ts`).
 *
 * Zero runtime deps. Serializes active execution per session key while allowing
 * distinct sessions to run concurrently. A `wake(key)` arriving during an active
 * drain rings the doorbell so the loop drains again before transitioning to idle,
 * eliminating the race between a drain's final eligibility check and idle teardown.
 */

import {
  DURABLE_MAX_RESUME_ATTEMPTS,
  ExecutionClaimStore,
  defaultIsPidAlive,
  type AcquireClaimOptions,
  type ExecutionClaimRow,
  type ExecutionClaimState,
  type ExecutionClaimStoreOptions,
  type OrphanSweepEntry,
  type OrphanSweepResult,
  type PidAliveCheck,
} from "./resume-attempts";

export {
  DURABLE_MAX_RESUME_ATTEMPTS,
  ExecutionClaimStore,
  defaultIsPidAlive,
  type AcquireClaimOptions,
  type ExecutionClaimRow,
  type ExecutionClaimState,
  type ExecutionClaimStoreOptions,
  type OrphanSweepEntry,
  type OrphanSweepResult,
  type PidAliveCheck,
};

/** Synthetic continuation prompt injected after a server/daemon restart (OpenCode SessionRestart). */
export const CONTINUE_AFTER_SERVER_RESTART =
  "The server restarted while you were working. Continue from where you left off without repeating completed work.";

/** Terminal message emitted when durable resume attempts exceed the crash-loop budget. */
export const RESUME_EXHAUSTED_MESSAGE =
  "Execution was interrupted repeatedly and will not be resumed automatically.";

export type WakeScope = "turn" | "steer" | "background";

export interface RunCoordinatorOptions<Key, Reason = string> {
  /** Called once per drain pass; receives the active AbortSignal for interruption. */
  drain: (key: Key, ctx: { force: boolean; scope: WakeScope; continued: boolean; signal: AbortSignal }) => Promise<void>;
  /** Optional hook called once when a session transitions from idle to busy. */
  started?: (key: Key) => Promise<void> | void;
  /** Optional hook called on every exit (success, error, or interrupt) before waiters resolve. */
  settled?: (key: Key, outcome: { ok: boolean; error?: unknown; reason?: Reason }) => Promise<void> | void;
  /** Optional durable SQLite claim store for write-ahead acquire/release/fail bracketing. */
  claimStore?: ExecutionClaimStore;
  /** Optional parent session resolver when `claimStore` is attached. */
  parentSessionId?: (key: Key) => string | null | undefined;
  /** Optional owner PID override for `claimStore` (defaults to `process.pid`). */
  ownerPid?: number;
  /**
   * When returning true for an interruption reason (e.g. graceful daemon restart),
   * the durable claim in `claimStore` is intentionally preserved rather than
   * released so the next boot's orphan sweeper resumes the interrupted turn.
   */
  preserveClaimOnInterrupt?: (reason: Reason | undefined) => boolean;
}

export interface SessionRunCoordinator<Key, Reason = string> {
  /** Keys currently owned by an active execution (including settlement window). */
  active(): ReadonlySet<Key>;
  /** Keys actively draining and not stopping. */
  draining(): ReadonlySet<Key>;
  /** True when `key` currently has an active execution. */
  isActive(key: Key): boolean;
  /** Start an execution if idle, or join the active execution and resolve when it settles. */
  run(key: Key, opts?: { continued?: boolean; scope?: WakeScope }): Promise<void>;
  /** Ring the doorbell: idle key starts draining; active key drains again before going idle. */
  wake(key: Key, scope?: WakeScope): void;
  /** Stop the active execution and clear its doorbell. Returns true if an active run was interrupted. */
  interrupt(key: Key, reason?: Reason): boolean;
  /** Interruption reason for an active stopping key, if any. */
  interruption(key: Key): Reason | undefined;
  /** Resolves once `key` is idle. Returns immediately if already idle; never starts work. */
  awaitIdle(key: Key): Promise<void>;
  /**
   * Gracefully stops all active executions while preserving their durable
   * `claimStore` entries so the next boot resumes them automatically.
   * Returns the number of active sessions interrupted.
   */
  shutdown(reason?: Reason): Promise<number>;
}

interface ExecutionState<Reason> {
  readonly controller: AbortController;
  readonly done: Promise<void>;
  readonly resolveDone: () => void;
  readonly rejectDone: (err: unknown) => void;
  scope: WakeScope;
  pendingWake?: WakeScope;
  stopping: boolean;
  settling: boolean;
  preserveClaim: boolean;
  interruptionReason?: Reason;
}

function mergeScope(a: WakeScope | undefined, b: WakeScope): WakeScope {
  if (a === "steer" || b === "steer") return "steer";
  if (a === "turn" || b === "turn") return "turn";
  return "background";
}

export function createSessionRunCoordinator<Key, Reason = string>(
  options: RunCoordinatorOptions<Key, Reason>,
): SessionRunCoordinator<Key, Reason> {
  const executions = new Map<Key, ExecutionState<Reason>>();

  const start = (key: Key, force: boolean, scope: WakeScope, continued: boolean): ExecutionState<Reason> => {
    let resolveDone!: () => void;
    let rejectDone!: (err: unknown) => void;
    const done = new Promise<void>((res, rej) => {
      resolveDone = res;
      rejectDone = rej;
    });
    // Prevent unhandled rejection when wake() starts a fire-and-forget execution that later fails.
    done.catch(() => undefined);

    const exec: ExecutionState<Reason> = {
      controller: new AbortController(),
      done,
      resolveDone,
      rejectDone,
      scope,
      stopping: false,
      settling: false,
      preserveClaim: false,
    };
    executions.set(key, exec);

    void (async () => {
      let ok = true;
      let caught: unknown;
      let claimAcquired = false;
      try {
        await Promise.resolve(); // yield one microtask so map state is observable before drain
        if (exec.stopping) {
          // Interrupted before the first microtask could start execution; skip claim/started/drain.
        } else {
          if (options.claimStore) {
            options.claimStore.acquireClaim(String(key), {
              parentSessionId: options.parentSessionId ? options.parentSessionId(key) : undefined,
              ownerPid: options.ownerPid,
            });
            claimAcquired = true;
          }
          if (options.started) await options.started(key);
          let first = true;
          for (;;) {
            if (exec.stopping) break;
            const currentScope = exec.scope;
            await options.drain(key, {
              force: first ? force : false,
              scope: currentScope,
              continued: first ? continued : false,
              signal: exec.controller.signal,
            });
            first = false;
            if (exec.stopping || exec.pendingWake === undefined) break;
            exec.scope = exec.pendingWake;
            exec.pendingWake = undefined;
            await Promise.resolve(); // trampoline
          }
        }
      } catch (err) {
        ok = false;
        caught = err;
      }

      exec.settling = true;
      const keepClaim =
        exec.preserveClaim ||
        (exec.stopping && options.preserveClaimOnInterrupt?.(exec.interruptionReason) === true);
      if (options.claimStore && claimAcquired && !keepClaim) {
        try {
          if (ok) options.claimStore.releaseClaim(String(key));
          else options.claimStore.markFailed(String(key));
        } catch {
          /* durable claim settlement errors must not leak orphaned map entries */
        }
      }
      try {
        if (options.settled) {
          await options.settled(key, {
            ok,
            ...(ok ? {} : { error: caught }),
            ...(exec.interruptionReason !== undefined ? { reason: exec.interruptionReason } : {}),
          });
        }
      } catch {
        /* settled hook errors must not leak orphaned map entries */
      }

      if (!exec.stopping && exec.pendingWake !== undefined) {
        const nextScope = exec.pendingWake;
        exec.pendingWake = undefined;
        start(key, false, nextScope, false);
      } else {
        executions.delete(key);
      }

      if (ok) exec.resolveDone();
      else exec.rejectDone(caught);
    })();

    return exec;
  };

  const run = async (key: Key, opts?: { continued?: boolean; scope?: WakeScope }): Promise<void> => {
    const existing = executions.get(key);
    if (existing !== undefined) {
      if (existing.stopping || existing.settling) {
        await existing.done.catch(() => undefined);
        return run(key, opts);
      }
      return existing.done;
    }
    const exec = start(key, true, opts?.scope ?? "turn", opts?.continued ?? false);
    return exec.done;
  };

  const wake = (key: Key, scope: WakeScope = "turn"): void => {
    const existing = executions.get(key);
    if (existing === undefined) {
      start(key, false, scope, false);
      return;
    }
    if (existing.stopping) return;
    existing.pendingWake = mergeScope(existing.pendingWake, scope);
  };

  const interrupt = (key: Key, reason?: Reason): boolean => {
    const existing = executions.get(key);
    if (existing === undefined || existing.stopping) return false;
    existing.stopping = true;
    existing.pendingWake = undefined;
    existing.interruptionReason = reason;
    existing.controller.abort(reason);
    return true;
  };

  const awaitIdle = async (key: Key): Promise<void> => {
    for (;;) {
      const existing = executions.get(key);
      if (existing === undefined) return;
      await existing.done.catch(() => undefined);
    }
  };

  const shutdown = async (reason?: Reason): Promise<number> => {
    const keys = [...executions.keys()];
    let count = 0;
    for (const key of keys) {
      const existing = executions.get(key);
      if (!existing) continue;
      existing.preserveClaim = true;
      if (interrupt(key, reason)) count += 1;
    }
    await Promise.all(keys.map((key) => awaitIdle(key)));
    return count;
  };

  return {
    active: () => new Set(executions.keys()),
    draining: () => {
      const out = new Set<Key>();
      for (const [k, v] of executions) {
        if (!v.stopping && !v.settling) out.add(k);
      }
      return out;
    },
    isActive: (key) => executions.has(key),
    run,
    wake,
    interrupt,
    interruption: (key) => executions.get(key)?.interruptionReason,
    awaitIdle,
    shutdown,
  };
}
