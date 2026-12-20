/**
 * Process-local `hz/*` sibling worktree pool (docs/12 F11 reduced; ruling 266).
 *
 * Sibling worktree pool layout — distinct from kernel leases and OwnerLog journals.
 */

import { spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import * as path from "node:path";
import { safeGitEnv, safeGitExecArgs } from "./safe-git";
import { validateWorktreeName, worktreeAddCommand, worktreeSiblingPath } from "./worktree";

export const WORKTREE_POOL_DEFAULT_MAX = 8;
export const WORKTREE_LOCK_FILENAME = ".hz-worktree.lock";
export const WORKTREE_LOCK_EMPTY_GRACE_MS = 2_000;

/** In-process set of resolved worktree paths currently leased. */
const activeWorktreeLeases = new Set<string>();

/**
 * Resolve the `.hz-worktree.lock` path in the worktree's admin/pool state
 * (the gitdir referenced by `<dest>/.git` when available so `git status`
 * stays clean, otherwise a sibling lock file beside `<dest>`).
 */
export function worktreeLockPath(dest: string): string {
  const resolved = path.resolve(dest);
  const dotGit = path.join(resolved, ".git");
  try {
    if (existsSync(dotGit) && statSync(dotGit).isFile()) {
      const raw = readFileSync(dotGit, "utf8");
      const m = /^gitdir:\s*(.+)$/m.exec(raw);
      if (m?.[1]) {
        const gitDir = path.resolve(resolved, m[1].trim());
        if (existsSync(gitDir)) {
          return path.join(gitDir, WORKTREE_LOCK_FILENAME);
        }
      }
    }
  } catch {
    /* fall through to sibling lock path */
  }
  return path.join(path.dirname(resolved), `.${path.basename(resolved)}${WORKTREE_LOCK_FILENAME}`);
}

function isLockFileActive(lockFile: string, emptyGraceMs = WORKTREE_LOCK_EMPTY_GRACE_MS): boolean {
  if (!existsSync(lockFile)) return false;
  try {
    const raw = readFileSync(lockFile, "utf8").trim();
    if (raw === "") {
      // Empty lock file: allow a short grace window for an in-flight writer between
      // openSync("wx") and writeSync; once older than emptyGraceMs, treat as crashed/stale.
      const mtimeMs = statSync(lockFile).mtimeMs;
      if (Date.now() - mtimeMs < emptyGraceMs) {
        return true;
      }
      rmSync(lockFile, { force: true });
      return false;
    }
    const parsed = JSON.parse(raw) as { pid?: unknown };
    if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      try {
        process.kill(parsed.pid, 0);
        return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ESRCH") {
          // Provably dead process: clean up stale lock.
          rmSync(lockFile, { force: true });
          return false;
        }
        // EPERM or uncertain: fail closed (treat as active).
        return true;
      }
    }
  } catch {
    /* unreadable or non-JSON lock file: fail closed */
  }
  return true;
}

/** True when `dest` is actively leased in-process or has a live `.hz-worktree.lock` file. */
export function isWorktreeLeased(dest: string, emptyGraceMs = WORKTREE_LOCK_EMPTY_GRACE_MS): boolean {
  const resolved = path.resolve(dest);
  if (activeWorktreeLeases.has(resolved)) return true;
  if (isLockFileActive(worktreeLockPath(resolved), emptyGraceMs)) return true;
  if (isLockFileActive(path.join(resolved, WORKTREE_LOCK_FILENAME), emptyGraceMs)) return true;
  return false;
}

export interface WorktreeLease {
  readonly path: string;
  readonly lockPath: string;
  readonly isReleased: boolean;
  release(): void;
}

/**
 * Acquire an exclusive lease on a pooled worktree (in-process Set +
 * `.hz-worktree.lock` file in the worktree admin/pool state). Throws if the
 * worktree is already leased.
 */
export function acquireWorktreeLease(dest: string): WorktreeLease {
  const resolved = path.resolve(dest);
  if (isWorktreeLeased(resolved)) {
    throw new Error(`worktree ${resolved} is already leased / in use`);
  }
  const lockPath = worktreeLockPath(resolved);
  let fd: number;
  try {
    fd = openSync(lockPath, "wx");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      throw new Error(`worktree ${resolved} is already leased (lock file ${lockPath} exists)`);
    }
    throw err;
  }
  try {
    const payload = JSON.stringify({
      pid: process.pid,
      dest: resolved,
      acquiredAt: new Date().toISOString(),
    });
    writeSync(fd, payload, null, "utf8");
  } finally {
    closeSync(fd);
  }
  activeWorktreeLeases.add(resolved);
  let released = false;
  return {
    path: resolved,
    lockPath,
    get isReleased() {
      return released;
    },
    release() {
      if (released) return;
      released = true;
      activeWorktreeLeases.delete(resolved);
      try {
        rmSync(lockPath, { force: true });
      } catch {
        /* best effort cleanup */
      }
    },
  };
}

/** Release any active lease for `dest` (in-process Set + lock file). */
export function releaseWorktreeLease(dest: string): void {
  const resolved = path.resolve(dest);
  activeWorktreeLeases.delete(resolved);
  try {
    rmSync(worktreeLockPath(resolved), { force: true });
  } catch {
    /* ignore */
  }
}

/**
 * Check whether a git worktree at `dest` is clean via `git status --porcelain`.
 * Fails closed when git cannot inspect the worktree or any modified/untracked
 * files are present.
 */
export function isWorktreeClean(dest: string): { clean: boolean; reason?: string } {
  const resolved = path.resolve(dest);
  const r = spawnSync("git", [...safeGitExecArgs(), "-C", resolved, "status", "--porcelain"], {
    env: safeGitEnv(),
    encoding: "utf8",
  });
  if (r.error || r.status !== 0) {
    const detail = (r.stderr || r.error?.message || `exit ${r.status ?? "unknown"}`).trim();
    return { clean: false, reason: `git status failed: ${detail}` };
  }
  const out = (r.stdout ?? "").trim();
  if (out !== "") {
    return { clean: false, reason: "uncommitted or untracked changes present" };
  }
  return { clean: true };
}

export function worktreePoolMaxFromEnv(env: Record<string, string | undefined> = process.env): number {
  const raw = env.HZ_WORKTREE_POOL_MAX?.trim();
  if (raw === undefined || raw === "") return WORKTREE_POOL_DEFAULT_MAX;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return WORKTREE_POOL_DEFAULT_MAX;
  return Math.min(64, Math.floor(n));
}

export function hzBranchForName(name: string): string {
  return `hz/${name.trim()}`;
}

/** Derive pool name from a sibling path `../<repoBasename>-<name>`. */
export function siblingWorktreeName(repoRoot: string, worktreePath: string): string | undefined {
  const base = path.basename(path.resolve(repoRoot)) || "repo";
  const parent = path.resolve(repoRoot, "..");
  const resolved = path.resolve(worktreePath);
  const dir = path.basename(resolved);
  const parentDir = path.resolve(path.dirname(resolved));
  if (parentDir !== parent) return undefined;
  const prefix = `${base}-`;
  if (!dir.startsWith(prefix) || dir.length <= prefix.length) return undefined;
  return dir.slice(prefix.length);
}

export type GitWorktreeRow = { path: string; head?: string; branch?: string };

/** Parse `git worktree list --porcelain`. */
export function parseGitWorktreePorcelain(text: string): GitWorktreeRow[] {
  const rows: GitWorktreeRow[] = [];
  let cur: GitWorktreeRow | undefined;
  for (const line of text.split(/\n/)) {
    if (line.startsWith("worktree ")) {
      if (cur) rows.push(cur);
      cur = { path: line.slice("worktree ".length).trim() };
      continue;
    }
    if (!cur) continue;
    if (line.startsWith("HEAD ")) cur.head = line.slice(5).trim();
    if (line.startsWith("branch ")) {
      const ref = line.slice(7).trim();
      cur.branch = ref.replace(/^refs\/heads\//, "");
    }
  }
  if (cur) rows.push(cur);
  return rows;
}

export type WorktreePoolEntry = {
  name: string;
  path: string;
  branch?: string;
  role: "main" | "pool";
  dirty?: boolean;
  inUse?: boolean;
};

export type WorktreePoolStatus = {
  repoRoot: string;
  max: number;
  entries: WorktreePoolEntry[];
  poolCount: number;
  atCapacity: boolean;
  gitOk: boolean;
  detail?: string;
};

export function inspectWorktreePool(
  repoRoot: string,
  opts: {
    max?: number;
    porcelain?: string;
    dirtyPaths?: ReadonlySet<string>;
  } = {},
): WorktreePoolStatus {
  const max = opts.max ?? WORKTREE_POOL_DEFAULT_MAX;
  const resolved = path.resolve(repoRoot);
  if (opts.porcelain === undefined || opts.porcelain.trim() === "") {
    return {
      repoRoot: resolved,
      max,
      entries: [],
      poolCount: 0,
      atCapacity: false,
      gitOk: false,
      detail: "not a git worktree listing (run inside a git repository)",
    };
  }
  const rows = parseGitWorktreePorcelain(opts.porcelain);
  const entries: WorktreePoolEntry[] = [];
  let poolCount = 0;
  for (const row of rows) {
    const rowPath = path.resolve(row.path);
    const siblingName = siblingWorktreeName(resolved, rowPath);
    const isMain = rowPath === resolved;
    const isPoolBranch = row.branch?.startsWith("hz/") === true;
    const isPoolSibling = siblingName !== undefined;
    if (isMain) {
      entries.push({ name: "(main)", path: rowPath, branch: row.branch, role: "main" });
      continue;
    }
    if (!isPoolBranch && !isPoolSibling) continue;
    const name = siblingName ?? row.branch?.replace(/^hz\//, "") ?? path.basename(rowPath);
    const dirty = opts.dirtyPaths?.has(rowPath);
    const inUse = isWorktreeLeased(rowPath);
    entries.push({ name, path: rowPath, branch: row.branch, role: "pool", dirty, inUse });
    poolCount += 1;
  }
  return {
    repoRoot: resolved,
    max,
    entries,
    poolCount,
    atCapacity: poolCount >= max,
    gitOk: true,
  };
}

export type WorktreeAcquireDecision =
  | { kind: "reuse"; dest: string; branch: string; name: string }
  | { kind: "add"; dest: string; branch: string; name: string; command: string }
  | { kind: "refuse"; reason: string };

export function resolveWorktreeAcquire(
  repoRoot: string,
  name: string,
  opts: {
    max?: number;
    porcelain?: string;
    destExists?: boolean;
    dirtyPaths?: ReadonlySet<string>;
    /** Override cleanliness check (`git status --porcelain`) for testing. */
    isClean?: (dest: string) => boolean;
  } = {},
): WorktreeAcquireDecision {
  const why = validateWorktreeName(name);
  if (why !== undefined) return { kind: "refuse", reason: why };
  const resolved = path.resolve(repoRoot);
  const dest = worktreeSiblingPath(resolved, name);
  const branch = hzBranchForName(name);
  const max = opts.max ?? WORKTREE_POOL_DEFAULT_MAX;
  const status =
    opts.porcelain !== undefined
      ? inspectWorktreePool(resolved, { max, porcelain: opts.porcelain, dirtyPaths: opts.dirtyPaths })
      : undefined;
  const rows = opts.porcelain !== undefined ? parseGitWorktreePorcelain(opts.porcelain) : [];
  const match = rows.find((r) => path.resolve(r.path) === dest);
  const exists = opts.destExists ?? existsSync(dest);

  if (match) {
    if (match.branch !== undefined && match.branch !== branch) {
      return {
        kind: "refuse",
        reason: `${dest} is already a worktree on branch ${match.branch}, expected ${branch}`,
      };
    }
    if (isWorktreeLeased(dest)) {
      return {
        kind: "refuse",
        reason: `${dest} is currently leased / in use; refusing to reuse`,
      };
    }
    if (opts.dirtyPaths?.has(dest)) {
      return {
        kind: "refuse",
        reason: `${dest} is dirty; refusing to reuse`,
      };
    }
    if (opts.isClean !== undefined) {
      if (!opts.isClean(dest)) {
        return {
          kind: "refuse",
          reason: `${dest} is dirty; refusing to reuse`,
        };
      }
    } else if (existsSync(dest)) {
      const cleanCheck = isWorktreeClean(dest);
      if (!cleanCheck.clean) {
        return {
          kind: "refuse",
          reason: `${dest} is dirty (${cleanCheck.reason ?? "unclean working tree"}); refusing to reuse`,
        };
      }
    }
    return { kind: "reuse", dest, branch, name: name.trim() };
  }

  if (exists) {
    return {
      kind: "refuse",
      reason: `${dest} exists on disk but is not registered with git worktree list`,
    };
  }

  if (status?.atCapacity === true) {
    return {
      kind: "refuse",
      reason: `worktree pool full (${status.poolCount}/${max} hz sibling trees); remove one or raise HZ_WORKTREE_POOL_MAX`,
    };
  }

  return { kind: "add", dest, branch, name: name.trim(), command: worktreeAddCommand(resolved, name) };
}

export function formatWorktreePoolLines(status: WorktreePoolStatus): string[] {
  if (!status.gitOk) {
    return [status.detail ?? "worktree pool: git listing unavailable"];
  }
  const head = `hz worktree pool (process-local, max ${status.max}): ${status.poolCount} pooled`;
  if (status.entries.length === 0) return [head, "  (no hz/* sibling worktrees registered)"];
  const lines = [head];
  for (const e of status.entries) {
    const tag = e.role === "main" ? "main" : e.inUse ? "in-use" : "idle";
    const br = e.branch ? ` [${e.branch}]` : "";
    const dirty = e.dirty ? " dirty" : "";
    lines.push(`  ${tag} ${e.name}${br} ${e.path}${dirty}`);
  }
  if (status.atCapacity) {
    lines.push(`  at capacity — reuse with hzcode --worktree <name> or prune old trees`);
  }
  return lines;
}
