/**
 * wave2-track4-runtime.test.ts — Wave 2 Track W2-4 (A-06, A-16, A-19, A-20).
 */

import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { FileHandle } from "node:fs/promises";
import { MAX_FILE_BYTES, readFileHandleBounded, readTool } from "../../src/tools/read";
import { recordCodemodeToolReceipt } from "../../src/tools/codemode";
import { runNested } from "../../src/core/subagent";
import { readSessionOwner } from "../../src/core/session-owner";
import { SessionStore } from "../../src/core/session";
import { KernelClient } from "../../src/core/kernel";
import { createScriptedProvider, textTurn } from "../../src/core/providers/scripted";
import {
  acquireWorktreeLease,
  isWorktreeClean,
  isWorktreeLeased,
  releaseWorktreeLease,
  resolveWorktreeAcquire,
  worktreeLockPath,
} from "../../src/core/worktree-pool";
import {
  cleanupBestOfNLoserWorktrees,
  isWithinWorktreePool,
  prepareBestOfNWorktreeSlots,
  type BestOfNWorktreeShell,
} from "../../src/core/best-of-n-worktree";
import type { BestOfNAttempt, BestOfNWorktreeSlot } from "../../src/core/best-of-n";
import { worktreeSiblingPath } from "../../src/core/worktree";
import { mockToolContext } from "../tools/helpers";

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

describe("A-06: read.ts symlink/identity check & bounded chunked read", () => {
  test("readFileHandleBounded reads multi-chunk data up to byteCap", async () => {
    const payload = Buffer.from("A".repeat(100_000), "utf8");
    const fakeFh: Pick<FileHandle, "read"> = {
      async read<T extends NodeJS.ArrayBufferView>(
        buffer: T,
        offset?: number | null,
        length?: number | null,
        position?: number | null,
      ) {
        const buf = buffer as unknown as Buffer;
        const off = offset ?? 0;
        const len = length ?? buf.length - off;
        const pos = position ?? 0;
        if (pos >= payload.length) return { bytesRead: 0, buffer };
        const n = Math.min(len, payload.length - pos);
        payload.copy(buf, off, pos, pos + n);
        return { bytesRead: n, buffer };
      },
    };
    const res = await readFileHandleBounded(fakeFh, 100_000, "multi.txt");
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.buf.length).toBe(100_000);
      expect(res.buf.equals(payload)).toBe(true);
    }
  });

  test("readFileHandleBounded fails closed when a growing file exceeds byteCap", async () => {
    let totalBytesRequested = 0;
    const cap = 1024;
    // Simulates an unbounded growing file that always returns bytes.
    const growingFh: Pick<FileHandle, "read"> = {
      async read<T extends NodeJS.ArrayBufferView>(
        buffer: T,
        offset?: number | null,
        length?: number | null,
      ) {
        const buf = buffer as unknown as Buffer;
        const off = offset ?? 0;
        const len = length ?? buf.length - off;
        buf.fill(0x61, off, off + len);
        totalBytesRequested += len;
        return { bytesRead: len, buffer };
      },
    };
    const res = await readFileHandleBounded(growingFh, cap, "growing.log");
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain("file too large to read safely");
      expect(res.error).toContain(String(cap));
    }
    // Strictly capped at byteCap + 1 bytes read.
    expect(totalBytesRequested).toBe(cap + 1);
  });

  test("readTool reads normal file and refuses oversized file", async () => {
    const ws = makeTemp("hz-a06-");
    const okPath = path.join(ws, "hello.txt");
    writeFileSync(okPath, "line1\nline2\n", "utf8");
    const okRes = await readTool.execute({ path: "hello.txt" }, mockToolContext({ cwd: ws }));
    expect(okRes.ok).toBe(true);
    expect(okRes.output).toContain("line1");
    expect(okRes.output).toContain("line2");

    const bigPath = path.join(ws, "huge.txt");
    writeFileSync(bigPath, "", "utf8");
    truncateSync(bigPath, MAX_FILE_BYTES + 1024);
    const bigRes = await readTool.execute({ path: "huge.txt" }, mockToolContext({ cwd: ws }));
    expect(bigRes.ok).toBe(false);
    expect(bigRes.error).toContain("file too large to read safely");
  });
});

describe("A-16: codemode.ts fails closed on ctx.receipt() error in any mode", () => {
  test("recordCodemodeToolReceipt succeeds when receipt resolves", async () => {
    let called = 0;
    const res = await recordCodemodeToolReceipt(
      {
        receipt: async () => {
          called += 1;
        },
      },
      {
        action: "tool.execute",
        tool: "read",
        argsDigest: "a".repeat(64),
        resultDigest: "b".repeat(64),
      },
    );
    expect(called).toBe(1);
    expect(res).toEqual({ ok: true });
  });

  test("recordCodemodeToolReceipt returns HZ_RECEIPT_FAILED when receipt throws in ambient/untrusted mode", async () => {
    const res = await recordCodemodeToolReceipt(
      {
        receipt: async () => {
          throw new Error("receipt store offline");
        },
      },
      {
        action: "tool.execute",
        tool: "read",
        argsDigest: "a".repeat(64),
        resultDigest: "b".repeat(64),
      },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toBe("HZ_RECEIPT_FAILED: receipt store offline");
    }
  });
});

describe("A-19: subagent.ts acquires and releases SessionOwnerLease for child session", () => {
  test("runNested holds SessionOwnerLease during execution and releases it in finally", async () => {
    const ws = makeTemp("hz-a19-");
    const store = new SessionStore(ws);
    const kernel = new KernelClient({ workspace: ws });
    let childSessionId = "";
    let ownerDuringRun: ReturnType<typeof readSessionOwner> = null;
    try {
      const res = await runNested({
        workspace: ws,
        task: "report status",
        model: "mock-model",
        provider: createScriptedProvider([textTurn("all good")]),
        kernel,
        store,
        signal: new AbortController().signal,
        onEvent: (ev) => {
          if (ev.type === "subagent.start") {
            childSessionId = ev.agentId;
            ownerDuringRun = readSessionOwner(store, childSessionId);
          }
        },
      });
      expect(res.ok).toBe(true);
      expect(res.output).toContain("all good");
      expect(childSessionId).not.toBe("");
      // Lease was actively held while the child session ran.
      expect(ownerDuringRun).not.toBeNull();
      expect(ownerDuringRun?.sessionId).toBe(childSessionId);
      expect(ownerDuringRun?.pid).toBe(process.pid);
      // Lease is released after runNested returns.
      expect(readSessionOwner(store, childSessionId)).toBeNull();
    } finally {
      store.close();
      await kernel.close().catch(() => undefined);
    }
  }, 30_000);

  test("runNested releases SessionOwnerLease even when aborted", async () => {
    const ws = makeTemp("hz-a19-abort-");
    const store = new SessionStore(ws);
    const kernel = new KernelClient({ workspace: ws });
    const ac = new AbortController();
    ac.abort();
    let childSessionId = "";
    try {
      const res = await runNested({
        workspace: ws,
        task: "will abort",
        model: "mock-model",
        provider: createScriptedProvider([textTurn("never")]),
        kernel,
        store,
        signal: ac.signal,
        onEvent: (ev) => {
          if (ev.type === "subagent.start") childSessionId = ev.agentId;
        },
      });
      expect(res.ok).toBe(false);
      expect(childSessionId).not.toBe("");
      expect(readSessionOwner(store, childSessionId)).toBeNull();
    } finally {
      store.close();
      await kernel.close().catch(() => undefined);
    }
  }, 30_000);
});

describe("A-20: worktree-pool leases & cleanliness + best-of-n-worktree path containment & sandboxMode", () => {
  test("worktree lease prevents reuse via in-process Set and .hz-worktree.lock file", () => {
    const base = makeTemp("hz-a20-lease-");
    const repo = path.join(base, "repo");
    const wt = worktreeSiblingPath(repo, "slot1");
    mkdirSync(repo, { recursive: true });
    mkdirSync(wt, { recursive: true });
    const porcelain = [
      `worktree ${repo}`,
      `HEAD abc`,
      `branch refs/heads/main`,
      ``,
      `worktree ${wt}`,
      `HEAD def`,
      `branch refs/heads/hz/slot1`,
    ].join("\n");

    const lease = acquireWorktreeLease(wt);
    try {
      expect(isWorktreeLeased(wt)).toBe(true);
      expect(existsSync(lease.lockPath)).toBe(true);
      expect(() => acquireWorktreeLease(wt)).toThrow(/already leased/);

      const refused = resolveWorktreeAcquire(repo, "slot1", {
        porcelain,
        isClean: () => true,
      });
      expect(refused.kind).toBe("refuse");
      if (refused.kind === "refuse") {
        expect(refused.reason).toContain("leased");
      }
    } finally {
      lease.release();
    }

    expect(isWorktreeLeased(wt)).toBe(false);
    expect(existsSync(worktreeLockPath(wt))).toBe(false);

    const allowed = resolveWorktreeAcquire(repo, "slot1", {
      porcelain,
      isClean: () => true,
    });
    expect(allowed.kind).toBe("reuse");
  });

  test("real git worktree cleanliness check refuses dirty worktree and allows clean worktree", () => {
    const base = makeTemp("hz-a20-git-");
    const repo = path.join(base, "myrepo");
    mkdirSync(repo, { recursive: true });

    const runGit = (args: string[], cwd = repo) => {
      const r = spawnSync("git", args, { cwd, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
      return r.stdout ?? "";
    };

    runGit(["init", "-b", "main"]);
    runGit(["config", "user.email", "test@example.com"]);
    runGit(["config", "user.name", "Test"]);
    writeFileSync(path.join(repo, "README.md"), "hello\n", "utf8");
    runGit(["add", "README.md"]);
    runGit(["commit", "-m", "init"]);

    const wt = worktreeSiblingPath(repo, "worker1");
    runGit(["worktree", "add", wt, "-b", "hz/worker1"]);
    const porcelain = runGit(["worktree", "list", "--porcelain"]);

    // Clean worktree can be reused.
    expect(isWorktreeClean(wt).clean).toBe(true);
    const cleanDecision = resolveWorktreeAcquire(repo, "worker1", { porcelain });
    expect(cleanDecision.kind).toBe("reuse");

    // Acquiring lease writes lock in gitdir admin dir (worktree stays git-clean!).
    const lease = acquireWorktreeLease(wt);
    try {
      expect(lease.lockPath).toContain(".hz-worktree.lock");
      expect(isWorktreeClean(wt).clean).toBe(true);
      const leasedDecision = resolveWorktreeAcquire(repo, "worker1", { porcelain });
      expect(leasedDecision.kind).toBe("refuse");
    } finally {
      lease.release();
      releaseWorktreeLease(wt);
    }

    // Dirty worktree (untracked file) must NOT be reused.
    const dirtyFile = path.join(wt, "untracked.tmp");
    writeFileSync(dirtyFile, "dirty\n", "utf8");
    expect(isWorktreeClean(wt).clean).toBe(false);
    const dirtyDecision = resolveWorktreeAcquire(repo, "worker1", { porcelain });
    expect(dirtyDecision.kind).toBe("refuse");
    if (dirtyDecision.kind === "refuse") {
      expect(dirtyDecision.reason).toContain("dirty");
    }

    // Cleanup dirty file -> clean again.
    rmSync(dirtyFile, { force: true });
    expect(isWorktreeClean(wt).clean).toBe(true);
    const cleanAgain = resolveWorktreeAcquire(repo, "worker1", { porcelain });
    expect(cleanAgain.kind).toBe("reuse");
  });

  test("best-of-n-worktree verifies paths are inside pool directory before reset and cleanup", async () => {
    const repo = path.resolve("/tmp/myrepo");
    expect(isWithinWorktreePool(repo, worktreeSiblingPath(repo, "bon-1"))).toBe(true);
    expect(isWithinWorktreePool(repo, repo)).toBe(false);
    expect(isWithinWorktreePool(repo, path.resolve("/tmp/other-dir"))).toBe(false);
    expect(isWithinWorktreePool(repo, path.resolve("/tmp/myrepo/subdir"))).toBe(false);

    const cmds: string[] = [];
    const shell: BestOfNWorktreeShell = async (command) => {
      cmds.push(command);
      return { ok: true, output: "" };
    };

    // Attempt to reset a path outside the pool directory.
    const badSlot: BestOfNWorktreeSlot = {
      slot: 0,
      name: "bon-1",
      path: path.resolve("/tmp/unrelated-target"),
      decision: {
        kind: "reuse",
        dest: path.resolve("/tmp/unrelated-target"),
        branch: "hz/bon-1",
        name: "bon-1",
      },
    };
    const prepared = await prepareBestOfNWorktreeSlots(repo, [badSlot], { shell, resetOnReuse: true });
    expect(prepared[0]?.decision.kind).toBe("refuse");
    expect(cmds.length).toBe(0);

    // Attempt to remove a loser path outside the pool directory.
    const badLoser: BestOfNAttempt = {
      slot: 0,
      worktreeName: "bon-1",
      worktreePath: path.resolve("/tmp/unrelated-target"),
      decision: {
        kind: "add",
        dest: path.resolve("/tmp/unrelated-target"),
        branch: "hz/bon-1",
        name: "bon-1",
        command: "git worktree add ...",
      },
      result: { ok: false, output: "" },
      exitClass: "failed",
    };
    const notes = await cleanupBestOfNLoserWorktrees(
      [badLoser],
      undefined,
      { shell, repoRoot: repo },
      new Map([[0, "add"]]),
    );
    expect(cmds.length).toBe(0);
    expect(notes[0]).toContain("refused loser worktree remove outside pool");
  });

  test("best-of-n-worktree does not escalate to danger-full-access", () => {
    const src = readFileSync(
      path.resolve(import.meta.dir, "../../src/core/best-of-n-worktree.ts"),
      "utf8",
    );
    expect(src).not.toContain('sandboxMode: "danger-full-access"');
    expect(src).toContain('sandboxMode: "workspace-write"');
  });
});
