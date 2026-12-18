/**
 * safe-git.ts — hardened git arguments and environment for internal repo probes.
 *
 * Prevents untrusted repository `.git/config` directives (`core.fsmonitor`,
 * `core.hooksPath`, `protocol.ext.allow`, `core.pager`) and ambient host
 * secrets from executing arbitrary commands during internal status, diff,
 * worktree, checkpoint, or ignore checks.
 */

import { scrubEnv } from "../tools/helpers";
import { safeGitConfigArgs } from "./worktree";

/** Safe git `-c` flags disabling fsmonitor, hooks, ext protocol, and pager. */
export function safeGitExecArgs(platform: NodeJS.Platform = process.platform): string[] {
  return [
    ...safeGitConfigArgs(platform),
    "-c",
    "protocol.ext.allow=never",
    "-c",
    "core.pager=cat",
  ];
}

/** Scrubbed environment for internal git invocations (no system config or terminal prompt). */
export function safeGitEnv(): Record<string, string> {
  return {
    ...scrubEnv(),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
}
