/**
 * interactive-command-palette.ts — Interactive Command Palette Modal
 *
 * Displays an arrow-key, live-filtered slash command palette on real TTYs
 * (falling back to a concise prompt only for non-TTY piped inputs).
 */

import * as readline from "node:readline";
import { BUILTIN_SLASH_REGISTRY, type SlashCommandRow } from "../core/slash-registry";
import { bold, cyan, dim, terminalWidth, truncate } from "./style";
import { renderPaletteExtras, type PaletteExtras } from "./palette-extras";
import { registerTerminalRestore } from "./terminal-guard";

function filterCommands(allRows: readonly SlashCommandRow[], rawQuery: string): SlashCommandRow[] {
  const q = rawQuery.trim().replace(/^\/+/, "").toLowerCase();
  if (q === "") return [...allRows];
  const prefixHits = allRows.filter(
    (r) =>
      r.name.toLowerCase().startsWith(q) ||
      (r.aliases ?? []).some((a) => a.toLowerCase().startsWith(q)),
  );
  const subHits = allRows.filter(
    (r) =>
      !prefixHits.includes(r) &&
      (r.name.toLowerCase().includes(q) || r.description.toLowerCase().includes(q)),
  );
  return [...prefixHits, ...subHits];
}

function runArrowCommandPalette(
  allRows: readonly SlashCommandRow[],
  stdin: NodeJS.ReadableStream,
  write: (s: string) => void,
  initialQuery: string,
): Promise<string | null> {
  return new Promise((resolve) => {
    const input = stdin as NodeJS.ReadStream & { isRaw?: boolean; setRawMode?: (on: boolean) => void };
    const wasRaw = input.isRaw === true;
    let query = initialQuery;
    let index = 0;
    let done = false;
    let altScreenEntered = false;

    const draw = (): void => {
      const filtered = filterCommands(allRows, query);
      if (index >= filtered.length) index = Math.max(0, filtered.length - 1);
      const width = Math.max(48, terminalWidth() - 1);
      const header =
        bold(cyan("◆ Command Palette")) +
        dim(`  (${filtered.length}/${allRows.length} · ↑/↓ · type to filter · Enter run · Esc cancel)`);
      const searchLine = `  search: ${query === "" ? dim("/ (type command name)") : cyan(`/${query}`)}`;
      const lines = [truncate(header, width), truncate(searchLine, width), ""];

      const pageSize = 14;
      const start = Math.max(0, Math.min(index - Math.floor(pageSize / 2), Math.max(0, filtered.length - pageSize)));
      const shown = filtered.slice(start, start + pageSize);
      for (let i = 0; i < shown.length; i += 1) {
        const globalIdx = start + i;
        const r = shown[i]!;
        const isSel = globalIdx === index;
        const rail = isSel ? cyan("┃") : dim("┃");
        const usageCol = r.usage.length > 26 ? `${r.usage.slice(0, 25)}…` : r.usage.padEnd(26);
        const row = isSel
          ? `${rail} \u001b[7m ${usageCol} \u001b[27m ${r.description}`
          : `${rail}  ${cyan(usageCol)} ${dim(r.description)}`;
        lines.push(truncate(row, width));
      }
      if (start + shown.length < filtered.length) {
        lines.push(dim(`┃  … +${filtered.length - (start + shown.length)} more`));
      }
      if (filtered.length === 0) {
        lines.push(dim("┃  no matching commands — press Backspace or Esc"));
      }
      write(`\x1b[H\x1b[J${lines.join("\n")}`);
    };

    const restore = (): void => {
      try {
        input.setRawMode?.(wasRaw);
      } finally {
        write(altScreenEntered ? "\x1b[?2026l\x1b[?25h\x1b[?1049l" : "\x1b[?2026l\x1b[?25h");
      }
    };
    const disposeGuard = registerTerminalRestore(restore);

    const finish = (outcome: string | null): void => {
      if (done) return;
      done = true;
      disposeGuard();
      input.removeListener("keypress", onKey);
      input.removeListener("end", onEnd);
      input.removeListener("close", onEnd);
      process.removeListener("SIGINT", onSigint);
      restore();
      resolve(outcome);
    };

    const onEnd = (): void => finish(null);
    const onSigint = (): void => finish(null);

    const onKey = (str: string, key: readline.Key | undefined): void => {
      if (key === undefined) return;
      if (key.name === "escape" || (key.ctrl === true && key.name === "c")) return finish(null);
      const filtered = filterCommands(allRows, query);
      if (key.name === "up" || (key.ctrl === true && key.name === "p")) {
        if (filtered.length > 0) index = (index - 1 + filtered.length) % filtered.length;
        draw();
        return;
      }
      if (key.name === "down" || (key.ctrl === true && key.name === "n")) {
        if (filtered.length > 0) index = (index + 1) % filtered.length;
        draw();
        return;
      }
      if (key.name === "return" || key.name === "enter") {
        const picked = filtered[index];
        return finish(picked ? `/${picked.name}` : null);
      }
      if (key.name === "backspace") {
        if (query.length > 0) {
          query = query.slice(0, -1);
          index = 0;
          draw();
        }
        return;
      }
      if (!key.ctrl && !key.meta && typeof str === "string" && str.length > 0 && str >= " " && str !== "\x7f") {
        query += str.replace(/^\/+/, "");
        index = 0;
        draw();
      }
    };

    readline.emitKeypressEvents(input);
    input.setRawMode?.(true);
    input.resume();
    write("\x1b[?1049h\x1b[?25l");
    altScreenEntered = true;
    input.on("keypress", onKey);
    input.once("end", onEnd);
    input.once("close", onEnd);
    process.once("SIGINT", onSigint);
    draw();
  });
}

export async function runInteractiveCommandPalette(
  customNames: readonly string[] = [],
  opts: {
    stdin?: NodeJS.ReadableStream;
    stdout?: NodeJS.WritableStream;
    extras?: PaletteExtras;
    initialFilter?: string;
  } = {},
): Promise<string | null> {
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const write = (s: string) => stdout.write(s);

  const allRows: SlashCommandRow[] = [...BUILTIN_SLASH_REGISTRY];
  for (const name of customNames) {
    if (!allRows.some((r) => r.name === name)) {
      allRows.push({ name, usage: `/${name}`, description: "Custom command" });
    }
  }

  const filterRaw = (opts.initialFilter ?? "").trim().replace(/^\/+/, "").toLowerCase();
  const arrowCapable = Boolean(
    (stdout as NodeJS.WriteStream).isTTY &&
      (stdin as NodeJS.ReadStream).isTTY &&
      typeof (stdin as NodeJS.ReadStream).setRawMode === "function",
  );

  if (arrowCapable) {
    return runArrowCommandPalette(allRows, stdin, write, filterRaw);
  }

  // Non-TTY / piped fallback
  const filtered = filterCommands(allRows, filterRaw);
  const rows = filtered.length > 0 ? filtered : allRows;
  const headerSuffix = filterRaw !== "" ? ` · Filter: /${filterRaw}` : " · Select or search a command";
  write("\n" + bold(cyan("◆ HorizonCode Command Palette")) + headerSuffix + "\n\n");

  const extrasBlock = filterRaw !== "" || opts.extras === undefined ? "" : renderPaletteExtras(opts.extras);
  if (extrasBlock !== "") write(dim(extrasBlock) + "\n\n");

  const displayLimit = Math.min(15, rows.length);
  for (let i = 0; i < displayLimit; i += 1) {
    const r = rows[i]!;
    const num = bold(`[${i + 1}]`.padEnd(5));
    const usage = cyan(r.usage.padEnd(24));
    const desc = dim(r.description);
    write(`  ${num} ${usage} ${desc}\n`);
  }
  if (rows.length > displayLimit) {
    write(dim(`  ... and ${rows.length - displayLimit} more commands (type /<name> to run)\n`));
  }
  write(`  ${bold("[0]".padEnd(5))} ${dim("Cancel")}\n\n`);

  const rl = readline.createInterface({
    input: stdin,
    output: stdout,
    terminal: Boolean((stdout as any).isTTY),
  });

  const question = (prompt: string): Promise<string> =>
    new Promise((resolve) => {
      let settled = false;
      const done = (val: string): void => {
        if (settled) return;
        settled = true;
        rl.off("close", onCancel);
        rl.off("SIGINT", onCancel);
        resolve(val);
      };
      const onCancel = (): void => done("");
      rl.once("close", onCancel);
      rl.once("SIGINT", onCancel);
      rl.question(prompt, (ans) => done(ans.trim()));
    });

  try {
    const input = await question(bold(`❯ Select command [1-${displayLimit}, or type command name, 0 to cancel]: `));
    if (input === "" || input === "0") return null;

    const idx = parseInt(input, 10);
    if (!isNaN(idx) && idx >= 1 && idx <= rows.length) {
      return `/${rows[idx - 1]!.name}`;
    }

    const clean = input.startsWith("/") ? input.slice(1).toLowerCase() : input.toLowerCase();
    const match =
      rows.find((r) => r.name.toLowerCase() === clean || (r.aliases ?? []).some((a) => a.toLowerCase() === clean)) ??
      allRows.find((r) => r.name.toLowerCase() === clean || (r.aliases ?? []).some((a) => a.toLowerCase() === clean));
    if (match) return `/${match.name}`;

    const prefix =
      rows.find((r) => r.name.toLowerCase().startsWith(clean)) ??
      allRows.find((r) => r.name.toLowerCase().startsWith(clean));
    if (prefix) return `/${prefix.name}`;

    return null;
  } finally {
    rl.close();
  }
}
