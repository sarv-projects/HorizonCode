/**
 * retained-image.ts — Windows in-place binary upgrade safety.
 *
 * Adapted from OpenCode's `packages/cli/src/services/retained-image.ts` (MIT).
 *
 * Windows refuses to delete the last hard link of a running executable, which
 * breaks in-place upgrades while a background daemon or active session is
 * running. Any other hard link to the image can be removed, so a long-lived
 * process keeps a second hard link to its own executable in the cache dir
 * while it runs. Because Windows reuses PIDs aggressively, link names include
 * a random hex suffix and only links belonging to exited processes (ESRCH) are
 * swept.
 */

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const RETAINED_PATTERN = /^hzcode-(?:service|upgrade)-(\d+)-[0-9a-f]+\.exe$/;

export type RetainedRole = "service" | "upgrade";

export interface RetainedHandle {
  /** Absolute path to the retained hard link, or undefined if not created. */
  readonly linkPath: string | undefined;
  /** Best-effort removal of the retained hard link on shutdown. */
  dispose(): void;
}

/** True if `pid` appears alive; only ESRCH proves the process is gone. */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return !(err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ESRCH");
  }
}

/**
 * Sweeps stale retained links for dead PIDs in `directory` and creates a new
 * hard link to the running executable for the lifetime of the returned handle.
 * Safe no-op on non-Windows platforms unless `forcePlatform` is `"win32"`.
 */
export function retainRunningImage(
  directory: string,
  role: RetainedRole,
  opts: {
    platform?: NodeJS.Platform | string;
    execPath?: string;
    pid?: number;
    pidAlive?: (pid: number) => boolean;
  } = {},
): RetainedHandle {
  const platform = opts.platform ?? process.platform;
  if (platform !== "win32") {
    return { linkPath: undefined, dispose() {} };
  }
  const pid = opts.pid ?? process.pid;
  const checkAlive = opts.pidAlive ?? isPidAlive;

  try {
    fs.mkdirSync(directory, { recursive: true });
  } catch {
    return { linkPath: undefined, dispose() {} };
  }

  // Sweep dead-PID retained links first.
  try {
    for (const name of fs.readdirSync(directory)) {
      const match = RETAINED_PATTERN.exec(name);
      if (!match) continue;
      const oldPid = Number(match[1]);
      if (!oldPid || checkAlive(oldPid)) continue;
      try {
        fs.unlinkSync(path.join(directory, name));
      } catch {
        /* still locked or already removed */
      }
    }
  } catch {
    /* ignore sweep failures */
  }

  const rawExec = opts.execPath ?? process.execPath;
  let executable = rawExec;
  try {
    executable = fs.realpathSync(rawExec);
  } catch {
    /* keep rawExec */
  }

  const target = path.join(
    directory,
    `hzcode-${role}-${pid}-${randomBytes(4).toString("hex")}.exe`,
  );

  let linkPath: string | undefined;
  try {
    fs.linkSync(executable, target);
    linkPath = target;
  } catch {
    // Cross-volume or restricted FS: fall back silently.
    linkPath = undefined;
  }

  let disposed = false;
  return {
    linkPath,
    dispose() {
      if (disposed || linkPath === undefined) return;
      disposed = true;
      try {
        fs.unlinkSync(linkPath);
      } catch {
        /* last link of running image refuses deletion; later sweep removes it */
      }
    },
  };
}

/**
 * Moves retained hard links out of `directory` into `destination` so the
 * directory can be cleaned up (Windows allows renaming a running image).
 */
export function relocateRetainedImages(directory: string, destination: string): number {
  let names: string[];
  try {
    names = fs.readdirSync(directory);
  } catch {
    return 0;
  }
  const links = names.filter((name) => RETAINED_PATTERN.test(name));
  if (links.length === 0) return 0;
  try {
    fs.mkdirSync(destination, { recursive: true });
  } catch {
    return 0;
  }
  let moved = 0;
  for (const name of links) {
    try {
      fs.renameSync(path.join(directory, name), path.join(destination, name));
      moved += 1;
    } catch {
      /* ignore individual failures */
    }
  }
  return moved;
}

/**
 * Returns true when `execPath` is an installed standalone `hzcode` binary
 * (rather than `bun` or `node` running from source).
 */
export function isInstalledBinary(home: string, execPath = process.execPath): boolean {
  const runtime = path.basename(execPath, path.extname(execPath)).toLowerCase();
  if (runtime === "bun" || runtime === "node" || runtime === "nodejs") return false;
  const resolved = path.resolve(execPath);
  return (
    resolved.split(path.sep).includes("node_modules") ||
    /[\\/]winget[\\/]packages[\\/]/i.test(resolved) ||
    resolved === path.resolve(home, ".hzcode", "bin", "hzcode.exe") ||
    resolved === path.resolve(home, ".local", "bin", "hzcode.exe") ||
    resolved === path.resolve(home, ".hzcode", "bin", "hzcode") ||
    resolved === path.resolve(home, ".local", "bin", "hzcode")
  );
}
