/**
 * onboarding-wizard.ts — First-Time Interactive Auth Wizard
 *
 * HorizonCode implementation:
 *   - HorizonCode core (provider selection & auto fallback)
 *   - HorizonCode core (gateway / API key setup)
 *
 * Guides first-time or unauthenticated users to configure their provider credentials,
 * persists the secret safely to `<userConfigDir>/env` (0600 permissions, no symlinks),
 * and activates the key immediately in `process.env`.
 */

import * as readline from "node:readline";
import { registerTerminalRestore } from "./terminal-guard";
import { Writable } from "node:stream";
import { saveUserEnvVar, type ProviderName } from "../core/config";
import {
  allCatalogProviders,
  isProviderPresetConfigured,
  PROVIDER_PRESETS,
  resolveAnyProvider,
  type CatalogProviderEntry,
} from "../core/provider-presets";
import { bold, dim, cyan, green, yellow, red, sanitizeDisplay } from "./style";

export interface WizardProviderOption {
  id: ProviderName | (string & {});
  name: string;
  envVar: string;
  keyPrefix?: string;
  defaultModel: string;
  description: string;
}

export const WIZARD_PROVIDERS: readonly WizardProviderOption[] = PROVIDER_PRESETS.map((p) => ({
  id: p.id,
  name: p.name,
  envVar: p.envVar,
  ...(p.keyPrefix ? { keyPrefix: p.keyPrefix } : {}),
  defaultModel: p.defaultModel,
  description: p.description,
}));

/** Find any provider across all 230+ models.dev providers by id, alias, or display name. */
export function findWizardProvider(query: string | undefined): WizardProviderOption | undefined {
  const entry = resolveAnyProvider(query);
  if (!entry) return undefined;
  return {
    id: entry.id,
    name: entry.name,
    envVar: entry.envVar,
    ...(entry.keyPrefix ? { keyPrefix: entry.keyPrefix } : {}),
    defaultModel: entry.defaultModel,
    description: entry.description,
  };
}

/** Interactive fuzzy TTY selector across ALL models.dev providers (~230 providers). */
function runInteractiveConnectProviderPicker(
  stdin: NodeJS.ReadableStream,
  stdout: NodeJS.WritableStream,
  env: Record<string, string | undefined> = process.env,
): Promise<CatalogProviderEntry | undefined> {
  const input = stdin as NodeJS.ReadStream & { isRaw?: boolean; setRawMode?: (on: boolean) => void };
  const write = (s: string) => stdout.write(s);
  const all = allCatalogProviders();

  return new Promise((resolve) => {
    const wasRaw = input.isRaw === true;
    let done = false;
    let altEntered = false;
    let query = "";
    let index = 0;

    const getFiltered = (): CatalogProviderEntry[] => {
      const q = query.trim().toLowerCase();
      if (!q) return [...all];
      return all.filter((p) => {
        const hay = `${p.name} ${p.id} ${(p.aliases ?? []).join(" ")} ${p.envVar}`.toLowerCase();
        return hay.includes(q);
      });
    };

    const draw = (): void => {
      const filtered = getFiltered();
      if (index >= filtered.length) index = Math.max(0, filtered.length - 1);
      const lines = [
        bold(cyan("◆ Connect Provider")) +
          dim(`  (${filtered.length}/${all.length} models.dev · ↑/↓ move · type to search · Enter connect · Esc cancel)`),
        `  search: ${query === "" ? dim("(type to filter, e.g. nvidia, deepseek, grok, openrouter)") : cyan(sanitizeDisplay(query))}`,
        "",
      ];
      const pageSize = 14;
      const start = Math.max(0, Math.min(index - Math.floor(pageSize / 2), Math.max(0, filtered.length - pageSize)));
      const shown = filtered.slice(start, start + pageSize);
      for (let i = 0; i < shown.length; i += 1) {
        const globalIdx = start + i;
        const p = shown[i]!;
        const isSel = globalIdx === index;
        const connected = isProviderPresetConfigured(p, env);
        const badge = connected ? green("● connected") : dim("○ available");
        const rail = isSel ? cyan("┃") : dim("┃");
        const count = dim(`${p.modelCount}m`);
        const label = sanitizeDisplay(p.name).slice(0, 24);
        const envHint = dim(p.envVar);
        if (isSel) {
          lines.push(`${rail} \u001b[7m ${label.padEnd(24)} (${p.id}) \u001b[27m  ${badge}  ${count}  ${envHint}`);
        } else {
          lines.push(`${rail}  ${label.padEnd(24)} ${dim(p.id.padEnd(18))} ${badge}  ${count}`);
        }
      }
      if (start + shown.length < filtered.length) {
        lines.push(dim(`┃  … +${filtered.length - (start + shown.length)} more providers`));
      }
      if (filtered.length === 0) {
        lines.push(dim("┃  no matching providers in models.dev"));
      }
      write(`\x1b[H\x1b[J${lines.join("\n")}`);
    };

    const restore = (): void => {
      try {
        input.setRawMode?.(wasRaw);
      } finally {
        write(altEntered ? "\x1b[?2026l\x1b[?25h\x1b[?1049l" : "\x1b[?2026l\x1b[?25h");
      }
    };
    const disposeGuard = registerTerminalRestore(restore);

    const finish = (chosen: CatalogProviderEntry | undefined): void => {
      if (done) return;
      done = true;
      disposeGuard();
      input.removeListener("keypress", onKey);
      input.removeListener("end", onEnd);
      input.removeListener("close", onEnd);
      process.removeListener("SIGINT", onSigint);
      restore();
      resolve(chosen);
    };

    const onEnd = (): void => finish(undefined);
    const onSigint = (): void => finish(undefined);
    const onKey = (_s: string, key: readline.Key | undefined): void => {
      if (!key) return;
      if (key.name === "escape" || (key.ctrl && key.name === "c")) return finish(undefined);
      const filtered = getFiltered();
      if (key.name === "return" || key.name === "enter") {
        return finish(filtered[index]);
      }
      if (key.name === "up" || (key.ctrl && key.name === "p")) {
        if (filtered.length > 0) index = (index - 1 + filtered.length) % filtered.length;
        draw();
        return;
      }
      if (key.name === "down" || (key.ctrl && key.name === "n")) {
        if (filtered.length > 0) index = (index + 1) % filtered.length;
        draw();
        return;
      }
      if (key.name === "backspace") {
        query = query.slice(0, -1);
        index = 0;
        draw();
        return;
      }
      if (typeof key.sequence === "string" && key.sequence.length === 1 && !key.ctrl && !key.meta) {
        query += key.sequence;
        index = 0;
        draw();
      }
    };

    try {
      input.setRawMode?.(true);
      input.resume?.();
      readline.emitKeypressEvents(input);
      write("\x1b[?1049h\x1b[?25l");
      altEntered = true;
      input.on("keypress", onKey);
      input.once("end", onEnd);
      input.once("close", onEnd);
      process.once("SIGINT", onSigint);
      draw();
    } catch {
      finish(undefined);
    }
  });
}

/**
 * Asks a single question on a readline interface.
 */
function askQuestion(rl: readline.Interface, promptText: string): Promise<string> {
  return new Promise((resolve) => {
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
    rl.question(promptText, (answer) => {
      done(answer.trim());
    });
  });
}

/**
 * Asks for a secret (e.g. API key) without echoing plaintext to TTY scrollback
 * or retaining the secret in readline history.
 */
function askSecret(
  rl: readline.Interface,
  stdout: NodeJS.WritableStream,
  promptText: string,
  isTty: boolean,
  setMuted: (muted: boolean) => void,
): Promise<string> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (answer: string) => {
      if (settled) return;
      settled = true;
      rl.off("close", onCancel);
      rl.off("SIGINT", onCancel);
      setMuted(false);
      const history = (rl as unknown as { history?: string[] }).history;
      if (Array.isArray(history)) history.length = 0;
      if (isTty) stdout.write("\n");
      resolve(answer.trim());
    };
    const onCancel = (): void => finish("");
    rl.once("close", onCancel);
    rl.once("SIGINT", onCancel);
    if (isTty) {
      stdout.write(promptText);
      setMuted(true);
      rl.question("", finish);
    } else {
      rl.question(promptText, finish);
    }
  });
}

/**
 * Runs the interactive First-Time Auth Wizard in terminal TTY.
 */
export async function runAuthWizard(opts: {
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  providerId?: string;
} = {}): Promise<{
  configured: boolean;
  provider?: ProviderName | (string & {});
  envVar?: string;
  defaultModel?: string;
  savedPath?: string;
}> {
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const isTty = Boolean((stdout as unknown as { isTTY?: boolean }).isTTY);
  const arrowCapable = Boolean(
    isTty &&
      (stdin as NodeJS.ReadStream).isTTY &&
      typeof (stdin as NodeJS.ReadStream).setRawMode === "function",
  );

  const write = (text: string) => stdout.write(text);

  let selected = findWizardProvider(opts.providerId);
  if (!selected && arrowCapable) {
    const picked = await runInteractiveConnectProviderPicker(stdin, stdout);
    if (!picked) {
      write(dim("  Connect cancelled.\n\n"));
      return { configured: false };
    }
    selected = {
      id: picked.id,
      name: picked.name,
      envVar: picked.envVar,
      ...(picked.keyPrefix ? { keyPrefix: picked.keyPrefix } : {}),
      defaultModel: picked.defaultModel,
      description: picked.description,
    };
  }

  const envPathLabel = process.platform === "win32" ? "%USERPROFILE%\\.config\\horizon\\env" : "~/.config/horizon/env";
  write("\n" + bold(cyan("◆ HorizonCode Setup Wizard")) + " · Configure your AI Provider\n");
  write(dim(`  Keys are stored securely in ${envPathLabel} (0600 permissions).\n\n`));

  if (!selected) {
    WIZARD_PROVIDERS.forEach((prov, idx) => {
      write(`  ${bold(`[${idx + 1}]`)} ${cyan(prov.name.padEnd(16))} ${dim(prov.description)}\n`);
    });
    write(`  ${bold(`[0]`)} ${dim("Skip for now (configure later via /connect)")}\n\n`);
  }

  let muteOutput = false;
  const rlOutput = new Writable({
    write(chunk, encoding, callback) {
      if (!muteOutput) {
        stdout.write(chunk, encoding as BufferEncoding);
      }
      callback();
    },
  });

  const rl = readline.createInterface({
    input: stdin,
    output: rlOutput,
    terminal: isTty,
    historySize: 0,
  });

  try {
    if (!selected) {
      const choiceStr = await askQuestion(rl, bold(`❯ Select a provider [1-${WIZARD_PROVIDERS.length}, 0 to skip]: `));
      const choice = parseInt(choiceStr, 10);
      if (isNaN(choice) || choice < 1 || choice > WIZARD_PROVIDERS.length) {
        write(dim("  Skipping setup. You can run /connect or /model anytime.\n\n"));
        return { configured: false };
      }
      selected = WIZARD_PROVIDERS[choice - 1]!;
    } else {
      write(cyan(`  Selected provider: ${selected.name} (${selected.envVar})\n`));
    }

    if (selected.id === "ollama") {
      const host = await askQuestion(rl, `❯ Enter Ollama host (default: http://localhost:11434): `);
      const effectiveHost = host || "http://localhost:11434";
      const result = saveUserEnvVar("OLLAMA_HOST", effectiveHost);
      if (result.saved) {
        write(green(`✔ Saved OLLAMA_HOST to ${result.path}\n\n`));
        return { configured: true, provider: "ollama", envVar: "OLLAMA_HOST", defaultModel: selected.defaultModel, savedPath: result.path };
      } else {
        write(red(`✖ Failed to save: ${result.error}\n\n`));
        return { configured: false };
      }
    }

    const key = await askSecret(
      rl,
      stdout,
      bold(`❯ Enter your ${selected.name} API key (${selected.envVar}): `),
      isTty,
      (muted) => {
        muteOutput = muted;
      },
    );
    if (!key) {
      write(yellow("  No key entered. Setup cancelled.\n\n"));
      return { configured: false };
    }

    // Pattern warnings
    if (selected.keyPrefix && !key.startsWith(selected.keyPrefix)) {
      write(
        yellow(
          `  Notice: Expected key starting with '${selected.keyPrefix}'. Proceeding with entered key...\n`,
        ),
      );
    }

    const result = saveUserEnvVar(selected.envVar, key);
    if (result.saved) {
      // If configuring Groq or OpenRouter, set provider-specific base URLs without overwriting OPENAI_BASE_URL
      if (selected.envVar === "GROQ_API_KEY") {
        saveUserEnvVar("GROQ_BASE_URL", "https://api.groq.com/openai/v1");
      } else if (selected.envVar === "OPENROUTER_API_KEY") {
        saveUserEnvVar("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1");
      }

      write(green(`✔ Successfully saved ${selected.envVar} to ${result.path}\n`));
      write(green(`✔ Active in current session. Default model: ${selected.defaultModel}\n\n`));
      return {
        configured: true,
        provider: selected.id,
        envVar: selected.envVar,
        defaultModel: selected.defaultModel,
        savedPath: result.path,
      };
    } else {
      write(red(`✖ Failed to save key: ${result.error}\n\n`));
      return { configured: false };
    }
  } finally {
    muteOutput = false;
    rl.close();
  }
}
