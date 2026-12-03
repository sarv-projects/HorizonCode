/**
 * dialog-stack.ts — Unified Composable TUI Dialog Stack (Wave 26)
 *
 * Adapted from OpenCode's `useDialog()` stack (`packages/tui/src/ui/dialog.tsx`
 * & `packages/tui/src/component/dialog-*.tsx`):
 *   - Unifies all modals (`model`, `connect`, `variant`, `sessions`, `palette`,
 *     `changes`, `config`, `mcp`, `skills`, `theme`, `usage`) behind one stack.
 *   - Supports `push()`, `replace()` (e.g. `model -> connect -> model`), `pop()`,
 *     and `clear()`, with centralized Escape / Ctrl+C cancellation routing.
 */

export type DialogKind =
  | "model"
  | "connect"
  | "variant"
  | "sessions"
  | "palette"
  | "changes"
  | "config"
  | "mcp"
  | "skills"
  | "theme"
  | "usage";

export interface DialogKeyInput {
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  sequence?: string;
}

export interface DialogEntry<TResult = unknown> {
  readonly id: string;
  readonly kind: DialogKind;
  readonly title: string;
  /** Optional modal-specific key handler; return true if consumed. */
  readonly onKey?: (key: DialogKeyInput) => boolean;
  /** Optional cleanup / cancel hook invoked when popped via Escape/Ctrl+C. */
  readonly onCancel?: () => void;
  /** Optional completion callback when the dialog submits a result. */
  readonly onResult?: (result: TResult) => void;
  /** Arbitrary view state owned by the dialog. */
  readonly meta?: Record<string, unknown>;
}

export interface DialogStack {
  push<T = unknown>(entry: DialogEntry<T>): void;
  replace<T = unknown>(entry: DialogEntry<T>): void;
  pop(): DialogEntry | undefined;
  submit<T = unknown>(result: T): DialogEntry | undefined;
  clear(): void;
  top(): DialogEntry | undefined;
  size(): number;
  isOpen(): boolean;
  kinds(): readonly DialogKind[];
  /** Dispatch a key to the active top dialog; Escape/Ctrl+C pops by default. */
  handleKey(key: DialogKeyInput): boolean;
  subscribe(listener: () => void): () => void;
}

export function createDialogStack(): DialogStack {
  const stack: DialogEntry[] = [];
  const listeners = new Set<() => void>();

  const notify = (): void => {
    for (const fn of listeners) {
      try {
        fn();
      } catch {
        /* isolate subscriber errors */
      }
    }
  };

  return {
    push(entry) {
      stack.push(entry as DialogEntry);
      notify();
    },
    replace(entry) {
      if (stack.length > 0) stack.pop();
      stack.push(entry as DialogEntry);
      notify();
    },
    pop() {
      const removed = stack.pop();
      if (removed) notify();
      return removed;
    },
    submit(result) {
      const active = stack.pop();
      if (!active) return undefined;
      notify();
      active.onResult?.(result);
      return active;
    },
    clear() {
      if (stack.length === 0) return;
      stack.length = 0;
      notify();
    },
    top() {
      return stack.length > 0 ? stack[stack.length - 1] : undefined;
    },
    size() {
      return stack.length;
    },
    isOpen() {
      return stack.length > 0;
    },
    kinds() {
      return stack.map((d) => d.kind);
    },
    handleKey(key) {
      const active = stack.length > 0 ? stack[stack.length - 1] : undefined;
      if (!active) return false;
      if (active.onKey && active.onKey(key)) return true;
      if (key.name === "escape" || (key.ctrl === true && key.name === "c")) {
        stack.pop();
        active.onCancel?.();
        notify();
        return true;
      }
      return false;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
