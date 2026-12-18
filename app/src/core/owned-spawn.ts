/**
 * owned-spawn.ts — the single child-spawn path (NF-071).
 *
 * Every child process this runtime starts is owned: it is recorded in a JSONL
 * spawn ledger under the kernel state directory, and a long-lived child gets an
 * owner-death supervisor so the tree cannot outlive the owner (see
 * supervisor.ts). Callers keep their own stdio handling — spawnOwned returns
 * the Bun subprocess it started.
 *
 *   const { proc } = await spawnOwned(["bash", "-lc", cmd], {
 *     stateDir: kernelStateDir(ctx.workspace),
 *     cwd: dir, env: scrubEnv(), detached: true, longLived: false,
 *     label: "shell",
 *   });
 *
 * Ordering is deliberate and fail-closed: spawn, then record, then supervise.
 * If the ledger row cannot be written, the child is killed and the error is
 * raised — an unrecorded child is not owned. If the supervisor cannot start for
 * a long-lived child, the same happens. A ledger that cannot be parsed is
 * QUARANTINED (renamed aside) and reported `corrupt: true`; it is never read as
 * "no spawns", because "the record is unreadable" and "nothing was spawned"
 * are different facts and callers must surface the difference. A single torn
 * trailing line (a crash mid-append) is instead skipped and reported
 * `torn: true` while the intact earlier rows are kept.
 *
 * Failure kills are tree-aware, without pretending to be bulletproof. A
 * detached child leads its own process group, so the group kill reaches its
 * whole tree (unchanged). A non-detached child (`longLived: false`; today the
 * grep/rg path) shares the runtime's process group, so `kill(-pid)` cannot
 * reach it: before the child dies, its descendants are snapshotted from /proc
 * in one pass (ppid read after the last ')'), killed deepest-first, then the
 * child, and a short-grace sweep re-kills snapshot members that were reparented.
 * A descendant that forks inside the final window can still escape — a stated
 * residual; the OS-level fix is NF-016, not this best-effort sweep.
 *
 * The state directory and the ledger are owner-only (docs/03 D12): on Unix the
 * directory has its group/other bits stripped and the ledger is chmod 0600
 * after every append (umask-proof), so a ledger that already existed with a
 * loose mode is tightened on the next append — while a deliberately read-only
 * directory stays read-only instead of being silently made writable.
 */

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { sha256Hex } from "./canon";
import type { KernelClient } from "./kernel-client";
import { homedir } from "node:os";
import { chmod, mkdir, readFile, rename, stat } from "node:fs/promises";
import { effectHostKernelMode } from "./effect-kernel-mutation-route";
import { appendJsonl } from "./jsonl-append";
import * as path from "node:path";
import { kernelStateDir as resolveKernelStateDir, userConfigDir } from "./paths";
import { workspaceHooksFile } from "./trust";
import { spawnBirthLedgerNotice } from "./boot-birth-honesty";
import { birthIdentityOf, readProcessFacts, recordIdentity, type ProcessIdentity } from "./worker-identity";
import { startOwnerDeathSupervisor } from "./supervisor";
import type { SandboxSpawnKernel } from "../contracts";
import { resolveSandboxExecBinary } from "./kernel";
import {
  SANDBOX_AUTO_LABELS,
  SandboxUnavailableError,
  emitSandboxNoticeOnce,
  probeSandboxExec,
  resolveSandboxChildPolicy,
  sandboxExecEnvOverlay,
  sandboxEnforcementPosture,
  sandboxRequireWslRefusal,
  sandboxWrapRequired,
  verifySandboxHelperDigest,
  wslChildNetNotice,
  type SandboxChildPolicy,
} from "./sandbox-spawn";
import { mergeEgressProxyEnv } from "./egress-env";
import { mergeNetnsEgressProxySpawnEnv } from "./sandbox-netns-proxy";
import { formatSandboxViolationDecode } from "./sandbox-violation-decode";
import { mergeSandboxChildNetSpawnEnv } from "./sandbox-child-net";
import { mergeSandboxExecVethCreateSpawnEnv } from "./sandbox-exec-veth-create";
import { mergeSandboxExecVethJoinSpawnEnv } from "./sandbox-exec-veth-join";
import { mergeSandboxNetnsHonestySpawnEnv } from "./sandbox-netns-route";
import { mergeSandboxNetnsProductDefaultSpawnEnv } from "./sandbox-netns-spawn-product-default";

/** Paths that must stay read-only under workspace-write (HorizonCode hook write-deny HorizonCode implementation). */
export function sandboxHookWriteDenyRoPaths(workspace: string, stateDir: string, home?: string): string[] {
  const ro = new Set<string>();
  // Only an existing state dir can be handed to Landlock as an RO carve-out:
  // `hz-sandbox-exec` fails closed if an RO path cannot be opened. `spawnOwned`
  // ensures the dir exists before it builds the policy, so the protection is
  // present for every real spawn.
  if (existsSync(stateDir)) ro.add(path.resolve(stateDir));
  const wsHooks = workspaceHooksFile(workspace);
  if (existsSync(wsHooks)) ro.add(path.resolve(wsHooks));
  const resolvedHome = home ?? homedir();
  if (resolvedHome !== "") {
    const userHooks = path.join(userConfigDir(resolvedHome), "hooks.json");
    if (existsSync(userHooks)) ro.add(path.resolve(userHooks));
  }
  return [...ro];
}

function mergeRoPaths(existing: string | undefined, extra: string[]): string {
  const set = new Set<string>();
  if (typeof existing === "string" && existing.trim() !== "") {
    for (const part of existing.split(path.delimiter)) {
      if (part.trim() !== "") set.add(part);
    }
  }
  for (const p of extra) set.add(p);
  return [...set].join(path.delimiter);
}

/**
 * The exact `HZ_SANDBOX_FS_RO_PATHS` value a wrapped child receives for this
 * workspace/state dir. Both `spawnOwned` and the code_mode preflight use it, so
 * the canary and the child cannot disagree about the FS carve-outs.
 */
export function sandboxSpawnRoPaths(
  fsRoot: string,
  stateDir: string,
  existing?: string,
): string {
  return mergeRoPaths(existing, sandboxHookWriteDenyRoPaths(fsRoot, stateDir));
}

function wrapArgvForSandbox(cmd: string[], bin: string): string[] {
  return [bin, "--", ...cmd];
}

interface SpawnPlan {
  argv: string[];
  wrapped: boolean;
  policy?: SandboxChildPolicy;
}

async function resolveSpawnPlan(
  cmd: string[],
  opts: SpawnOwnedOptions,
  policyEnv: Record<string, string | undefined>,
): Promise<SpawnPlan> {
  if (opts.sandboxWrap === false) return { argv: cmd, wrapped: false };
  const auto =
    opts.sandboxWrap === "auto" ||
    (opts.sandboxWrap === undefined && SANDBOX_AUTO_LABELS.has(opts.label) && opts.kernel !== undefined);
  const explicitlyDemanded = opts.sandboxWrap === true || opts.sandboxWrap === "required";
  const requireWrapEnv = sandboxWrapRequired() || process.env.HZ_REQUIRE_SANDBOX_WRAP === "1";
  const forcedOn = process.env.HZ_SANDBOX_EXEC === "1";
  const required = explicitlyDemanded || (auto && requireWrapEnv) || forcedOn;
  if (!auto && !explicitlyDemanded && !forcedOn) return { argv: cmd, wrapped: false };

  if (process.env.HZ_SANDBOX_EXEC === "0") {
    if (required) {
      throw new SandboxUnavailableError(
        `spawnOwned(${opts.label}): sandbox wrap required but HZ_SANDBOX_EXEC=0 disables confinement`,
      );
    }
    return { argv: cmd, wrapped: false };
  }

  const fsRoot = opts.cwd ?? process.cwd();
  const fromMode =
    opts.sandboxMode === "read-only"
      ? "read-only"
      : opts.sandboxMode === "workspace-write"
        ? "workspace-write"
        : undefined;
  const fsMode = opts.sandboxFsMode ?? fromMode ?? "workspace-write";
  // The canary and the real child get the SAME policy: FS root/mode, RO
  // carve-outs, and the resolved child-net mode.
  const policy = resolveSandboxChildPolicy({
    fsRoot,
    fsMode,
    roPaths: sandboxSpawnRoPaths(
      fsRoot,
      opts.stateDir,
      typeof policyEnv.HZ_SANDBOX_FS_RO_PATHS === "string" ? policyEnv.HZ_SANDBOX_FS_RO_PATHS : undefined,
    ),
    env: policyEnv,
  });
  const wslRefusal = sandboxRequireWslRefusal(policy, requireWrapEnv);
  if (wslRefusal !== undefined) {
    throw new SandboxUnavailableError(`spawnOwned(${opts.label}): ${wslRefusal}`);
  }
  const wslNotice = wslChildNetNotice(policy);
  if (wslNotice !== undefined) emitSandboxNoticeOnce(wslNotice);

  const bin = resolveSandboxExecBinary();
  if (bin === undefined) {
    const reason =
      "hz-sandbox-exec was not found (build the kernel helper or set HZ_SANDBOX_EXEC_BIN)";
    if (required) throw new SandboxUnavailableError(`spawnOwned(${opts.label}): ${reason}`);
    emitSandboxNoticeOnce(
      `[sandbox] spawnOwned(${opts.label}): auto-wrap skipped — ${reason}; the child runs WITHOUT OS sandbox confinement.`,
    );
    return { argv: cmd, wrapped: false };
  }

  let reason: string | undefined;
  if (auto) {
    // Auto wrap additionally requires a trusted kernel whose report names the
    // process dimension enforced; the live canary is still the decisive gate.
    const posture = await sandboxEnforcementPosture(opts.kernel, {
      fsRoot,
      fsMode,
      roPaths: policy.roPaths,
      env: policyEnv,
    });
    if (posture.enforced) {
      if (
        posture.canary?.binarySha256 !== undefined &&
        !verifySandboxHelperDigest(bin, posture.canary.binarySha256)
      ) {
        reason = "hz-sandbox-exec binary digest changed after canary verification";
      } else {
        return { argv: wrapArgvForSandbox(cmd, bin), wrapped: true, policy };
      }
    } else {
      reason = posture.reason ?? "the sandbox posture is not verified";
    }
    if (posture.violationDecode !== undefined) {
      // Live decode surfacing (ruling **1286**): the refusal explains itself
      // in the same model-facing card shape as a mode denial.
      reason += `\n${formatSandboxViolationDecode(posture.violationDecode)}`;
    }
  } else {
    // An explicit demand (sandboxWrap:true / "required" / HZ_SANDBOX_EXEC=1)
    // wraps only when the live canary passes; otherwise it refuses.
    const canary = await probeSandboxExec({ policy, env: policyEnv, binary: bin });
    if (canary.ok) {
      if (canary.binarySha256 !== undefined && !verifySandboxHelperDigest(bin, canary.binarySha256)) {
        reason = "hz-sandbox-exec binary digest changed after canary verification";
      } else {
        return { argv: wrapArgvForSandbox(cmd, bin), wrapped: true, policy };
      }
    } else {
      reason = canary.reason ?? "the sandbox canary failed";
    }
  }

  if (required) {
    throw new SandboxUnavailableError(
      `spawnOwned(${opts.label}): sandbox wrap required but ${reason}`,
    );
  }
  if (process.platform === "linux" || process.env.HZ_DEBUG_SPAWN === "1") {
    emitSandboxNoticeOnce(
      `[sandbox] spawnOwned(${opts.label}): auto-wrap skipped — ${reason}; the child runs WITHOUT OS sandbox confinement.`,
    );
  }
  return { argv: cmd, wrapped: false };
}

/**
 * The Bun subprocess type, narrowed to what callers use (pid/stdio/kill/exited).
 *
 * `Bun.spawn` types stdout/stderr as `number | ReadableStream` because the
 * stdio mode is only known at runtime. spawnOwned pins `stdin:'ignore'` and
 * `stdout:'pipe'`/`stderr:'pipe'` by default (see the single Bun.spawn call
 * below), so for the owned path those two streams are always ReadableStreams.
 * We reflect that in the type so callers can consume them without re-narrowing
 * a `number` branch that this path never produces. Callers that opt into a
 * different mode (`ignore`/`inherit`) must guard themselves.
 */
export type OwnedProc = Omit<ReturnType<typeof Bun.spawn>, "stdout" | "stderr"> & {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
};

export type SpawnStdio = "pipe" | "ignore" | "inherit";

export interface SpawnOwnedOptions {
  /** Kernel state directory: the ledger lives at `<stateDir>/spawns.jsonl`. */
  stateDir: string;
  /** What this spawn is ("shell", "preview:<command>", "code_mode", ...). */
  label: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** Per-stream stdio; defaults: stdin ignore, stdout/stderr pipe (caller drains). */
  stdio?: { stdin?: SpawnStdio; stdout?: SpawnStdio; stderr?: SpawnStdio };
  /** Long-lived children default to their own process group (see supervisor). */
  detached?: boolean;
  /** `false` = foreground command: ledger row, no supervisor. Default true. */
  longLived?: boolean;
  /** The process whose death must take this child down (default: this process). */
  ownerPid?: number;
  /**
   * `"auto"` (or the default for shell/code labels) wraps only when the kernel
   * reports a process boundary AND a live `hz-sandbox-exec` canary passes.
   * `true` / `"required"` demand confinement: the child is wrapped when the
   * canary passes and the spawn is refused (`SandboxUnavailableError`) when it
   * does not. `false` never wraps.
   */
  sandboxWrap?: boolean | "auto" | "required";
  /**
   * Landlock access on `HZ_SANDBOX_FS_ROOT` when the child is sandbox-wrapped.
   * Default `workspace-write` (RW fence). `read-only` makes the workspace RO.
   * Prefer `sandboxMode` when the call site already has a SandboxMode.
   */
  sandboxFsMode?: "read-only" | "workspace-write";
  /** When set, derives `HZ_SANDBOX_FS_MODE` unless `sandboxFsMode` is explicit. */
  sandboxMode?: "read-only" | "workspace-write" | "danger-full-access";
  kernel?: SandboxSpawnKernel;
}

/** One line of `<stateDir>/spawns.jsonl`. */
export interface SpawnLedgerEntry {
  pid: number;
  /** Process-group id from /proc, or null when /proc could not be read. */
  pgid: number | null;
  /**
   * Birth identity, or null when /proc could not be read.
   * Ruling 22: `<pid>@<startTicks>`. Ruling 473 when `/proc/stat` btime is
   * available: `boot:<bootId>:<pid>@<startTicks>`.
   */
  birthIdentity: string | null;
  label: string;
  ts: string;
  /** argv joined with single spaces; nothing is redacted (this file is local). */
  cmd: string;
}

export interface OwnedSpawn {
  proc: OwnedProc;
  entry: SpawnLedgerEntry;
  /** The birth identity captured at spawn time (undefined when /proc is absent). */
  identity: ProcessIdentity | undefined;
}

export interface SpawnLedgerRead {
  entries: SpawnLedgerEntry[];
  /**
   * True when the ledger was unreadable and got quarantined. Callers MUST treat
   * this as a refusal state and surface it — never as `entries: []` meaning
   * "no spawns".
   */
  corrupt: boolean;
  /**
   * True when a malformed FINAL line with no trailing newline was skipped as a
   * torn append (a crash mid-write). The intact earlier rows are still in
   * `entries` and the file is NOT quarantined. Additive: absent on a clean read.
   */
  torn?: boolean;
  /** Where the corrupt file was moved (`<file>.corrupt-<epochMillis>`). */
  quarantinedTo?: string;
  /** Why it was quarantined (a parse failure or a structurally invalid row). */
  reason?: string;
}

/**
 * `<workspace>/.hz/state/kernel` (canonical) or `<workspace>/.hzcode/kernel`
 * (legacy, honoured in place) — the same default KernelClient resolves.
 * paths.ts owns the rule.
 */
export function kernelStateDir(workspace: string): string {
  return resolveKernelStateDir(workspace);
}

/** The absolute ledger path for a state directory. */
export function spawnLedgerPath(stateDir: string): string {
  return path.join(stateDir, "spawns.jsonl");
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isSpawnLedgerEntry(value: unknown): value is SpawnLedgerEntry {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Partial<SpawnLedgerEntry>;
  const numberOrNull = (v: unknown): boolean => v === null || (typeof v === "number" && Number.isFinite(v));
  return (
    typeof row.pid === "number" &&
    Number.isInteger(row.pid) &&
    row.pid > 0 &&
    numberOrNull(row.pgid) &&
    (row.birthIdentity === null || typeof row.birthIdentity === "string") &&
    typeof row.label === "string" &&
    typeof row.ts === "string" &&
    typeof row.cmd === "string"
  );
}

const isUnix = process.platform !== "win32";

/**
 * Post-create chmod so the mode is exact regardless of umask. Best-effort: a
 * target that vanished between the write and the chmod is not an error, and on
 * non-Unix the call is a no-op (POSIX modes do not exist there).
 */
async function setOwnerOnly(target: string, mode: number): Promise<void> {
  if (!isUnix) return;
  try {
    await chmod(target, mode);
  } catch {
    /* best effort */
  }
}

/**
 * Create the state dir and make it owner-only, before any child is spawned.
 *
 * The ledger write already did this after the spawn; doing it first also makes
 * the state dir a valid Landlock RO carve-out when the sandbox canary/policy is
 * built. Docs/03 D12: group/other bits are stripped only — never grant owner
 * write to a directory that deliberately lacks it.
 */
async function ensureStateDir(stateDir: string): Promise<void> {
  await mkdir(stateDir, { recursive: true });
  if (isUnix) {
    try {
      const current = (await stat(stateDir)).mode & 0o777;
      await chmod(stateDir, current & 0o700);
    } catch {
      /* best effort: the ledger append reports anything fatal */
    }
  }
}

/**
 * Kernel route registration (ruling 1378): set by createRuntime when a
 * KernelClient exists. Checked per-append (mode must be trusted then).
 */
let spawnLedgerRoute: { kernel: KernelClient; workspace: string } | undefined;

export function setSpawnLedgerRoute(kernel: KernelClient, workspace: string): void {
  spawnLedgerRoute = { kernel, workspace };
}

export function clearSpawnLedgerRouteForTests(): void {
  spawnLedgerRoute = undefined;
}

/**
 * Kernel-routed ledger append (ruling 1378, closes 1205 OPEN): one CAS
 * `fs.write` append of the canonical row line. Throws on refusal — the
 * spawnOwned fail-closed contract (unrecorded child is killed) is preserved.
 * Targets outside the registered workspace skip honestly (pre-1378 behavior).
 */
export async function appendSpawnLedgerRowGuarded(
  kernel: KernelClient,
  workspace: string,
  stateDir: string,
  entry: SpawnLedgerEntry,
): Promise<void> {
  const file = spawnLedgerPath(stateDir);
  const rel = path.relative(path.resolve(workspace), path.resolve(file));
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return;
  await ensureStateDir(stateDir);
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  const result = await kernel.executeEffect({
    effectId: `spawn-ledger-${randomBytes(8).toString("hex")}`,
    sandboxRoot: workspace,
    dispatch: {
      kind: "fs.write",
      spec: {
        path: rel,
        text: `${current}${JSON.stringify(entry)}\n`,
        expectedPreimageDigest: existsSync(file) ? sha256Hex(current) : null,
      },
    },
  });
  if (result.verdict !== "settled") {
    throw new Error(`[effect-host-kernel] spawn ledger kernel write not settled (verdict ${result.verdict}); refusing to continue`);
  }
  await setOwnerOnly(file, 0o600);
}
async function appendLedgerRow(stateDir: string, entry: SpawnLedgerEntry): Promise<void> {
  // Ruling 1378: trusted registered kernel lands the row via OwnerLog.
  if (
    spawnLedgerRoute !== undefined &&
    spawnLedgerRoute.kernel.mode === "trusted" &&
    effectHostKernelMode(process.env) !== "off"
  ) {
    await appendSpawnLedgerRowGuarded(spawnLedgerRoute.kernel, spawnLedgerRoute.workspace, stateDir, entry);
    return;
  }
  // Ruling 1205: without a registered kernel route, EffectHost-on does not
  // append the ambient Bun ledger (the row is not an OwnerLog fact).
  if (effectHostKernelMode(process.env) !== "off") return;
  const file = spawnLedgerPath(stateDir);
  await ensureStateDir(stateDir);
  // One append of one line: whole lines only, so a crash cannot interleave the
  // rows of two concurrent spawns beyond what O_APPEND already prevents.
  // fsync by default (docs/33 §6.5); HZ_JSONL_FSYNC=0 disables.
  await appendJsonl(file, JSON.stringify(entry) + "\n");
  // Applied after the append, so an existing loose-mode ledger is tightened too.
  await setOwnerOnly(file, 0o600);
}

/** Bound on the /proc ancestor-chain walk; deeper trees are left to NF-016. */
const MAX_DESCENDANT_DEPTH = 64;
/** Pause between snapshot rounds (lets a just-started child finish forking). */
const KILL_ROUND_PAUSE_MS = 10;
/** Bound on snapshot rounds before the child is killed (~100 ms worst case). */
const MAX_KILL_ROUNDS = 10;
/** Grace before the sweep re-kills reparented survivors of a failed spawn. */
const KILL_SWEEP_GRACE_MS = 30;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** True while the pid exists (a zombie still counts); false when it is gone. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * The ppid of /proc/<pid>/stat. `comm` can contain spaces and parentheses, so
 * the numeric fields are everything after the LAST ')': state, then ppid.
 * Undefined when the process is gone or /proc is unavailable (non-Linux).
 */
function readPpid(pid: number): number | undefined {
  try {
    const statText = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = statText.lastIndexOf(")");
    if (close < 0) return undefined;
    const fields = statText.slice(close + 1).trim().split(/\s+/);
    const ppid = Number.parseInt(fields[1] ?? "", 10);
    return Number.isInteger(ppid) ? ppid : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The descendants of `rootPid` as pid → depth (1 = direct child), from ONE
 * pass over /proc (every numeric entry's ppid, read after the last ')')
 * plus a BFS from the root, bounded at MAX_DESCENDANT_DEPTH. /proc absence
 * yields an empty map: this walk is best-effort, and NF-016 owns the
 * OS-level fix.
 */
function descendantDepths(rootPid: number): Map<number, number> {
  const children = new Map<number, number[]>();
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return new Map();
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number.parseInt(entry, 10);
    const ppid = readPpid(pid);
    if (ppid === undefined) continue;
    const siblings = children.get(ppid);
    if (siblings === undefined) children.set(ppid, [pid]);
    else siblings.push(pid);
  }
  const depths = new Map<number, number>();
  const queue: number[] = [rootPid];
  depths.set(rootPid, 0);
  while (queue.length > 0) {
    const current = queue.shift() as number;
    const depth = depths.get(current) as number;
    if (depth >= MAX_DESCENDANT_DEPTH) continue;
    for (const child of children.get(current) ?? []) {
      if (depths.has(child)) continue;
      depths.set(child, depth + 1);
      queue.push(child);
    }
  }
  depths.delete(rootPid);
  return depths;
}

function killPid(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* already gone, or not ours to signal */
  }
}

/** Kill a snapshot deepest-first: a dying parent must not reparent the rest. */
function killDeepestFirst(depths: Map<number, number>): void {
  const ordered = [...depths.entries()].sort((a, b) => b[1] - a[1]);
  for (const [pid] of ordered) killPid(pid);
}

/**
 * Kill a NON-detached child and its descendants. The child shares this
 * process's group, so `kill(-pid)` cannot reach its tree; instead the tree is
 * snapshotted from /proc (ONE pass per round), killed deepest-first so the
 * child cannot reparent a descendant mid-kill, and only then is the child
 * killed. A just-started shell may not have forked anything when the append
 * fails, so rounds pause briefly (bounded: MAX_KILL_ROUNDS) until no new
 * descendants appear — the child still anchors the ancestor chain while it
 * lives. After a short grace, every pid ever seen in a snapshot is re-killed if
 * still alive — reparented survivors whose ppid was the child before it died.
 * Stated residual: a descendant that forks inside the final window (last
 * snapshot → child death) can escape; NF-016 owns the OS-level fix.
 */
async function killNonDetachedTree(pid: number, proc: OwnedProc): Promise<void> {
  const seen = new Set<number>();
  let emptyRounds = 0;
  for (let round = 0; round < MAX_KILL_ROUNDS; round += 1) {
    const depths = descendantDepths(pid);
    for (const descendant of depths.keys()) seen.add(descendant);
    killDeepestFirst(depths);
    emptyRounds = depths.size === 0 ? emptyRounds + 1 : 0;
    // Two quiet rounds in a row: the tree is static (a sleeping descendant does
    // not fork), so nothing more is observable while the child anchors it.
    if (emptyRounds >= 2) break;
    if (round < MAX_KILL_ROUNDS - 1) await sleep(KILL_ROUND_PAUSE_MS);
  }
  try {
    proc.kill("SIGKILL");
  } catch {
    /* already gone */
  }
  await sleep(KILL_SWEEP_GRACE_MS);
  for (const survivor of seen) {
    if (isAlive(survivor)) killPid(survivor);
  }
}

/**
 * The failure-path kill, by spawn shape. A detached child leads its own
 * process group, so the existing group kill reaches its whole tree. A
 * non-detached child shares the runtime's group: its descendants are walked
 * and killed individually first (see `killNonDetachedTree`).
 */
async function killOwnedTree(pid: number, proc: OwnedProc, detached: boolean): Promise<void> {
  if (detached) {
    killTree(pid, proc);
    return;
  }
  await killNonDetachedTree(pid, proc);
}

function killTree(pid: number, proc: OwnedProc): void {
  try {
    process.kill(-pid, "SIGKILL"); // the child's whole process group (detached)
  } catch {
    /* not a group leader */
  }
  try {
    proc.kill("SIGKILL");
  } catch {
    /* already gone */
  }
}

/**
 * Start one owned child.
 *
 * 1. spawns it (Bun subprocess; the caller keeps its stdio semantics),
 * 2. appends its ledger row (pid, pgid, birth identity, label, ts, cmd),
 * 3. when `longLived !== false`, starts the owner-death supervisor.
 *
 * A failure in 2 or 3 kills the child tree and throws: the process is never
 * left running without the record or the supervision that owning it means.
 */
export async function spawnOwned(cmd: string[], opts: SpawnOwnedOptions): Promise<OwnedSpawn> {
  if (!Array.isArray(cmd) || cmd.length === 0 || cmd.some((part) => typeof part !== "string")) {
    throw new Error("spawnOwned: cmd must be a non-empty array of strings");
  }
  if (cmd.some((part) => part === "")) throw new Error("spawnOwned: cmd parts must not be empty");
  if (typeof opts?.label !== "string" || opts.label.trim() === "") {
    throw new Error("spawnOwned: label is required");
  }
  if (typeof opts?.stateDir !== "string" || opts.stateDir.trim() === "") {
    throw new Error("spawnOwned: stateDir is required");
  }
  const longLived = opts.longLived !== false;
  const detached = opts.detached ?? longLived;
  if (longLived && !detached) {
    throw new Error(
      "spawnOwned: a long-lived child must be detached (it leads its own process group) " +
        "or the owner-death supervisor's killpg cannot reach its tree",
    );
  }

  // Prepare the state dir before the sandbox policy is built: it is both the
  // ledger location and an RO carve-out inside the workspace fence, and
  // hz-sandbox-exec fails closed on an RO path that does not exist.
  try {
    await ensureStateDir(opts.stateDir);
  } catch (err) {
    throw new Error(
      `spawnOwned(${opts.label}): cannot prepare the state directory (${errorMessage(err)})`,
    );
  }

  const baseEnv = { ...(opts.env ?? process.env) };
  // The policy env is the child env BEFORE the sandbox overlay: it carries the
  // parent's explicit CHILD_NET and the netns-honesty merge, so the canary and
  // the child agree on every confinement-relevant value.
  const policyEnv = mergeSandboxChildNetSpawnEnv(
    mergeSandboxNetnsHonestySpawnEnv(baseEnv),
  );
  const plan = await resolveSpawnPlan(cmd, opts, policyEnv);
  const argv = plan.argv;
  const wrapped = plan.wrapped;
  const spawnPid = process.pid;
  const productBase = mergeSandboxNetnsProductDefaultSpawnEnv(
    baseEnv,
    { sandboxWrapped: wrapped, spawnPid },
  );
  let spawnEnv = mergeSandboxChildNetSpawnEnv(
    mergeSandboxNetnsHonestySpawnEnv(
      mergeEgressProxyEnv(
        mergeSandboxExecVethCreateSpawnEnv(
          mergeSandboxExecVethJoinSpawnEnv(
            mergeNetnsEgressProxySpawnEnv(productBase, { sandboxWrapped: wrapped }),
            { sandboxWrapped: wrapped },
          ),
          { sandboxWrapped: wrapped },
        ),
      ),
    ),
  );
  if (wrapped && plan.policy !== undefined) {
    // Exact same FS root/mode, RO carve-outs and child-net mode the canary
    // proved. The state directory stays RO inside the workspace fence so a
    // wrapped shell cannot rewrite policy/events/receipts via redirects.
    spawnEnv = { ...spawnEnv, ...sandboxExecEnvOverlay(plan.policy) };
  }
  const proc = Bun.spawn({
    cmd: argv,
    cwd: opts.cwd,
    env: spawnEnv,
    stdin: opts.stdio?.stdin ?? "ignore",
    stdout: opts.stdio?.stdout ?? "pipe",
    stderr: opts.stdio?.stderr ?? "pipe",
    detached,
  });

  const pid = typeof proc.pid === "number" && proc.pid > 0 ? proc.pid : -1;
  if (pid < 0) {
    try {
      proc.kill("SIGKILL");
    } catch {
      /* nothing to kill */
    }
    throw new Error(`spawnOwned(${opts.label}): process started without a pid`);
  }

  const facts = readProcessFacts(pid);
  const identity: ProcessIdentity | undefined = recordIdentity(pid);
  const birthIdentity = birthIdentityOf(identity);
  const entry: SpawnLedgerEntry = {
    pid,
    pgid: facts?.pgid ?? null,
    birthIdentity,
    label: opts.label,
    ts: new Date().toISOString(),
    cmd: argv.join(" "),
  };
  if (process.env.HZ_DEBUG_SPAWN === "1" || (process.platform === "linux" && birthIdentity === null)) {
    console.warn(`[spawn] ${spawnBirthLedgerNotice(process.platform, birthIdentity)}`);
  }

  try {
    await appendLedgerRow(opts.stateDir, entry);
  } catch (err) {
    await killOwnedTree(pid, proc, detached);
    throw new Error(
      `spawnOwned(${opts.label}): cannot write the spawn ledger (${errorMessage(err)}); child killed (pid ${pid})`,
    );
  }

  if (longLived) {
    try {
      startOwnerDeathSupervisor({ ownerPid: opts.ownerPid ?? process.pid, workerPid: pid });
    } catch (err) {
      killTree(pid, proc);
      throw new Error(`spawnOwned(${opts.label}): cannot start the owner-death supervisor (${errorMessage(err)}); child killed`);
    }
  }

  return { proc, entry, identity };
}

/**
 * Read the spawn ledger.
 *
 * A missing file is empty and healthy (`corrupt: false`). A malformed FINAL
 * line with no trailing newline is a torn append (the writer emits whole
 * `row\n` lines, so a crash can only leave a partial last one): it is skipped,
 * the intact earlier rows are returned, and the result carries `torn: true` —
 * the file is NOT quarantined, because a crash mid-append must not cost the
 * whole history. Any other failure to read or parse — mid-file garbage, or a
 * malformed line the writer did terminate with `\n` — quarantines the file:
 * atomically renamed to `spawns.jsonl.corrupt-<epochMillis>` and reported
 * `corrupt: true` with no entries. The quarantine keeps the bytes for
 * inspection and lets the next spawn start a clean ledger, while the caller
 * sees a refusal state instead of an empty history.
 */
export async function readSpawnLedger(stateDir: string): Promise<SpawnLedgerRead> {
  const file = spawnLedgerPath(stateDir);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return { entries: [], corrupt: false };
    const reason = `ledger is unreadable (${errorMessage(err)})`;
    return quarantine(file, reason);
  }

  const entries: SpawnLedgerEntry[] = [];
  const lines = text.split("\n");
  // Only the final line of a file whose bytes do NOT end in "\n" can be torn;
  // a clean read ends with the newline that closed the last whole line.
  const tornIndex = text !== "" && !text.endsWith("\n") ? lines.length - 1 : -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] as string).trim();
    if (line === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      if (i === tornIndex) return { entries, corrupt: false, torn: true };
      return quarantine(file, `line ${i + 1} is not JSON (${errorMessage(err)})`);
    }
    if (!isSpawnLedgerEntry(parsed)) {
      if (i === tornIndex) return { entries, corrupt: false, torn: true };
      return quarantine(file, `line ${i + 1} is not a spawn row`);
    }
    entries.push(parsed);
  }
  return { entries, corrupt: false };
}

async function quarantine(file: string, reason: string): Promise<SpawnLedgerRead> {
  const dest = `${file}.corrupt-${Date.now()}`;
  try {
    await rename(file, dest);
    return { entries: [], corrupt: true, quarantinedTo: dest, reason };
  } catch (err) {
    // The file stays where it is; the refusal still holds — never read as empty.
    return {
      entries: [],
      corrupt: true,
      reason: `${reason}; quarantine rename failed (${errorMessage(err)})`,
    };
  }
}
