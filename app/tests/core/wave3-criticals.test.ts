/**
 * wave3-criticals.test.ts — Wave 3 Track W3-3 (C-1, C-2/A-21/A-25, C-3/A-20).
 */

import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  ownerDeathSupervisorWindowsScript,
  startOwnerDeathSupervisor,
} from "../../src/core/supervisor";
import {
  acquireLock,
  acquireLockSync,
  LockAccessError,
  LockTimeoutError,
  parseHolder,
  withFileLockSync,
} from "../../src/core/file-lock";
import { LocalKernel } from "../../src/core/kernel-local";
import {
  safeGitConfigArgs,
  validateWorktreeName,
  worktreeAddCommand,
  worktreeRemoveCommand,
  worktreeResetCommand,
  worktreeShellQuote,
  worktreeSiblingPath,
} from "../../src/core/worktree";
import {
  acquireWorktreeLease,
  isWorktreeLeased,
  worktreeLockPath,
} from "../../src/core/worktree-pool";
import {
  prepareBestOfNWorktreeSlots,
  withBestOfNWorktreeLease,
  type BestOfNWorktreeShell,
} from "../../src/core/best-of-n-worktree";
import type { BestOfNWorktreeSlot } from "../../src/core/best-of-n";

const temps: string[] = [];

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of temps) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore Windows busy handles */
    }
  }
});

describe("C-1: Windows owner-death supervisor (supervisor.ts)", () => {
  test("ownerDeathSupervisorWindowsScript generates valid Bun watcher polling every 500ms by default", () => {
    const script = ownerDeathSupervisorWindowsScript(1234, 5678);
    expect(script).toContain("const o=1234,w=5678;");
    expect(script).toContain("process.kill(p,0)");
    expect(script).toContain("taskkill");
    expect(script).toContain("SIGKILL");
    expect(script).toContain("setInterval(tick,500)");
  });

  test("startOwnerDeathSupervisor starts cleanly on current platform, exits on stop(), and kills worker when owner dies", async () => {
    // 1. Spawn a short-lived dummy worker that sleeps, watch it with current process as owner, then stop().
    const sleeper = spawn(process.execPath, ["--no-env-file", "-e", "setTimeout(()=>{}, 30000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    expect(typeof sleeper.pid).toBe("number");
    const sup = startOwnerDeathSupervisor({
      ownerPid: process.pid,
      workerPid: sleeper.pid!,
      pollMs: 100,
    });
    expect(sup.pid).toBeGreaterThan(0);
    sup.stop();
    await sup.exited;
    try {
      sleeper.kill("SIGKILL");
    } catch {
      /* already exited */
    }

    // 2. Spawn an owner that exits immediately + a worker that sleeps; supervisor must kill the worker.
    const dyingOwner = spawn(process.execPath, ["--no-env-file", "-e", "process.exit(0)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    const deadOwnerPid = dyingOwner.pid!;
    await new Promise<void>((resolve) => dyingOwner.once("exit", () => resolve()));

    const orphanWorker = spawn(process.execPath, ["--no-env-file", "-e", "setTimeout(()=>{}, 30000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    const workerExited = new Promise<void>((resolve) => orphanWorker.once("exit", () => resolve()));
    const sup2 = startOwnerDeathSupervisor({
      ownerPid: deadOwnerPid,
      workerPid: orphanWorker.pid!,
      pollMs: 50,
    });
    try {
      await Promise.race([
        workerExited,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("supervisor did not terminate orphan worker")), 8_000),
        ),
      ]);
      await sup2.exited;
    } finally {
      sup2.stop();
      try {
        orphanWorker.kill("SIGKILL");
      } catch {
        /* already dead */
      }
    }
  }, 15_000);
});

describe("C-2 / A-21: file-lock.ts Rust PID compatibility & fail-closed access errors", () => {
  test("parseHolder recognizes both TS ({pid}\\n{token}\\n) and Rust ({pid}\\n) lockfiles", () => {
    expect(parseHolder("12345\nabcdef0123456789\n")).toEqual({
      pid: 12345,
      token: "abcdef0123456789",
      format: "ts",
    });
    expect(parseHolder("12345\n")).toEqual({
      pid: 12345,
      format: "rust",
    });
    expect(parseHolder("12345\r\n")).toEqual({
      pid: 12345,
      format: "rust",
    });
    expect(parseHolder("")).toBeUndefined();
    expect(parseHolder("not-a-pid\n")).toBeUndefined();
  });

  test("never steals or unlinks a live single-line Rust PID lockfile", async () => {
    const dir = makeTemp("hz-w3-rustlock-");
    const lockPath = path.join(dir, "events.jsonl.lock");
    const rustContent = `${process.pid}\n`;
    writeFileSync(lockPath, rustContent, "utf8");
    // Backdate mtime past emptyGraceMs to prove it is NOT treated as empty/corrupt.
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(lockPath, oldTime, oldTime);

    expect(() => acquireLockSync(lockPath, { timeoutMs: 80, pollMs: 10 })).toThrow(LockTimeoutError);
    await expect(acquireLock(lockPath, { timeoutMs: 80, pollMs: 10 })).rejects.toThrow(LockTimeoutError);

    // Rust lockfile must remain untouched on disk.
    expect(existsSync(lockPath)).toBe(true);
    expect(readFileSync(lockPath, "utf8")).toBe(rustContent);
  });

  test("reclaims a Rust PID lockfile only when holder PID is confirmed dead (ESRCH)", () => {
    const dir = makeTemp("hz-w3-rustdead-");
    const lockPath = path.join(dir, "events.jsonl.lock");
    writeFileSync(lockPath, "999998\n", "utf8");

    const release = acquireLockSync(lockPath, {
      timeoutMs: 500,
      isAlive: () => false,
    });
    try {
      const content = readFileSync(lockPath, "utf8");
      const holder = parseHolder(content);
      expect(holder?.format).toBe("ts");
      expect(holder?.pid).toBe(process.pid);
    } finally {
      release();
    }
    expect(existsSync(lockPath)).toBe(false);
  });

  test("immediately reclaims a released Rust lockfile sentinel (0\\n) without waiting emptyGraceMs", () => {
    const dir = makeTemp("hz-w3-rustreleased-");
    const lockPath = path.join(dir, "receipts.jsonl.lock");
    writeFileSync(lockPath, "0\n", "utf8");

    const release = acquireLockSync(lockPath, {
      timeoutMs: 250,
      emptyGraceMs: 5_000,
    });
    try {
      const content = readFileSync(lockPath, "utf8");
      const holder = parseHolder(content);
      expect(holder?.format).toBe("ts");
      expect(holder?.pid).toBe(process.pid);
    } finally {
      release();
    }
    expect(existsSync(lockPath)).toBe(false);
  });

  test("fails closed with LockAccessError instead of running unlocked when lock cannot be created", () => {
    const dir = makeTemp("hz-w3-lockfail-");
    // Create a regular file where a parent directory would need to be -> mkdirSync fails (EEXIST/ENOTDIR).
    const blockingFile = path.join(dir, "not-a-dir");
    writeFileSync(blockingFile, "block", "utf8");
    const impossibleLock = path.join(blockingFile, "child.lock");

    let ranCriticalSection = false;
    expect(() =>
      withFileLockSync(impossibleLock, () => {
        ranCriticalSection = true;
      }),
    ).toThrow(LockAccessError);
    expect(ranCriticalSection).toBe(false);
  });
});

describe("C-2 / A-25: kernel-local.ts fail-closed readReceipts & bounded chunked reading", () => {
  test("readReceipts and issueReceipt fail closed on corrupt JSONL lines", async () => {
    const stateDir = makeTemp("hz-w3-receipts-corrupt-");
    const local = new LocalKernel({ stateDir, policy: [] });
    const r1 = await local.issueReceipt({
      action: "tool.execute",
      tool: "read",
      argsDigest: "a".repeat(64),
      resultDigest: "b".repeat(64),
    });
    const receiptsFile = path.join(stateDir, "receipts.jsonl");
    writeFileSync(receiptsFile, `${JSON.stringify(r1)}\n{corrupt receipt line\n`, "utf8");

    await expect(local.readReceipts()).rejects.toThrow(
      /HZ_PRECONDITION_FAILED: receipt log .* is corrupt at line 2/,
    );
    await expect(
      local.issueReceipt({
        action: "tool.execute",
        tool: "read",
        argsDigest: "c".repeat(64),
        resultDigest: "d".repeat(64),
      }),
    ).rejects.toThrow(/HZ_PRECONDITION_FAILED: receipt log .* is corrupt at line 2/);
    await local.close();
  });

  test("readReceipts and readEvents stop reading/parsing at limit without touching trailing corrupt chunks", async () => {
    const stateDir = makeTemp("hz-w3-chunked-");
    const local = new LocalKernel({ stateDir, policy: [] });
    const r1 = await local.issueReceipt({
      action: "tool.execute",
      tool: "read",
      argsDigest: "a".repeat(64),
      resultDigest: "b".repeat(64),
    });
    const r2 = await local.issueReceipt({
      action: "tool.execute",
      tool: "read",
      argsDigest: "c".repeat(64),
      resultDigest: "d".repeat(64),
    });
    const receiptsFile = path.join(stateDir, "receipts.jsonl");
    // Pad > 64 KiB of corrupt trailing garbage beyond line 2.
    writeFileSync(
      receiptsFile,
      `${JSON.stringify(r1)}\n${JSON.stringify(r2)}\n{corrupt ${"x".repeat(70_000)}\n`,
      "utf8",
    );

    const bounded = await local.readReceipts({ limit: 2 });
    expect(bounded.map((r) => r.seq)).toEqual([1, 2]);
    expect(await local.readReceipts({ limit: 0 })).toEqual([]);
    await expect(local.readReceipts({ limit: 3 })).rejects.toThrow(
      /HZ_PRECONDITION_FAILED: receipt log .* is corrupt at line 3/,
    );
    await local.close();
  });
});

describe("C-3 / A-20: worktree shell injection hardening, empty lock grace, and lease wiring", () => {
  test("validateWorktreeName enforces strict allowlist and rejects shell metacharacters", () => {
    expect(validateWorktreeName("slot-1")).toBeUndefined();
    expect(validateWorktreeName("bon_2.rc1")).toBeUndefined();

    const badNames = [
      "",
      "   ",
      " slot1",
      "slot1 ",
      "slot 1",
      "-leading",
      ".hidden",
      "..",
      "a..b",
      "a/b",
      "a\\b",
      "a&calc",
      "a|calc",
      "a^calc",
      "%COMSPEC%",
      "a;rm",
      "$(id)",
      "`id`",
      'a"b',
      "a'b",
      "a!var!",
    ];
    for (const bad of badNames) {
      expect(validateWorktreeName(bad)).toBeDefined();
    }
  });

  test("worktreeShellQuote & worktree commands use Windows-safe quoting and safe git config flags", () => {
    expect(worktreeShellQuote("C:\\Users\\Alice\\repo-slot1", "win32")).toBe(
      '"C:\\Users\\Alice\\repo-slot1"',
    );
    expect(() => worktreeShellQuote("C:\\Users\\%TEMP%\\repo", "win32")).toThrow(/unsafe Windows shell/);
    expect(() => worktreeShellQuote("C:\\Users\\a!b\\repo", "win32")).toThrow(/unsafe Windows shell/);
    expect(() => worktreeShellQuote("C:\\Users\\a&calc\\repo", "win32")).toThrow(/unsafe Windows shell/);

    expect(safeGitConfigArgs("win32")).toEqual(["-c", "core.fsmonitor=false", "-c", "core.hooksPath=NUL"]);
    expect(safeGitConfigArgs("linux")).toEqual([
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=/dev/null",
    ]);

    const addWin = worktreeAddCommand("C:\\repo", "slot1", "win32");
    expect(addWin).toContain("git -c core.fsmonitor=false -c core.hooksPath=NUL worktree add ");
    expect(addWin).toContain('-b "hz/slot1"');

    const remLinux = worktreeRemoveCommand("/tmp/repo-slot1", "linux");
    expect(remLinux).toContain("git -c core.fsmonitor=false -c core.hooksPath=/dev/null worktree remove ");

    const resetWin = worktreeResetCommand("C:\\repo-slot1", "win32");
    expect(resetWin).toContain("git -c core.fsmonitor=false -c core.hooksPath=NUL -C ");
  });

  test("isWorktreeLeased avoids empty-file deadlock after emptyGraceMs", () => {
    const base = makeTemp("hz-w3-emptylock-");
    const wt = path.join(base, "repo-slot1");
    mkdirSync(wt, { recursive: true });
    const lockFile = worktreeLockPath(wt);
    writeFileSync(lockFile, "", "utf8");

    // Fresh empty lockfile within grace window is treated as active.
    expect(isWorktreeLeased(wt, 2_000)).toBe(true);
    expect(existsSync(lockFile)).toBe(true);

    // Backdated empty lockfile past grace window is cleaned up as crashed/stale.
    const staleDate = new Date(Date.now() - 5_000);
    utimesSync(lockFile, staleDate, staleDate);
    expect(isWorktreeLeased(wt, 2_000)).toBe(false);
    expect(existsSync(lockFile)).toBe(false);
  });

  test("best-of-n-worktree wires acquireWorktreeLease / releaseWorktreeLease in try/finally", async () => {
    const base = makeTemp("hz-w3-bonlease-");
    const repo = path.join(base, "repo");
    const wt = worktreeSiblingPath(repo, "bon-1");
    mkdirSync(repo, { recursive: true });
    mkdirSync(wt, { recursive: true });

    let leasedDuringShell = false;
    const shell: BestOfNWorktreeShell = async () => {
      leasedDuringShell = isWorktreeLeased(wt);
      return { ok: true, output: "" };
    };
    const slot: BestOfNWorktreeSlot = {
      slot: 0,
      name: "bon-1",
      path: wt,
      decision: { kind: "reuse", dest: wt, branch: "hz/bon-1", name: "bon-1" },
    };

    const prepared = await prepareBestOfNWorktreeSlots(repo, [slot], { shell, resetOnReuse: true });
    expect(prepared[0]?.decision.kind).toBe("reuse");
    expect(leasedDuringShell).toBe(true);
    expect(isWorktreeLeased(wt)).toBe(false);

    // Refuses slot if already leased by another holder.
    const externalLease = acquireWorktreeLease(wt);
    try {
      const refused = await prepareBestOfNWorktreeSlots(repo, [slot], { shell, resetOnReuse: true });
      expect(refused[0]?.decision.kind).toBe("refuse");
    } finally {
      externalLease.release();
    }

    // withBestOfNWorktreeLease releases even when callback throws.
    await expect(
      withBestOfNWorktreeLease(wt, async () => {
        expect(isWorktreeLeased(wt)).toBe(true);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(isWorktreeLeased(wt)).toBe(false);
  });
});
