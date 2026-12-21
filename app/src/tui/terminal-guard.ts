/**
 * terminal-guard.ts — Idempotent raw-mode & alternate-screen crash recovery guard.
 *
 * Ensures that if an unexpected synchronous or uncaught exception occurs while
 * any TUI screen or modal picker holds raw mode or the alternate screen buffer,
 * the terminal is restored before the process terminates.
 */

export function registerTerminalRestore(restore: () => void): () => void {
  let active = true;
  const runOnce = (): void => {
    if (!active) return;
    active = false;
    try {
      restore();
    } catch {
      /* best-effort terminal restoration */
    }
  };
  const onExit = (): void => {
    runOnce();
  };
  const onUncaughtException = (err: Error): void => {
    process.removeListener("uncaughtException", onUncaughtException);
    runOnce();
    if (process.listenerCount("uncaughtException") === 0) {
      throw err;
    }
  };
  process.on("exit", onExit);
  process.on("uncaughtException", onUncaughtException);
  return (): void => {
    active = false;
    process.removeListener("exit", onExit);
    process.removeListener("uncaughtException", onUncaughtException);
  };
}
