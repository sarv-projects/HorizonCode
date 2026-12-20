/**
 * worktree.ts — `hzcode --worktree` (isolated git worktree lifecycle).
 *
 * Creates a sibling git worktree and branch; the effect runs through the guard.
 * This is isolation of changes, not OS sandbox confinement.
 */

import * as path from "node:path";
import { shellQuote } from "./commit";

/** Strict allowlist for worktree names: ASCII alphanumeric, `.`, `_`, `-` only. */
const WORKTREE_NAME_ALLOWLIST = /^[A-Za-z0-9._-]+$/;

/** Characters that are unsafe in Windows cmd.exe / PowerShell double-quoted arguments. */
const WIN32_UNSAFE_SHELL_CHARS = /[\0\r\n"%!`$;&|^<>]/;

/** Safe git `-c` config args to disable fsmonitor and hooks on worktree operations. */
export function safeGitConfigArgs(platform: NodeJS.Platform = process.platform): string[] {
  const nullPath = platform === "win32" ? "NUL" : "/dev/null";
  return ["-c", "core.fsmonitor=false", "-c", `core.hooksPath=${nullPath}`];
}

/** Safe git command prefix with fsmonitor and hooks disabled. */
export function safeGitConfigPrefix(platform: NodeJS.Platform = process.platform): string {
  const nullPath = platform === "win32" ? "NUL" : "/dev/null";
  return `git -c core.fsmonitor=false -c core.hooksPath=${nullPath}`;
}

/**
 * Shell-quote a worktree path or branch argument safely for the target platform.
 * On Windows, rejects cmd/shell metacharacters (`%`, `!`, `&`, `|`, `^`, `;`, `$`, backticks,
 * quotes, redirects, NUL/newlines) and uses double-quote escaping.
 */
export function worktreeShellQuote(value: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    if (WIN32_UNSAFE_SHELL_CHARS.test(value)) {
      throw new Error(`unsafe Windows shell argument in worktree command: ${JSON.stringify(value)}`);
    }
    const escaped = value.replace(/\\+$/, (m) => m + m);
    return `"${escaped}"`;
  }
  return shellQuote(value);
}

/** Refuse names that could escape the sibling naming scheme, confuse git, or inject shell syntax. */
export function validateWorktreeName(name: string): string | undefined {
  const n = name.trim();
  if (n === "") return "worktree name is required";
  if (n !== name) return `invalid worktree name ${JSON.stringify(name)}`;
  if (n === "." || n === ".." || n.includes("..")) return `invalid worktree name ${JSON.stringify(name)}`;
  if (n.startsWith("-") || n.startsWith(".")) return `invalid worktree name ${JSON.stringify(name)}`;
  if (!WORKTREE_NAME_ALLOWLIST.test(n)) return `invalid worktree name ${JSON.stringify(name)}`;
  return undefined;
}

/** `../<repoBasename>-<name>` beside the repository root. */
export function worktreeSiblingPath(repoRoot: string, name: string): string {
  const base = path.basename(path.resolve(repoRoot)) || "repo";
  return path.resolve(repoRoot, "..", `${base}-${name.trim()}`);
}

/** Guarded shell command: new worktree + branch `hz/<name>`. */
export function worktreeAddCommand(
  repoRoot: string,
  name: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const err = validateWorktreeName(name);
  if (err !== undefined) throw new Error(err);
  const dest = worktreeSiblingPath(repoRoot, name);
  const branch = `hz/${name.trim()}`;
  return `${safeGitConfigPrefix(platform)} worktree add ${worktreeShellQuote(dest, platform)} -b ${worktreeShellQuote(branch, platform)}`;
}

/** Guarded shell command: remove a registered sibling worktree (`--force` for dirty trees). */
export function worktreeRemoveCommand(dest: string, platform: NodeJS.Platform = process.platform): string {
  return `${safeGitConfigPrefix(platform)} worktree remove ${worktreeShellQuote(dest, platform)} --force`;
}

/** Guarded shell command: clean/reset working tree to HEAD before slot reuse. */
export function worktreeResetCommand(dest: string, platform: NodeJS.Platform = process.platform): string {
  const git = safeGitConfigPrefix(platform);
  const q = worktreeShellQuote(dest, platform);
  return `${git} -C ${q} reset --hard HEAD && ${git} -C ${q} clean -fd`;
}

