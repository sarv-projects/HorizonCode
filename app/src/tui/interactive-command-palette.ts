/**
 * interactive-command-palette.ts — Interactive Command Palette Modal
 *
 * HorizonCode implementation:
 *   - HorizonCode core
 *   - repo_take/claude-code-src/claude-code-source-code/src/components/PromptInput/PromptInputHelpMenu.tsx
 *
 * Displays an interactive menu of slash commands, allows searching/filtering,
 * and executes the chosen command directly.
 */

import * as readline from "node:readline";
import { BUILTIN_SLASH_REGISTRY, type SlashCommandRow } from "../core/slash-registry";
import { bold, cyan, dim, green } from "./style";
import { renderPaletteExtras, type PaletteExtras } from "./palette-extras";

export async function runInteractiveCommandPalette(
  customNames: readonly string[] = [],
  opts: {
    stdin?: NodeJS.ReadableStream;
    stdout?: NodeJS.WritableStream;
    extras?: PaletteExtras;
    initialFilter?: string;
  } = {}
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
  let rows: SlashCommandRow[] = allRows;
  if (filterRaw !== "") {
    const prefixHits = allRows.filter(
      (r) =>
        r.name.toLowerCase().startsWith(filterRaw) ||
        (r.aliases ?? []).some((a) => a.toLowerCase().startsWith(filterRaw)),
    );
    const subHits = allRows.filter(
      (r) =>
        !prefixHits.includes(r) &&
        (r.name.toLowerCase().includes(filterRaw) || r.description.toLowerCase().includes(filterRaw)),
    );
    const filtered = [...prefixHits, ...subHits];
    if (filtered.length > 0) rows = filtered;
  }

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

    // Direct name match or prefix match (prefer filtered rows first, then allRows)
    const clean = input.startsWith("/") ? input.slice(1).toLowerCase() : input.toLowerCase();
    const match =
      rows.find((r) => r.name.toLowerCase() === clean || (r.aliases ?? []).some((a) => a.toLowerCase() === clean)) ??
      allRows.find((r) => r.name.toLowerCase() === clean || (r.aliases ?? []).some((a) => a.toLowerCase() === clean));
    if (match) {
      return `/${match.name}`;
    }

    const prefix =
      rows.find((r) => r.name.toLowerCase().startsWith(clean)) ??
      allRows.find((r) => r.name.toLowerCase().startsWith(clean));
    if (prefix) {
      return `/${prefix.name}`;
    }

    return null;
  } finally {
    rl.close();
  }
}
