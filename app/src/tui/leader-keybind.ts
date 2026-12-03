/**
 * leader-keybind.ts — OpenCode-style Leader Keybind Dispatcher (Wave 26)
 *
 * Adapted from `repo_take/opencode/packages/tui/src/config/v1/keybind.ts`:
 *   - Default leader key: `ctrl+x` (`LEADER_DEFAULT`)
 *   - 2-chord sequences (`<leader>m` models, `<leader>p` connect, `<leader>v` variant,
 *     `<leader>l` sessions, `<leader>n` new session, `<leader>t` theme, `<leader>s` status,
 *     `<leader>c` compact, `<leader>q` exit) + direct chords (`ctrl+p` palette, `ctrl+t` variant cycle).
 */

import type { DialogKeyInput } from "./dialog-stack";

export const LEADER_DEFAULT = "ctrl+x";
export const LEADER_TIMEOUT_MS = 1500;

export type LeaderCommand =
  | "command.palette.show"
  | "model.list"
  | "provider.connect"
  | "variant.list"
  | "variant.cycle"
  | "session.list"
  | "session.new"
  | "session.compact"
  | "theme.switch"
  | "status.view"
  | "app.exit";

export interface LeaderBindingSpec {
  readonly chord: string;
  readonly command: LeaderCommand;
  readonly description: string;
}

export const OPENCODE_LEADER_BINDINGS: readonly LeaderBindingSpec[] = [
  { chord: "ctrl+p", command: "command.palette.show", description: "Open command palette" },
  { chord: "ctrl+t", command: "variant.cycle", description: "Cycle reasoning effort variant" },
  { chord: "<leader>m", command: "model.list", description: "Open model selector" },
  { chord: "<leader>p", command: "provider.connect", description: "Connect AI provider" },
  { chord: "<leader>v", command: "variant.list", description: "Select reasoning effort variant" },
  { chord: "<leader>l", command: "session.list", description: "List & resume sessions" },
  { chord: "<leader>n", command: "session.new", description: "Start a new session" },
  { chord: "<leader>c", command: "session.compact", description: "Compact session context" },
  { chord: "<leader>t", command: "theme.switch", description: "Switch TUI theme" },
  { chord: "<leader>s", command: "status.view", description: "Show session status" },
  { chord: "<leader>q", command: "app.exit", description: "Exit HorizonCode" },
];

export function formatKeyChord(key: DialogKeyInput): string {
  const parts: string[] = [];
  if (key.ctrl) parts.push("ctrl");
  if (key.meta) parts.push("alt");
  if (key.shift) parts.push("shift");
  const name = (key.name || key.sequence || "").toLowerCase();
  if (name) parts.push(name);
  return parts.join("+");
}

export interface LeaderKeybindMachine {
  /** Feed one keypress; returns matched command, `"leader-armed"` if awaiting second key, or `null`. */
  feed(key: DialogKeyInput, nowMs?: number): LeaderCommand | "leader-armed" | null;
  isArmed(nowMs?: number): boolean;
  reset(): void;
}

export function createLeaderKeybindMachine(opts: {
  leader?: string;
  timeoutMs?: number;
  bindings?: readonly LeaderBindingSpec[];
} = {}): LeaderKeybindMachine {
  const leader = (opts.leader ?? LEADER_DEFAULT).toLowerCase();
  const timeoutMs = opts.timeoutMs ?? LEADER_TIMEOUT_MS;
  const bindings = opts.bindings ?? OPENCODE_LEADER_BINDINGS;

  const directMap = new Map<string, LeaderCommand>();
  const leaderMap = new Map<string, LeaderCommand>();
  for (const b of bindings) {
    const c = b.chord.toLowerCase();
    if (c.startsWith("<leader>")) {
      leaderMap.set(c.slice("<leader>".length), b.command);
    } else {
      directMap.set(c, b.command);
    }
  }

  let armedAt: number | null = null;

  const isArmed = (nowMs = Date.now()): boolean => {
    if (armedAt === null) return false;
    if (nowMs - armedAt > timeoutMs) {
      armedAt = null;
      return false;
    }
    return true;
  };

  return {
    feed(key, nowMs = Date.now()) {
      const chord = formatKeyChord(key);
      if (chord === "") return null;
      if (isArmed(nowMs)) {
        armedAt = null;
        return leaderMap.get(chord) ?? null;
      }
      if (chord === leader) {
        armedAt = nowMs;
        return "leader-armed";
      }
      return directMap.get(chord) ?? null;
    },
    isArmed,
    reset() {
      armedAt = null;
    },
  };
}
