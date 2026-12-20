/**
 * interactive-mcp-picker.ts — Space-to-Toggle MCP Server Manager (Wave 31)
 *
 * Mirrors HorizonCode's `DialogMcp` (`packages/tui/src/component/dialog-mcp.tsx`):
 *   - Lists configured MCP servers with status badge (`● enabled` / `○ disabled`).
 *   - Pressing `Space` toggles the selected server on/off.
 *   - Pressing `Enter` applies changes; `Esc` cancels without mutating.
 */

import * as readline from "node:readline";
import { bold, cyan, dim, green, sanitizeDisplay, yellow } from "./style";
import { registerTerminalRestore } from "./terminal-guard";

export interface McpServerRow {
  readonly name: string;
  readonly transport: string;
  enabled: boolean;
}

export interface McpToggleController {
  rows(): readonly McpServerRow[];
  index(): number;
  move(delta: number): void;
  toggleSelected(): McpServerRow | undefined;
  changedRows(): McpServerRow[];
}

export function createMcpToggleController(initial: readonly McpServerRow[]): McpToggleController {
  const baseline = new Map(initial.map((r) => [r.name, r.enabled]));
  const items: McpServerRow[] = initial.map((r) => ({ ...r }));
  let idx = 0;

  return {
    rows: () => items,
    index: () => idx,
    move(delta: number) {
      if (items.length === 0) return;
      const n = items.length;
      idx = ((idx + delta) % n + n) % n;
    },
    toggleSelected() {
      const row = items[idx];
      if (!row) return undefined;
      row.enabled = !row.enabled;
      return row;
    },
    changedRows() {
      return items.filter((r) => baseline.get(r.name) !== r.enabled);
    },
  };
}

export function runInteractiveMcpPicker(
  servers: readonly McpServerRow[],
  opts: {
    stdin?: NodeJS.ReadableStream;
    stdout?: NodeJS.WritableStream;
  } = {},
): Promise<{ applied: boolean; servers: McpServerRow[]; changed: McpServerRow[] }> {
  const stdin = (opts.stdin ?? process.stdin) as NodeJS.ReadStream & {
    isRaw?: boolean;
    setRawMode?: (on: boolean) => void;
  };
  const stdout = opts.stdout ?? process.stdout;
  const write = (s: string) => stdout.write(s);
  const ctrl = createMcpToggleController(servers);

  return new Promise((resolve) => {
    const wasRaw = stdin.isRaw === true;
    let done = false;
    let altEntered = false;

    const draw = (): void => {
      const rows = ctrl.rows();
      const lines = [
        bold(cyan("◆ MCP Servers")) + dim("  (↑/↓ move · Space toggle · Enter apply · Esc cancel)"),
        "",
      ];
      if (rows.length === 0) {
        lines.push(dim("┃  no MCP servers configured in user/workspace config"));
      } else {
        rows.forEach((r, i) => {
          const isSel = i === ctrl.index();
          const rail = isSel ? cyan("┃") : dim("┃");
          const status = r.enabled ? green("● enabled ") : yellow("○ disabled");
          const body = `${status}  ${sanitizeDisplay(r.name).padEnd(22)} ${dim(sanitizeDisplay(r.transport))}`;
          lines.push(isSel ? `${rail} \u001b[7m ${sanitizeDisplay(r.name).padEnd(22)} \u001b[27m  ${status} ${dim(sanitizeDisplay(r.transport))}` : `${rail} ${body}`);
        });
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

    const finish = (applied: boolean): void => {
      if (done) return;
      done = true;
      disposeGuard();
      stdin.removeListener("keypress", onKey);
      stdin.removeListener("end", onEnd);
      stdin.removeListener("close", onEnd);
      process.removeListener("SIGINT", onSigint);
      restore();
      resolve({
        applied,
        servers: [...ctrl.rows()],
        changed: applied ? ctrl.changedRows() : [],
      });
    };

    const onEnd = (): void => finish(false);
    const onSigint = (): void => finish(false);
    const onKey = (_s: string, key: readline.Key | undefined): void => {
      if (!key) return;
      if (key.name === "escape" || (key.ctrl && key.name === "c")) return finish(false);
      if (key.name === "return" || key.name === "enter") return finish(true);
      if (key.name === "space" || key.sequence === " ") {
        ctrl.toggleSelected();
        draw();
        return;
      }
      if (key.name === "up" || (key.ctrl && key.name === "p")) {
        ctrl.move(-1);
        draw();
        return;
      }
      if (key.name === "down" || (key.ctrl && key.name === "n")) {
        ctrl.move(1);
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
      finish(false);
    }
  });
}
