/**
 * Shared exclusive-stdin guard for interactive TUI modals and pickers.
 *
 * Temporarily pauses an outer readline interface and detaches conflicting
 * `keypress` (and optional `data`) listeners while a modal owns `stdin`,
 * then removes any leaked modal listeners and cleanly restores the prior
 * listeners, raw-mode state, and outer readline interface in `finally`.
 */

export interface ExclusiveStdinStream {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?: (on: boolean) => void;
  resume?: () => unknown;
  rawListeners: (event: string) => Array<(...args: unknown[]) => void>;
  removeAllListeners: (event: string) => unknown;
  on: (event: string, listener: (...args: unknown[]) => void) => unknown;
}

export interface ExclusiveStdinReadline {
  pause: () => unknown;
  resume: () => unknown;
}

export interface ExclusiveStdinOptions {
  /** Stream to guard. Defaults to `process.stdin`. */
  stdin?: ExclusiveStdinStream;
  /** Optional outer readline interface to pause before and resume after. */
  readline?: ExclusiveStdinReadline;
  /** Optional hook executed before detaching listeners (e.g. `live?.erase()`). */
  before?: () => void;
  /** Return false to skip restoring raw mode / resuming streams (e.g. while exiting). */
  shouldRestore?: () => boolean;
  /** Events to detach and restore. Defaults to `["keypress"]`. */
  events?: readonly string[];
}

export async function withExclusiveStdin<T>(
  fn: () => Promise<T>,
  options: ExclusiveStdinOptions = {},
): Promise<T> {
  const stdin =
    options.stdin ??
    (process.stdin as unknown as ExclusiveStdinStream);
  const events = options.events ?? ["keypress"];
  const wasRaw = stdin.isRaw === true;

  options.before?.();

  const savedByEvent = new Map<string, Array<(...args: unknown[]) => void>>();
  for (const event of events) {
    savedByEvent.set(event, stdin.rawListeners(event).slice());
  }

  try {
    options.readline?.pause();
  } catch {
    /* already paused or closed */
  }

  for (const event of events) {
    stdin.removeAllListeners(event);
  }

  try {
    return await fn();
  } finally {
    // Strip any listeners leaked by a modal that exited abnormally before
    // restoring the outer TUI's original listeners in their exact order.
    for (const [event, saved] of savedByEvent) {
      stdin.removeAllListeners(event);
      for (const listener of saved) {
        stdin.on(event, listener);
      }
    }

    const restore = options.shouldRestore ? options.shouldRestore() : true;
    if (restore) {
      try {
        if (stdin.isTTY && typeof stdin.setRawMode === "function") {
          stdin.setRawMode(wasRaw);
        }
      } catch {
        /* terminal went away */
      }
      try {
        stdin.resume?.();
      } catch {
        /* ignore */
      }
      try {
        options.readline?.resume();
      } catch {
        /* already closed */
      }
    }
  }
}
