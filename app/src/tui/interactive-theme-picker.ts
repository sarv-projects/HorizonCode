/**
 * interactive-theme-picker.ts — Live-Preview Theme Picker (Wave 31)
 *
 * per HorizonCode's `DialogThemeList` (`packages/tui/src/component/dialog-theme-list.tsx`):
 *   - Moving ↑/↓ immediately previews the highlighted theme live (`setThemeMode`).
 *   - Pressing Enter confirms the theme.
 *   - Pressing Esc / Ctrl+C reverts to the initial theme cleanly.
 */

import * as readline from "node:readline";
import { bold, cyan, dim, green, setThemeMode, themeMode, type ThemeMode } from "./style";
import { registerTerminalRestore } from "./terminal-guard";

export interface ThemeOption {
  readonly id: ThemeMode;
  readonly label: string;
  readonly description: string;
}

export const THEME_OPTIONS: readonly ThemeOption[] = [
  { id: "dark", label: "Dark", description: "Tokyo Night-inspired dark palette" },
  { id: "light", label: "Light", description: "High-contrast light palette for bright terminals" },
  { id: "auto", label: "Auto", description: "Follow terminal background probe automatically" },
  { id: "mono", label: "Mono", description: "Minimal monochrome palette with zero background fill" },
];

export interface ThemePreviewController {
  readonly initial: ThemeMode;
  current(): ThemeMode;
  index(): number;
  move(delta: number): ThemeMode;
  confirm(): ThemeMode;
  cancel(): ThemeMode;
}

/** Pure, testable state machine for live-preview + revert-on-cancel theme picking. */
export function createThemePreviewController(
  initial: ThemeMode = themeMode(),
  apply: (mode: ThemeMode) => void = setThemeMode,
): ThemePreviewController {
  const initialIdx = Math.max(
    0,
    THEME_OPTIONS.findIndex((o) => o.id === initial),
  );
  let idx = initialIdx;
  let active: ThemeMode = THEME_OPTIONS[idx]?.id ?? initial;

  return {
    initial,
    current: () => active,
    index: () => idx,
    move(delta: number) {
      const n = THEME_OPTIONS.length;
      idx = ((idx + delta) % n + n) % n;
      active = THEME_OPTIONS[idx]!.id;
      apply(active);
      return active;
    },
    confirm() {
      apply(active);
      return active;
    },
    cancel() {
      idx = initialIdx;
      active = initial;
      apply(initial);
      return initial;
    },
  };
}

export function runInteractiveThemePicker(opts: {
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  applyTheme?: (mode: ThemeMode) => void;
  currentTheme?: ThemeMode;
} = {}): Promise<{ confirmed: boolean; theme: ThemeMode }> {
  const stdin = (opts.stdin ?? process.stdin) as NodeJS.ReadStream & {
    isRaw?: boolean;
    setRawMode?: (on: boolean) => void;
  };
  const stdout = opts.stdout ?? process.stdout;
  const write = (s: string) => stdout.write(s);
  const ctrl = createThemePreviewController(opts.currentTheme ?? themeMode(), opts.applyTheme ?? setThemeMode);

  return new Promise((resolve) => {
    const wasRaw = stdin.isRaw === true;
    let done = false;
    let altEntered = false;

    const draw = (): void => {
      const lines = [
        bold(cyan("◆ Select Theme")) + dim("  (↑/↓ live preview · Enter confirm · Esc revert)"),
        `  initial: ${dim(ctrl.initial)}   previewing: ${bold(ctrl.current())}`,
        "",
      ];
      THEME_OPTIONS.forEach((opt, i) => {
        const isSel = i === ctrl.index();
        const isInit = opt.id === ctrl.initial;
        const rail = isSel ? cyan("┃") : dim("┃");
        const tag = isInit ? green(" ●") : "";
        if (isSel) {
          lines.push(`${rail} \u001b[7m ${opt.label.padEnd(8)} ${opt.description} \u001b[27m${tag}`);
        } else {
          lines.push(`${rail}  ${opt.label.padEnd(8)} ${dim(opt.description)}${tag}`);
        }
      });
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

    const finish = (confirmed: boolean): void => {
      if (done) return;
      done = true;
      disposeGuard();
      stdin.removeListener("keypress", onKey);
      stdin.removeListener("end", onEnd);
      stdin.removeListener("close", onEnd);
      process.removeListener("SIGINT", onSigint);
      const finalTheme = confirmed ? ctrl.confirm() : ctrl.cancel();
      restore();
      resolve({ confirmed, theme: finalTheme });
    };

    const onEnd = (): void => finish(false);
    const onSigint = (): void => finish(false);
    const onKey = (_s: string, key: readline.Key | undefined): void => {
      if (!key) return;
      if (key.name === "escape" || (key.ctrl && key.name === "c")) return finish(false);
      if (key.name === "return" || key.name === "enter") return finish(true);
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
