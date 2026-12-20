/**
 * interactive-session-picker.ts — Interactive TTY Session Switcher (Wave 25)
 *
 * Mirrors HorizonCode's `DialogSessionList` (`packages/tui/src/component/dialog-session-list.tsx`):
 *   - Live fuzzy search over session titles, IDs, and snippets
 *   - Persistent pinned sessions (`Ctrl+F`) sorted to the top (`session-preferences.ts`)
 *   - 2-press delete confirmation (`Ctrl+D` arms, second `Ctrl+D` deletes, move resets)
 *   - Live in-process session switch on Enter via `runtime.switchSession(id)` (zero restart)
 */

import * as readline from "node:readline";
import type { SessionInfo } from "../core/session";
import {
  createDeleteConfirmState,
  loadSessionPreferences,
  sortSessionsWithPins,
  togglePinnedSession,
} from "./session-preferences";
import { bold, cyan, dim, green, red, sanitizeDisplay, yellow } from "./style";
import { registerTerminalRestore } from "./terminal-guard";

export type SessionPickerRow = SessionInfo & {
  snippet?: string;
  messageCount?: number;
};

export interface InteractiveSessionPickerOutcome {
  readonly action: "switch" | "cancel";
  readonly sessionId?: string;
  readonly deletedIds: readonly string[];
}

export function filterSessionRows(
  rows: readonly SessionPickerRow[],
  query: string,
  pinnedIds: readonly string[],
): SessionPickerRow[] {
  const q = query.trim().toLowerCase();
  const matched =
    q === ""
      ? [...rows]
      : rows.filter((r) => {
          const hay = `${r.title ?? ""} ${r.id} ${r.snippet ?? ""}`.toLowerCase();
          return hay.includes(q);
        });
  return sortSessionsWithPins(matched, pinnedIds);
}

export function runInteractiveSessionPicker(opts: {
  sessions: readonly SessionPickerRow[];
  currentSessionId: string;
  onDelete?: (sessionId: string) => boolean | void;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  prefsPath?: string;
}): Promise<InteractiveSessionPickerOutcome> {
  const stdin = (opts.stdin ?? process.stdin) as NodeJS.ReadStream & {
    isRaw?: boolean;
    setRawMode?: (on: boolean) => void;
  };
  const stdout = opts.stdout ?? process.stdout;
  const write = (s: string) => stdout.write(s);

  let pool: SessionPickerRow[] = [...opts.sessions];
  let pinned = loadSessionPreferences(opts.prefsPath).pinned;
  const deleteConfirm = createDeleteConfirmState();
  const deletedIds: string[] = [];
  let query = "";
  let index = 0;

  return new Promise((resolve) => {
    const wasRaw = stdin.isRaw === true;
    let done = false;
    let altEntered = false;

    const getFiltered = (): SessionPickerRow[] => filterSessionRows(pool, query, pinned);

    const draw = (): void => {
      const filtered = getFiltered();
      if (index >= filtered.length) index = Math.max(0, filtered.length - 1);
      const delHint = opts.onDelete ? " · Ctrl+D delete" : "";
      const lines = [
        bold(cyan("◆ Switch Session")) + dim(`  (${filtered.length}/${pool.length} · ↑/↓ move · type to search · Enter switch · Ctrl+F pin${delHint} · Esc cancel)`),
        `  search: ${query === "" ? dim("(type to filter)") : cyan(sanitizeDisplay(query))}`,
        "",
      ];
      const pageSize = 14;
      const start = Math.max(0, Math.min(index - Math.floor(pageSize / 2), Math.max(0, filtered.length - pageSize)));
      const shown = filtered.slice(start, start + pageSize);
      const pinnedSet = new Set(pinned);
      const armedId = deleteConfirm.armedId();

      for (let i = 0; i < shown.length; i += 1) {
        const globalIdx = start + i;
        const s = shown[i]!;
        const isSel = globalIdx === index;
        const isCur = s.id === opts.currentSessionId;
        const isPin = pinnedSet.has(s.id);
        const isArmed = armedId === s.id;
        const rail = isSel ? cyan("┃") : dim("┃");
        const title = sanitizeDisplay(s.title?.trim() || "(untitled)").slice(0, 44);
        const badge = isCur ? green("● current") : dim(s.id.slice(0, 8));
        const pinMark = isPin ? yellow(" ★") : "";
        const msgs = typeof s.messageCount === "number" ? dim(` ${s.messageCount}m`) : "";
        const warn = isArmed ? red("  [press Ctrl+D again to delete]") : "";
        if (isSel) {
          lines.push(`${rail} \u001b[7m ${title} \u001b[27m  ${badge}${pinMark}${msgs}${warn}`);
        } else {
          lines.push(`${rail}  ${title.padEnd(44)}  ${badge}${pinMark}${msgs}${warn}`);
        }
      }
      if (start + shown.length < filtered.length) {
        lines.push(dim(`┃  … +${filtered.length - (start + shown.length)} more`));
      }
      if (filtered.length === 0) {
        lines.push(dim("┃  no matching sessions"));
      }
      write(`\x1b[H\x1b[J${lines.join("\n")}`);
    };

    const restore = (): void => {
      try {
        stdin.setRawMode?.(wasRaw);
      } finally {
        write(altEntered ? "\x1b[?2026l\x1b[?25h\x1b[?1049l" : "\x1b[?2026l\x1b[?25h");
      }
    };
    const disposeGuard = registerTerminalRestore(restore);

    const finish = (outcome: InteractiveSessionPickerOutcome): void => {
      if (done) return;
      done = true;
      disposeGuard();
      stdin.removeListener("keypress", onKey);
      stdin.removeListener("end", onEnd);
      stdin.removeListener("close", onEnd);
      process.removeListener("SIGINT", onSigint);
      restore();
      resolve(outcome);
    };

    const onEnd = (): void => finish({ action: "cancel", deletedIds });
    const onSigint = (): void => finish({ action: "cancel", deletedIds });
    const onKey = (_s: string, key: readline.Key | undefined): void => {
      if (!key) return;
      if (key.name === "escape" || (key.ctrl && key.name === "c")) {
        return finish({ action: "cancel", deletedIds });
      }
      const filtered = getFiltered();
      if (key.name === "return" || key.name === "enter") {
        const picked = filtered[index];
        return finish(picked ? { action: "switch", sessionId: picked.id, deletedIds } : { action: "cancel", deletedIds });
      }
      if (key.name === "up" || (key.ctrl && key.name === "p")) {
        deleteConfirm.reset();
        if (filtered.length > 0) index = (index - 1 + filtered.length) % filtered.length;
        draw();
        return;
      }
      if (key.name === "down" || (key.ctrl && key.name === "n")) {
        deleteConfirm.reset();
        if (filtered.length > 0) index = (index + 1) % filtered.length;
        draw();
        return;
      }
      if (key.ctrl && key.name === "f") {
        const cur = filtered[index];
        if (cur) {
          pinned = togglePinnedSession(cur.id, opts.prefsPath).pinned;
          draw();
        }
        return;
      }
      if (key.ctrl && key.name === "d" && opts.onDelete) {
        const cur = filtered[index];
        if (cur && cur.id !== opts.currentSessionId) {
          const step = deleteConfirm.pressDelete(cur.id);
          if (step === "confirmed") {
            const ok = opts.onDelete(cur.id);
            if (ok !== false) {
              pool = pool.filter((r) => r.id !== cur.id);
              deletedIds.push(cur.id);
            }
          }
          draw();
        }
        return;
      }
      if (key.name === "backspace") {
        deleteConfirm.reset();
        query = query.slice(0, -1);
        index = 0;
        draw();
        return;
      }
      if (typeof key.sequence === "string" && key.sequence.length === 1 && !key.ctrl && !key.meta) {
        deleteConfirm.reset();
        query += key.sequence;
        index = 0;
        draw();
      }
    };

    try {
      stdin.setRawMode?.(true);
      stdin.resume?.();
      readline.emitKeypressEvents(stdin);
      write("\x1b[?1049h\x1b[?25l");
      altEntered = true;
      stdin.on("keypress", onKey);
      stdin.once("end", onEnd);
      stdin.once("close", onEnd);
      process.once("SIGINT", onSigint);
      draw();
    } catch {
      finish({ action: "cancel", deletedIds });
    }
  });
}
