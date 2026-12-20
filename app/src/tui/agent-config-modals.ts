/**
 * agent-config-modals.ts — `/agent` Profile Selector & `/config` Inspector (Wave 31)
 *
 * Mirrors HorizonCode's `DialogAgent` (`dialog-agent.tsx`) and `DialogConfig` (`dialog-config.tsx`).
 */

import * as readline from "node:readline";
import { bold, cyan, dim, green } from "./style";
import { registerTerminalRestore } from "./terminal-guard";

export type AgentProfileId = "default" | "explore" | "plan" | "review" | "never";

export interface AgentProfileSpec {
  readonly id: AgentProfileId;
  readonly label: string;
  readonly description: string;
}

export const AGENT_PROFILES: readonly AgentProfileSpec[] = [
  { id: "default", label: "Default", description: "Full coding agent with guarded edits, shell, and tools" },
  { id: "explore", label: "Explore", description: "Read-only repository mapping, grep, glob, and analysis" },
  { id: "plan", label: "Plan", description: "Architecture & staged diffs only (/changes, /apply)" },
  { id: "review", label: "Review", description: "Code review & bug audit without modifying workspace files" },
  { id: "never", label: "Never (Strict)", description: "Minimal grep/glob-only subagent profile (zero mutations)" },
];

export function parseAgentProfile(raw: string | undefined): AgentProfileId | undefined {
  const norm = (raw ?? "").trim().toLowerCase();
  if (norm === "default" || norm === "explore" || norm === "plan" || norm === "review" || norm === "never") {
    return norm;
  }
  return undefined;
}

export function currentAgentProfile(env: Record<string, string | undefined> = process.env): AgentProfileId {
  return parseAgentProfile(env.HZ_AGENT_PROFILE) ?? "default";
}

export function applyAgentProfile(
  profile: AgentProfileId,
  env: Record<string, string | undefined> = process.env,
): AgentProfileId {
  env.HZ_AGENT_PROFILE = profile;
  return profile;
}

export function formatAgentProfileList(active: AgentProfileId): string {
  const lines = [`agent profiles (current: ${active}):`];
  for (const p of AGENT_PROFILES) {
    const mark = p.id === active ? "*" : " ";
    lines.push(`  ${mark} ${p.id.padEnd(10)} — ${p.description}`);
  }
  lines.push("switch: /agent default|explore|plan|review|never");
  return lines.join("\n");
}

export interface ConfigSummaryInput {
  provider: string;
  model: string;
  effort: string;
  theme: string;
  agentProfile: string;
  effectHostMode: string;
  workspace: string;
  configPath: string;
  mcpCount: number;
}

export function formatConfigSummary(info: ConfigSummaryInput): string {
  return [
    "active HorizonCode configuration:",
    `  provider      ${info.provider}`,
    `  model         ${info.model}`,
    `  effort        ${info.effort}`,
    `  agent         ${info.agentProfile}`,
    `  theme         ${info.theme}`,
    `  effect-host   ${info.effectHostMode}`,
    `  mcp servers   ${info.mcpCount}`,
    `  workspace     ${info.workspace}`,
    `  config file   ${info.configPath}`,
  ].join("\n");
}


/** Interactive TTY arrow-key modal for `/agent` (mirrors HorizonCode `DialogAgent`). */
export function runInteractiveAgentPicker(opts: {
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  current?: AgentProfileId;
} = {}): Promise<{ confirmed: boolean; profile: AgentProfileId }> {
  const stdin = (opts.stdin ?? process.stdin) as NodeJS.ReadStream & {
    isRaw?: boolean;
    setRawMode?: (on: boolean) => void;
  };
  const stdout = opts.stdout ?? process.stdout;
  const write = (s: string) => stdout.write(s);
  const initial = opts.current ?? currentAgentProfile();
  let idx = Math.max(0, AGENT_PROFILES.findIndex((p) => p.id === initial));

  return new Promise((resolve) => {
    const wasRaw = stdin.isRaw === true;
    let done = false;
    let altEntered = false;

    const draw = (): void => {
      const lines = [
        bold(cyan("◆ Select Agent Profile")) + dim("  (↑/↓ move · Enter apply · Esc cancel)"),
        `  active: ${bold(initial)}`,
        "",
      ];
      AGENT_PROFILES.forEach((p, i) => {
        const isSel = i === idx;
        const rail = isSel ? cyan("┃") : dim("┃");
        const mark = p.id === initial ? green(" ●") : "";
        if (isSel) {
          lines.push(`${rail} \u001b[7m ${p.label.padEnd(15)} ${p.description} \u001b[27m${mark}`);
        } else {
          lines.push(`${rail}  ${p.label.padEnd(15)} ${dim(p.description)}${mark}`);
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
      const chosen = confirmed ? (AGENT_PROFILES[idx]?.id ?? initial) : initial;
      restore();
      resolve({ confirmed, profile: chosen });
    };

    const onEnd = (): void => finish(false);
    const onSigint = (): void => finish(false);
    const onKey = (_s: string, key: readline.Key | undefined): void => {
      if (!key) return;
      if (key.name === "escape" || (key.ctrl && key.name === "c")) return finish(false);
      if (key.name === "return" || key.name === "enter") return finish(true);
      if (key.name === "up" || (key.ctrl && key.name === "p")) {
        idx = (idx - 1 + AGENT_PROFILES.length) % AGENT_PROFILES.length;
        draw();
        return;
      }
      if (key.name === "down" || (key.ctrl && key.name === "n")) {
        idx = (idx + 1) % AGENT_PROFILES.length;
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
