/**
 * safe-git.ts — hardened git arguments and environment for internal repo probes.
 *
 * Prevents untrusted repository `.git/config` directives (`core.fsmonitor`,
 * `core.hooksPath`, `protocol.ext.allow`, `core.pager`), ambient `GIT_*`
 * redirect/pathspec/config overrides, optional index lock races, and host
 * secrets from executing arbitrary commands or misdirecting internal status,
 * diff, worktree, checkpoint, or ignore checks.
 */

import { scrubEnv } from "../tools/helpers";
import { safeGitConfigArgs } from "./worktree";

/** Ambient `GIT_*` / SSH env vars scrubbed so external repo redirects cannot hijack probes. */
export const SCRUBBED_GIT_ENV_KEYS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_GRAFT_FILE",
  "GIT_REPLACE_REF_BASE",
  "GIT_CONFIG",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_LITERAL_PATHSPECS",
  "GIT_GLOB_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "GIT_EDITOR",
  "GIT_SEQUENCE_EDITOR",
] as const;

/** Safe git flags disabling optional locks, fsmonitor, hooks, ext protocol, and pager. */
export function safeGitExecArgs(platform: NodeJS.Platform = process.platform): string[] {
  return [
    "--no-optional-locks",
    ...safeGitConfigArgs(platform),
    "-c",
    "protocol.ext.allow=never",
    "-c",
    "core.pager=cat",
  ];
}

/** Scrubbed environment for internal git invocations (no system config, redirects, or prompts). */
export function safeGitEnv(): Record<string, string> {
  const env: Record<string, string> = { ...scrubEnv() };
  for (const key of SCRUBBED_GIT_ENV_KEYS) {
    delete env[key];
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_ASKPASS = "true";
  env.GCM_INTERACTIVE = "never";
  env.LC_MESSAGES = "C";
  return env;
}

export {
  detectGitOperationKind,
  isLockFile,
  LOCK_FILES,
  topoSortKahn,
  type GitOperationKind,
  type TopoSortResult,
} from "./git-safety-helpers";
