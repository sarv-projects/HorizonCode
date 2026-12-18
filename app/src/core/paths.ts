/**
 * paths.ts — canonical state paths with in-place legacy compatibility.
 *
 * `docs/_conventions.md` §1 names the canonical workspace config dir `.hz/` and
 * the canonical user config dir `~/.config/horizon/`; RC-16(f) puts kernel state
 * at `<workspace>/.hz/state/kernel/`, and `docs/12-sessions-state.md` §4.1 owns
 * the concrete layout (notably `<workspace>/.hz/state/hzcode.db`).
 *
 * The shipped v0.1 tree is `<workspace>/.hzcode/` (and `~/.hzcode/` for user
 * config). This module is the one resolution rule every state path goes through:
 *
 *   - An EXISTING `<workspace>/.hzcode/` is honoured IN PLACE — forever. State
 *     is never split and never migrated implicitly: every path under it keeps
 *     its shipped name (`kernel/`, `db.sqlite`, `spills/`, `skills/`, `history`).
 *   - A workspace without one uses the canonical tree `<workspace>/.hz/state/`:
 *     the shipped relative layout mirrored under `state/`, except where
 *     `docs/12` §4.1 is concrete — kernel state is `state/kernel`, the session
 *     database is `state/hzcode.db` (the physical `hz.db` of §1's storage-key
 *     block). Paths the doc does not name (`spills/`, `skills/`, `history`) keep
 *     their shipped relative names beneath `state/`.
 *   - User config: an EXISTING `~/.hzcode/` is honoured in place; otherwise
 *     `~/.config/horizon/`.
 *
 * Both decisions are made on the filesystem as it is at call time ("if it
 * exists" wins) and are symlink-safe: the decision is taken against the resolved
 * workspace (existing ancestors followed, `realpathish` — the same helper the
 * workspace scope uses) and an entry found through `lstat` counts as present, so
 * a symlinked workspace or a symlinked `.hzcode` cannot flip the decision or
 * split the tree.
 *
 * Migration of a legacy workspace to the canonical tree is explicit future work;
 * nothing here moves bytes.
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { homedir, userInfo } from "node:os";
import { sha256Hex } from "./canon";
import type { KernelClient } from "./kernel-client";
import * as path from "node:path";
import {
  withEffectR170BunMutationFenceSync,
  withEffectR170BunMutationFenceSyncForStateFile,
} from "./effect-r170-bun-mutation-fence";
import { effectHostKernelMode } from "./effect-kernel-mutation-route";

/** The shipped workspace state dir: honoured in place wherever it exists. */
export const LEGACY_WORKSPACE_DIR = ".hzcode";
/** The canonical workspace config dir (`_conventions.md` §1). */
export const CANONICAL_WORKSPACE_DIR = ".hz";
/** The canonical state subtree under the config dir (`docs/12` §4.1). */
export const CANONICAL_STATE_DIR = "state";
/** The shipped user config dir: honoured in place wherever it exists. */
export const LEGACY_USER_DIR = ".hzcode";
/** The canonical user config dir (`_conventions.md` §1). */
export const CANONICAL_USER_DIR = path.join(".config", "horizon");

/**
 * Resolve a path to where it really lives, following symlinks for the portion
 * that exists on disk. A path that does not exist yet is resolved through its
 * deepest existing ancestor, so a symlinked parent cannot hide where a new file
 * will actually land. Falls back to the lexical path when nothing can be
 * resolved (e.g. the root itself).
 */
export function realpathish(target: string): string {
  let current = path.resolve(target);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return tail.length === 0 ? real : path.join(real, ...tail.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

/** Present on disk, whatever it is: a directory, a file, or a symlink (even dangling). */
function entryExists(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

/** Resolved layout for one workspace: the caller's spelling plus the one decision. */
interface StateLayout {
  /** The workspace under the caller's spelling (paths keep the caller's symlinks). */
  base: string;
  /** True when `<workspace>/.hzcode/` exists and must be used in place. */
  legacy: boolean;
}

/**
 * The one resolution rule. The legacy test runs on the resolved workspace
 * (`realpathish`: existing ancestors followed), so a symlinked workspace decides
 * exactly like its target; `lstat` makes a symlinked `.hzcode` count as present.
 */
function layoutOf(workspace: string): StateLayout {
  const base = path.resolve(workspace);
  const resolved = realpathish(base);
  return { base, legacy: entryExists(path.join(resolved, LEGACY_WORKSPACE_DIR)) };
}

/**
 * True when this workspace resolves to the legacy tree: `<workspace>/.hzcode/`
 * exists (checked through the resolved workspace, so a symlinked workspace
 * decides exactly like its target).
 */
export function isLegacyWorkspace(workspace: string): boolean {
  return layoutOf(workspace).legacy;
}

/**
 * The workspace config dir: the legacy `.hzcode/` when it exists (used in
 * place), else the canonical `.hz/`. Returned under the caller's spelling of
 * `workspace`, so a symlinked workspace keeps its own paths.
 */
export function stateRoot(workspace: string): string {
  const { base, legacy } = layoutOf(workspace);
  return path.join(base, legacy ? LEGACY_WORKSPACE_DIR : CANONICAL_WORKSPACE_DIR);
}

/**
 * The state tree root: legacy `<workspace>/.hzcode/`; canonical
 * `<workspace>/.hz/state/` (docs/12 §4.1).
 */
export function workspaceStateDir(workspace: string): string {
  const { base, legacy } = layoutOf(workspace);
  return legacy
    ? path.join(base, LEGACY_WORKSPACE_DIR)
    : path.join(base, CANONICAL_WORKSPACE_DIR, CANONICAL_STATE_DIR);
}

/**
 * One path in the state tree under its tree-relative name: the shipped name in
 * a legacy workspace, the canonical name under `state/` otherwise.
 */
function statePath(workspace: string, legacyName: string, canonicalName: string = legacyName): string {
  const { base, legacy } = layoutOf(workspace);
  return legacy
    ? path.join(base, LEGACY_WORKSPACE_DIR, legacyName)
    : path.join(base, CANONICAL_WORKSPACE_DIR, CANONICAL_STATE_DIR, canonicalName);
}

/**
 * The kernel state directory: `<workspace>/.hzcode/kernel` (legacy, in place)
 * or `<workspace>/.hz/state/kernel` (canonical, RC-16(f)).
 */
export function kernelStateDir(workspace: string): string {
  return statePath(workspace, "kernel");
}

/**
 * The session database: `<workspace>/.hzcode/db.sqlite` (legacy, in place) or
 * `<workspace>/.hz/state/hzcode.db` (canonical, docs/12 §4.1).
 */
export function sessionDbPath(workspace: string): string {
  return statePath(workspace, "db.sqlite", "hzcode.db");
}

/**
 * Where over-cap tool output spills: `<workspace>/.hzcode/spills` (legacy) or
 * `<workspace>/.hz/state/spills` (canonical; the shipped relative name mirrored
 * under `state/` — docs/12 §4.1 does not name a spill directory).
 */
export function spillDir(workspace: string): string {
  return statePath(workspace, "spills");
}

/**
 * Content-addressed blob bodies (F7 reduced): `<workspace>/.hzcode/blobs` (legacy)
 * or `<workspace>/.hz/state/blobs` (canonical, docs/12 §4.1 two-level shards).
 */
export function blobsDir(workspace: string): string {
  return statePath(workspace, "blobs");
}

/**
 * Workspace skills: `<workspace>/.hzcode/skills` (legacy) or
 * `<workspace>/.hz/state/skills` (canonical; not named by docs/12 §4.1 — the
 * shipped relative name mirrored under `state/`).
 */
export function skillsDir(workspace: string): string {
  return statePath(workspace, "skills");
}

/**
 * The chat history file: `<workspace>/.hzcode/history` (legacy) or
 * `<workspace>/.hz/state/history` (canonical; not named by docs/12 §4.1 — the
 * shipped relative name mirrored under `state/`).
 */
export function historyFilePath(workspace: string): string {
  return statePath(workspace, "history");
}

/**
 * The user config dir for `home` (default: this user's home): the legacy
 * `~/.hzcode/` when it exists (used in place), else `~/.config/horizon/`.
 */
export function userConfigDir(home: string = homedir()): string {
  const base = path.resolve(home);
  const resolved = realpathish(base);
  return entryExists(path.join(resolved, LEGACY_USER_DIR))
    ? path.join(base, LEGACY_USER_DIR)
    : path.join(base, CANONICAL_USER_DIR);
}

/** User skills: `<user config dir>/skills` (`~/.hzcode/skills` legacy, in place). */
export function userSkillsDir(home: string = homedir()): string {
  return path.join(userConfigDir(home), "skills");
}

/* ------------------------- owner-only state helpers ------------------------- */

/** Owner-only modes required under `.hz/state` (docs/12 S-14, docs/03 D12). */
const STATE_DIR_MODE = 0o700;
const STATE_FILE_MODE = 0o600;

const isUnix = process.platform !== "win32";
const hardenedWin32OwnerOnly = new Set<string>();

/**
 * Post-create owner-only permissions: chmod on Unix (umask-proof), and cached
 * best-effort `icacls` owner-only ACL on Windows when the target exists (A-31).
 */
export function setOwnerOnly(target: string, mode: number): void {
  if (isUnix) {
    try {
      chmodSync(target, mode);
    } catch {
      /* best effort */
    }
    return;
  }
  if (!existsSync(target)) return;
  const cacheKey = `${path.resolve(target)}\0${mode}`;
  if (hardenedWin32OwnerOnly.has(cacheKey)) return;
  let user = process.env.USERNAME;
  if (!user) {
    try {
      user = userInfo().username;
    } catch {
      return;
    }
  }
  if (!user) return;
  const grant = mode === STATE_DIR_MODE ? `${user}:(OI)(CI)(F)` : `${user}:(F)`;
  try {
    const res = spawnSync("icacls", [target, "/inheritance:r", "/grant:r", grant], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 5000,
    });
    if (res.status === 0) {
      hardenedWin32OwnerOnly.add(cacheKey);
    }
  } catch {
    /* best effort when icacls is unavailable in a restricted environment */
  }
}

/**
 * Create `dir` (and missing parents) owner-only and tighten an existing
 * directory to 0700. Best-effort on non-Unix, where POSIX modes do not exist.
 */
export function ensurePrivateDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: STATE_DIR_MODE });
  if (isUnix) {
    try {
      chmodSync(dir, STATE_DIR_MODE);
    } catch {
      /* best effort: a vanished dir is recreated by the caller */
    }
  }
  return dir;
}

/** Post-create owner-only file permissions (umask-proof on Unix, cached icacls on Windows). */
export function chmodPrivateFile(file: string): void {
  setOwnerOnly(file, STATE_FILE_MODE);
}

/** The SQLite database plus its WAL sidecars, owner-only when present. */
export function chmodSqliteFiles(dbPath: string): void {
  setOwnerOnly(dbPath, STATE_FILE_MODE);
  for (const suffix of ["-wal", "-shm"]) {
    const sidecar = `${dbPath}${suffix}`;
    if (existsSync(sidecar)) {
      setOwnerOnly(sidecar, STATE_FILE_MODE);
    }
  }
}

/**
 * The workspace state directory, made owner-only. For a canonical workspace
 * this is `<workspace>/.hz/state`; a shipped `<workspace>/.hzcode/` is used in
 * place (paths.ts owns the rule) and is never split.
 */
export function ensureWorkspaceStateDir(workspace: string): string {
  const dir = workspaceStateDir(workspace);
  ensurePrivateDir(dir);
  if (!isLegacyWorkspace(workspace)) ensureHarnessGitignore(workspace);
  return dir;
}

/**
 * Kernel route registration (ruling 1385): set by createRuntime when a
 * KernelClient exists. Sync path initializers delegate to a serialized
 * async CAS chain (best-effort persists, mirrors ruling 1382).
 */
let pathsRoute: { kernel: KernelClient; workspace: string } | undefined;
let pathsWriteChain: Promise<void> = Promise.resolve();

export function setPathsKernelRoute(kernel: KernelClient, workspace: string): void {
  pathsRoute = { kernel, workspace };
}

export function clearPathsKernelRouteForTests(): void {
  pathsRoute = undefined;
}

/** Drain pending routed path persists (tests / shutdown). */
export function flushPathsKernelWrites(): Promise<void> {
  return pathsWriteChain;
}

function trustedPathsRoute(): { kernel: KernelClient; workspace: string } | undefined {
  return pathsRoute !== undefined && pathsRoute.kernel.mode === "trusted" && effectHostKernelMode(process.env) !== "off"
    ? pathsRoute
    : undefined;
}

function trustedPathsRouteForWorkspace(workspace: string): { kernel: KernelClient; workspace: string } | undefined {
  const route = trustedPathsRoute();
  return route !== undefined && path.resolve(route.workspace) === path.resolve(workspace) ? route : undefined;
}

function trustedPathsRouteForPath(target: string): { kernel: KernelClient; workspace: string } | undefined {
  const route = trustedPathsRoute();
  if (route === undefined) return undefined;
  const rel = path.relative(path.resolve(route.workspace), path.resolve(target));
  return rel === "" || rel.startsWith("..") || path.isAbsolute(rel) ? undefined : route;
}

/** Kernel-routed harness `.gitignore` persist (ruling 1385, closes 1204 gitignore OPEN). */
export async function ensureHarnessGitignoreGuarded(kernel: KernelClient, workspace: string): Promise<string> {
  const resolved = path.resolve(workspace);
  const dir = path.join(resolved, CANONICAL_WORKSPACE_DIR);
  const file = path.join(dir, ".gitignore");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: STATE_DIR_MODE });
  let current: string | undefined;
  try {
    current = readFileSync(file, "utf8");
  } catch {
    /* absent or unreadable: (re)write below */
  }
  if (current === "*\n") {
    chmodPrivateFile(file);
    return file;
  }
  const rel = path.relative(resolved, file);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("[effect-host-kernel] ensureHarnessGitignoreGuarded refused: target outside workspace");
  }
  const result = await kernel.executeEffect({
    effectId: `harness-gitignore-${randomBytes(8).toString("hex")}`,
    sandboxRoot: workspace,
    dispatch: {
      kind: "fs.write",
      spec: {
        path: rel,
        text: "*\n",
        expectedPreimageDigest: existsSync(file) ? sha256Hex(readFileSync(file, "utf8")) : null,
      },
    },
  });
  if (result.verdict !== "settled") {
    throw new Error(`[effect-host-kernel] harness gitignore kernel write not settled (${result.verdict})`);
  }
  chmodPrivateFile(file);
  return file;
}

/**
 * Kernel-routed legacy→canonical copy (ruling 1385, closes 1204 migrate
 * OPEN): bytes-only copies (DB + `-wal`/`-shm` sidecars) via CAS-null writes.
 */
export async function migrateLegacyFileGuarded(
  kernel: KernelClient,
  workspace: string,
  legacy: string,
  target: string,
): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    const src = `${legacy}${suffix}`;
    const dst = `${target}${suffix}`;
    if (!existsSync(src) || existsSync(dst)) continue;
    const rel = path.relative(path.resolve(workspace), path.resolve(dst));
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) continue;
    ensurePrivateDir(path.dirname(dst));
    const bytes = readFileSync(src);
    const result = await kernel.executeEffect({
      effectId: `legacy-migrate-${randomBytes(8).toString("hex")}`,
      sandboxRoot: workspace,
      dispatch: {
        kind: "fs.write",
        spec: { path: rel, bytes: [...bytes], expectedPreimageDigest: null },
      },
    });
    if (result.verdict !== "settled") {
      throw new Error(`[effect-host-kernel] legacy migrate kernel write not settled (${result.verdict})`);
    }
    chmodPrivateFile(dst);
  }
}
/**
 * The harness self-ignore: `<workspace>/.hz/.gitignore` containing `*`, so the
 * whole config/state tree stays out of the user's repository. Idempotent and
 * written 0600. Deliberately NOT called from index.ts (the integrator wires
 * it); the state path initializers call it before their first write.
 */
export function ensureHarnessGitignore(workspace: string): string {
  const resolved = path.resolve(workspace);
  const dir = path.join(resolved, CANONICAL_WORKSPACE_DIR);
  const file = path.join(dir, ".gitignore");
  // Ruling 1385: trusted registered kernel lands via serialized CAS chain.
  const gitignoreRoute = trustedPathsRouteForWorkspace(workspace);
  if (gitignoreRoute !== undefined) {
    const k = gitignoreRoute.kernel;
    const ws = gitignoreRoute.workspace;
    pathsWriteChain = pathsWriteChain.then(async () => {
      try {
        await ensureHarnessGitignoreGuarded(k, ws);
      } catch {
        /* best effort: a read-only config dir must not take the runtime down */
      }
    });
    return file;
  }
  // Ruling 1204: under EffectHost-on skip ambient Bun harness .gitignore persist.
  if (effectHostKernelMode(process.env) !== "off") return file;
  try {
    // P0-3/1069: Bun R170 fence around harness `.hz/.gitignore` persist (EffectHost off only).
    withEffectR170BunMutationFenceSync(resolved, () => {
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: STATE_DIR_MODE });
      let current: string | undefined;
      try {
        current = readFileSync(file, "utf8");
      } catch {
        /* absent or unreadable: (re)write below */
      }
      if (current !== "*\n") writeFileSync(file, "*\n", { mode: STATE_FILE_MODE });
      chmodPrivateFile(file);
    });
  } catch {
    /* best effort: a read-only config dir must not take the runtime down */
  }
  return file;
}

/**
 * One runtime state file under the canonical tree. When the file is absent
 * under `<workspace>/.hz/state/` but the pre-audit location
 * `<workspace>/.hz/<name>` exists, copy it (and its SQLite sidecars) into the
 * state tree first, owner-only. The legacy bytes are left in place for
 * inspection; every later write goes to the returned state path.
 */
export function workspaceStateFile(workspace: string, name: string): string {
  const target = path.join(workspaceStateDir(workspace), name);
  const legacy = path.join(stateRoot(workspace), name);
  if (target !== legacy) migrateLegacyFile(legacy, target);
  return target;
}

/** A read-only resolution: the state copy when present, else the legacy file. */
export function existingWorkspaceStateFile(workspace: string, name: string): string {
  const target = workspaceStateFile(workspace, name);
  if (existsSync(target)) return target;
  const legacy = path.join(stateRoot(workspace), name);
  return existsSync(legacy) ? legacy : target;
}

function migrateLegacyFile(legacy: string, target: string): void {
  if (existsSync(target) || !existsSync(legacy)) return;
  // Ruling 1385: trusted registered kernel copies via serialized CAS chain.
  const migrateRoute = trustedPathsRouteForPath(target);
  if (migrateRoute !== undefined) {
    const k = migrateRoute.kernel;
    const ws = migrateRoute.workspace;
    const lg = legacy;
    const tg = target;
    pathsWriteChain = pathsWriteChain.then(async () => {
      try {
        await migrateLegacyFileGuarded(k, ws, lg, tg);
      } catch {
        /* best effort: an unreadable legacy file leaves the caller on a fresh state file */
      }
    });
    return;
  }
  // Ruling 1204: under EffectHost-on skip ambient Bun legacy→canonical state copy.
  if (effectHostKernelMode(process.env) !== "off") return;
  try {
    // P0-3/1072: Bun R170 fence around legacy→canonical state-file copy (EffectHost off only).
    withEffectR170BunMutationFenceSyncForStateFile(target, () => {
      ensurePrivateDir(path.dirname(target));
      copyFileSync(legacy, target);
      chmodPrivateFile(target);
      for (const suffix of ["-wal", "-shm"]) {
        if (!existsSync(`${legacy}${suffix}`)) continue;
        copyFileSync(`${legacy}${suffix}`, `${target}${suffix}`);
        chmodPrivateFile(`${target}${suffix}`);
      }
    });
  } catch {
    /* best effort: an unreadable legacy file leaves the caller on a fresh state file */
  }
}
