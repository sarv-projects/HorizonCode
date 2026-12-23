/**
 * streaming-tool-executor.ts — Streaming tool executor with shared/exclusive
 * scheduling barriers and asymmetric shell-only sibling cancellation.
 *
 * Key properties:
 *  - Accepts tool calls incrementally via `enqueue(call)` while LLM streaming
 *    is still in progress.
 *  - Runs `concurrencyClass === "shared"` calls concurrently up to
 *    `maxConcurrency` (default 10).
 *  - Holds `concurrencyClass === "exclusive"` calls behind a strict serial
 *    barrier (`inFlight === 0`) and blocks subsequent calls until finished.
 *  - Asymmetric sibling abort: when a shell tool (`shell`, `shell_bg`,
 *    `interactive_exec`, or `isShellTool: true`) errors or throws, aborts
 *    `siblingAbortController` to cancel sibling shell calls; non-shell errors
 *    never abort siblings.
 *  - `discard()` cancels all queued and in-flight tools cleanly on stream
 *    fallback; `drainResults()` resolves in original submission order.
 */

import type { ToolResult } from "../contracts";

export const DEFAULT_MAX_TOOL_CONCURRENCY = 10;

export const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set([
  "shell",
  "shell_bg",
  "interactive_exec",
]);

export type ToolConcurrencyClass = "shared" | "exclusive";

export interface StreamingToolCall {
  id: string;
  name: string;
  concurrencyClass?: ToolConcurrencyClass;
  isShellTool?: boolean;
  execute(signal: AbortSignal): Promise<ToolResult>;
}

export interface StreamingToolExecutionResult {
  id: string;
  name: string;
  index: number;
  result: ToolResult;
  aborted: boolean;
  discarded: boolean;
  durationMs: number;
}

export interface StreamingToolExecutorOptions {
  /** Maximum concurrent `shared` tool executions. Default: 10. */
  maxConcurrency?: number;
  /** Optional parent AbortSignal that cancels all tools on abort. */
  signal?: AbortSignal;
}

interface QueuedEntry {
  index: number;
  call: StreamingToolCall;
  concurrencyClass: ToolConcurrencyClass;
  isShell: boolean;
  resolve: (value: StreamingToolExecutionResult) => void;
}

export function isShellToolCall(call: Pick<StreamingToolCall, "name" | "isShellTool">): boolean {
  return call.isShellTool === true || SHELL_TOOL_NAMES.has(call.name);
}

function linkAbortSignals(signals: readonly (AbortSignal | undefined)[]): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const active = signals.filter((s): s is AbortSignal => s !== undefined);
  const controller = new AbortController();
  const listeners: Array<{ sig: AbortSignal; fn: () => void }> = [];

  for (const sig of active) {
    if (sig.aborted) {
      controller.abort(sig.reason);
      return { signal: controller.signal, cleanup: () => {} };
    }
  }

  for (const sig of active) {
    const fn = () => {
      if (!controller.signal.aborted) {
        controller.abort(sig.reason);
      }
    };
    sig.addEventListener("abort", fn, { once: true });
    listeners.push({ sig, fn });
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      for (const { sig, fn } of listeners) {
        sig.removeEventListener("abort", fn);
      }
    },
  };
}

export class StreamingToolExecutor {
  private readonly maxConcurrency: number;
  private readonly parentSignal?: AbortSignal;
  private readonly discardAbortController = new AbortController();
  /** Publicly inspectable sibling abort controller for shell-only sibling cancellation. */
  readonly siblingAbortController = new AbortController();

  private readonly pending: QueuedEntry[] = [];
  private readonly resultPromises: Array<Promise<StreamingToolExecutionResult>> = [];
  private readonly enqueuedById = new Map<string, Promise<StreamingToolExecutionResult>>();
  private inFlight = 0;
  private exclusiveInFlight = false;
  private discarded = false;
  private nextIndex = 0;

  constructor(opts: StreamingToolExecutorOptions = {}) {
    this.maxConcurrency = Math.max(
      1,
      Math.floor(
        typeof opts.maxConcurrency === "number" && Number.isFinite(opts.maxConcurrency)
          ? opts.maxConcurrency
          : DEFAULT_MAX_TOOL_CONCURRENCY,
      ),
    );
    this.parentSignal = opts.signal;
  }

  /** True when a tool call with `id` has already been enqueued (e.g. in-stream). */
  hasEnqueued(id: string): boolean {
    return this.enqueuedById.has(id);
  }

  /** Return the promise for an already-enqueued tool call `id`, if any. */
  resultFor(id: string): Promise<StreamingToolExecutionResult> | undefined {
    return this.enqueuedById.get(id);
  }

  /**
   * Enqueue a tool call as soon as it arrives from the model stream.
   * Starts executing immediately if concurrency & barrier rules allow.
   */
  enqueue(call: StreamingToolCall): Promise<StreamingToolExecutionResult> {
    const existing = this.enqueuedById.get(call.id);
    if (existing !== undefined) return existing;
    const index = this.nextIndex++;
    const concurrencyClass: ToolConcurrencyClass = call.concurrencyClass ?? "shared";
    const isShell = isShellToolCall(call);

    const promise = new Promise<StreamingToolExecutionResult>((resolve) => {
      if (this.discarded || this.discardAbortController.signal.aborted || this.parentSignal?.aborted) {
        resolve({
          id: call.id,
          name: call.name,
          index,
          result: {
            ok: false,
            output: "",
            error: "tool execution discarded",
          },
          aborted: true,
          discarded: true,
          durationMs: 0,
        });
        return;
      }

      this.pending.push({
        index,
        call,
        concurrencyClass,
        isShell,
        resolve,
      });
    });

    this.enqueuedById.set(call.id, promise);
    this.resultPromises.push(promise);
    this.pump();
    return promise;
  }

  /**
   * Cancel all queued and in-flight tools (e.g. on stream fallback or user abort).
   */
  discard(reason: unknown = "stream discarded"): void {
    if (this.discarded) return;
    this.discarded = true;
    if (!this.discardAbortController.signal.aborted) {
      this.discardAbortController.abort(reason);
    }

    // Immediately settle all unstarted queued entries.
    while (this.pending.length > 0) {
      const entry = this.pending.shift()!;
      entry.resolve({
        id: entry.call.id,
        name: entry.call.name,
        index: entry.index,
        result: {
          ok: false,
          output: "",
          error: "tool execution discarded",
        },
        aborted: true,
        discarded: true,
        durationMs: 0,
      });
    }
  }

  /**
   * Wait for every enqueued tool call to settle and return results in original
   * submission order.
   */
  async drainResults(): Promise<StreamingToolExecutionResult[]> {
    const results = await Promise.all(this.resultPromises);
    return results.slice().sort((a, b) => a.index - b.index);
  }

  isDiscarded(): boolean {
    return this.discarded;
  }

  inFlightCount(): number {
    return this.inFlight;
  }

  queuedCount(): number {
    return this.pending.length;
  }

  private pump(): void {
    if (this.discarded) return;

    while (this.pending.length > 0) {
      if (this.exclusiveInFlight) return;

      const head = this.pending[0]!;
      if (head.concurrencyClass === "exclusive") {
        // Strict serial barrier: exclusive waits until all prior work completes.
        if (this.inFlight > 0) return;
        this.pending.shift();
        this.startEntry(head);
        return;
      }

      // Shared call: start up to `maxConcurrency`.
      if (this.inFlight >= this.maxConcurrency) return;
      this.pending.shift();
      this.startEntry(head);
    }
  }

  private startEntry(entry: QueuedEntry): void {
    // If a sibling shell tool already aborted, short-circuit queued shell tools.
    if (entry.isShell && this.siblingAbortController.signal.aborted) {
      entry.resolve({
        id: entry.call.id,
        name: entry.call.name,
        index: entry.index,
        result: {
          ok: false,
          output: "",
          error: "aborted due to sibling shell tool error",
        },
        aborted: true,
        discarded: false,
        durationMs: 0,
      });
      return;
    }

    this.inFlight += 1;
    if (entry.concurrencyClass === "exclusive") {
      this.exclusiveInFlight = true;
    }

    const linked = linkAbortSignals(
      entry.isShell
        ? [this.parentSignal, this.discardAbortController.signal, this.siblingAbortController.signal]
        : [this.parentSignal, this.discardAbortController.signal],
    );

    const startedAt = Date.now();

    void (async () => {
      let result: ToolResult;
      try {
        result = await entry.call.execute(linked.signal);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        result = {
          ok: false,
          output: "",
          error: message,
        };
      } finally {
        linked.cleanup();
      }

      const durationMs = Math.max(0, Date.now() - startedAt);
      const wasDiscarded = this.discarded || this.discardAbortController.signal.aborted;
      const wasAborted = linked.signal.aborted;

      // Asymmetric sibling cancellation: ONLY shell tool errors abort sibling shell tools.
      if (entry.isShell && !result.ok && !wasDiscarded && !this.siblingAbortController.signal.aborted) {
        this.siblingAbortController.abort(
          new Error(`sibling shell tool "${entry.call.name}" (${entry.call.id}) failed: ${result.error ?? "error"}`),
        );
      }

      this.inFlight -= 1;
      if (entry.concurrencyClass === "exclusive") {
        this.exclusiveInFlight = false;
      }

      entry.resolve({
        id: entry.call.id,
        name: entry.call.name,
        index: entry.index,
        result,
        aborted: wasAborted,
        discarded: wasDiscarded,
        durationMs,
      });

      this.pump();
    })();
  }
}
