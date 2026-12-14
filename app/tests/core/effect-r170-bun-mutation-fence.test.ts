/**
 * P0-3 reduced Bun write/edit workspace fence — not full R170.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { EventTypes } from "../../src/contracts";
import {
  BUN_MUTATION_R170_LOCK_TARGET,
  effectR170BunMutationFenceEnabled,
  effectR170BunMutationLockPath,
  formatEffectR170BunFenceLockTimeout,
  withEffectR170BunMutationFence,
  withEffectR170BunMutationFenceSync,
  workspaceRootFromStatePath,
} from "../../src/core/effect-r170-bun-mutation-fence";
import { acquireLockSync, LockTimeoutError, targetLockPath } from "../../src/core/file-lock";
import { LocalKernel } from "../../src/core/kernel";
import { recordCheckpoint } from "../../src/core/checkpoints";
import { upsertSavedAllowsSql } from "../../src/core/saved-allows-sql";
import { SessionStore } from "../../src/core/session";
import { recordChange } from "../../src/tools/change-journal";
import { writeTool } from "../../src/tools/write";
import { restoreEnv, seedFor, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const WORKER = path.join(import.meta.dir, "fixtures", "r170-bun-fence-worker.ts");

const roots: string[] = [];
function workspaceRoot(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "hz-r170-bun-fence-"));
  roots.push(dir);
  mkdirSync(path.join(dir, ".hz", "state"), { recursive: true });
  return dir;
}
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

describe("effect-r170-bun-mutation-fence — state path workspace recovery", () => {
  test("workspaceRootFromStatePath finds .hz and legacy .hzcode roots", () => {
    const ws = path.join(path.parse(process.cwd()).root, "tmp", "proj");
    expect(workspaceRootFromStatePath(path.join(ws, ".hz", "state", "repo-map", "index.json"))).toBe(ws);
    expect(workspaceRootFromStatePath(path.join(ws, ".hzcode", "repo-map", "index.json"))).toBe(ws);
    expect(workspaceRootFromStatePath(path.join(path.parse(process.cwd()).root, "tmp", "not-state", "file.json"))).toBeUndefined();
  });
});

describe("effect-r170-bun-mutation-fence — enablement", () => {
  let snap: EnvSnapshot;
  afterAll(() => restoreEnv(snap));

  test("off when spine and explicit flag are unset", () => {
    snap = snapshotEnv();
    setEnv({ HZ_EFFECT_R170_BUN: undefined, HZ_EFFECT_HOST_KERNEL: "0" });
    expect(effectR170BunMutationFenceEnabled()).toBe(false);
  });

  test("on for HZ_EFFECT_R170_BUN=1", () => {
    setEnv({ HZ_EFFECT_R170_BUN: "1", HZ_EFFECT_HOST_KERNEL: "0" });
    expect(effectR170BunMutationFenceEnabled()).toBe(true);
  });

  test("on when EffectHost kernel spine active", () => {
    setEnv({ HZ_EFFECT_R170_BUN: undefined, HZ_EFFECT_HOST_KERNEL: "default" });
    expect(effectR170BunMutationFenceEnabled()).toBe(true);
  });

  test("explicit HZ_EFFECT_R170_BUN=0 disables even if spine on", () => {
    setEnv({ HZ_EFFECT_R170_BUN: "0", HZ_EFFECT_HOST_KERNEL: "require" });
    expect(effectR170BunMutationFenceEnabled()).toBe(false);
  });
});

describe("effect-r170-bun-mutation-fence — lock path and acquire/release", () => {
  test("uses workspace state locks dir with stable target key", () => {
    const ws = workspaceRoot();
    const lock = effectR170BunMutationLockPath(ws);
    expect(lock).toBe(targetLockPath(ws, BUN_MUTATION_R170_LOCK_TARGET));
    expect(lock).toContain(`${path.sep}locks${path.sep}`);
  });

  test("withEffectR170BunMutationFence is no-op when disabled", async () => {
    const ws = workspaceRoot();
    const snap = snapshotEnv();
    setEnv({ HZ_EFFECT_R170_BUN: undefined, HZ_EFFECT_HOST_KERNEL: "0" });
    let ran = false;
    await withEffectR170BunMutationFence(ws, async () => {
      ran = true;
    });
    expect(ran).toBe(true);
    expect(existsSync(effectR170BunMutationLockPath(ws))).toBe(false);
    restoreEnv(snap);
  });

  test("acquires and releases workspace lock when enabled", async () => {
    const ws = workspaceRoot();
    const snap = snapshotEnv();
    setEnv({ HZ_EFFECT_R170_BUN: "1", HZ_EFFECT_HOST_KERNEL: "0" });
    const lock = effectR170BunMutationLockPath(ws);
    await withEffectR170BunMutationFence(ws, async () => {
      expect(existsSync(lock)).toBe(true);
    });
    expect(existsSync(lock)).toBe(false);
    restoreEnv(snap);
  });

  test("sync fence acquires and releases when enabled", () => {
    const ws = workspaceRoot();
    const snap = snapshotEnv();
    setEnv({ HZ_EFFECT_R170_BUN: "1", HZ_EFFECT_HOST_KERNEL: "0" });
    const lock = effectR170BunMutationLockPath(ws);
    withEffectR170BunMutationFenceSync(ws, () => {
      expect(existsSync(lock)).toBe(true);
    });
    expect(existsSync(lock)).toBe(false);
    restoreEnv(snap);
  });

  test("same-process nesting does not deadlock against own fence", async () => {
    const ws = workspaceRoot();
    const snap = snapshotEnv();
    setEnv({ HZ_EFFECT_R170_BUN: "1", HZ_EFFECT_HOST_KERNEL: "0", HZ_EFFECT_R170_BUN_TIMEOUT_MS: "200" });
    let nested = false;
    await withEffectR170BunMutationFence(ws, async () => {
      withEffectR170BunMutationFenceSync(ws, () => {
        nested = true;
      });
    });
    expect(nested).toBe(true);
    restoreEnv(snap);
  });

  test("sibling async tasks still contend (ALS is not process-global skip)", async () => {
    const ws = workspaceRoot();
    const snap = snapshotEnv();
    setEnv({ HZ_EFFECT_R170_BUN: "1", HZ_EFFECT_HOST_KERNEL: "0", HZ_EFFECT_R170_BUN_TIMEOUT_MS: "80" });
    let holderStarted = false;
    const holder = withEffectR170BunMutationFence(ws, async () => {
      holderStarted = true;
      await Bun.sleep(250);
    });
    const deadline = Date.now() + 2_000;
    while (!holderStarted && Date.now() < deadline) await Bun.sleep(5);
    expect(holderStarted).toBe(true);
    let err: unknown;
    try {
      await withEffectR170BunMutationFence(ws, async () => undefined);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).toContain("HZ_PRECONDITION_FAILED: bun-mutation-r170 fence");
    await holder;
    restoreEnv(snap);
  });

  test("change-journal recordChange ambient-refused under EffectHost-on (1193 precedence over fence)", () => {
    const ws = workspaceRoot();
    const snap = snapshotEnv();
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_R170_BUN: undefined });
    const target = path.join(ws, "note.txt");
    writeFileSync(target, "v1", "utf8");
    const lock = effectR170BunMutationLockPath(ws);
    const release = acquireLockSync(lock);
    setEnv({ HZ_EFFECT_R170_BUN_TIMEOUT_MS: "80" });
    let err: unknown;
    try {
      recordChange("sess-r170-journal", {
        at: Date.now(),
        path: target,
        rel: "note.txt",
        before: "v1",
        afterSha256: "a".repeat(64),
        tool: "write",
        workspace: ws,
      });
    } catch (e) {
      err = e;
    } finally {
      release();
    }
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).toContain("ambient Bun write blocked under EffectHost");
    restoreEnv(snap);
  });

  test("saved-allows upsert ambient-refused under EffectHost-on (1193 precedence over fence)", () => {
    const ws = workspaceRoot();
    const snap = snapshotEnv();
    setEnv({
      HZ_EFFECT_HOST_KERNEL: "default",
      HZ_EFFECT_R170_BUN: undefined,
      HZ_EFFECT_R170_BUN_TIMEOUT_MS: "80",
      HZ_R170_SQLITE_BARRIER: "0",
    });
    const lock = effectR170BunMutationLockPath(ws);
    const release = acquireLockSync(lock);
    let err: unknown;
    try {
      upsertSavedAllowsSql(
        ws,
        [{ kind: "fs.write", target: path.join(ws, "x.txt"), savedAt: new Date().toISOString() }],
        32,
      );
    } catch (e) {
      err = e;
    } finally {
      release();
    }
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).toContain("ambient Bun write blocked under EffectHost");
    restoreEnv(snap);
  });

  test("checkpoints recordCheckpoint ambient-refused under EffectHost-on (1190 precedence + rethrow, ruling 1346)", () => {
    const ws = workspaceRoot();
    const snap = snapshotEnv();
    setEnv({
      HZ_EFFECT_HOST_KERNEL: "default",
      HZ_EFFECT_R170_BUN: undefined,
      HZ_EFFECT_R170_BUN_TIMEOUT_MS: "80",
    });
    const lock = effectR170BunMutationLockPath(ws);
    const release = acquireLockSync(lock);
    let err: unknown;
    try {
      recordCheckpoint(ws, "sess-cp", 0, ["entry-1"], { label: "t" });
    } catch (e) {
      err = e;
    } finally {
      release();
    }
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).toContain("ambient Bun write blocked under EffectHost");
    restoreEnv(snap);
  });

  test("SessionStore appendMessage holds Bun fence under EffectHost-on", () => {
    const ws = workspaceRoot();
    const snap = snapshotEnv();
    setEnv({
      HZ_EFFECT_HOST_KERNEL: "default",
      HZ_EFFECT_R170_BUN: undefined,
      HZ_EFFECT_R170_BUN_TIMEOUT_MS: "80",
    });
    const store = new SessionStore(ws);
    const sess = store.createSession("fence-append");
    const lock = effectR170BunMutationLockPath(ws);
    const release = acquireLockSync(lock);
    let err: unknown;
    try {
      store.appendMessage(sess.id, { role: "user", content: "hi" });
    } catch (e) {
      err = e;
    } finally {
      release();
      try {
        store.close();
      } catch {
        /* already closed */
      }
    }
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).toContain("HZ_PRECONDITION_FAILED: bun-mutation-r170 fence");
    restoreEnv(snap);
  });

  test("SessionStore createSession/touchSession hold Bun fence under EffectHost-on", () => {
    const ws = workspaceRoot();
    const snap = snapshotEnv();
    setEnv({
      HZ_EFFECT_HOST_KERNEL: "default",
      HZ_EFFECT_R170_BUN: undefined,
      HZ_EFFECT_R170_BUN_TIMEOUT_MS: "80",
    });
    const store = new SessionStore(ws);
    const lock = effectR170BunMutationLockPath(ws);
    const release = acquireLockSync(lock);
    let createErr: unknown;
    let touchErr: unknown;
    try {
      try {
        store.createSession("fence-create");
      } catch (e) {
        createErr = e;
      }
      try {
        store.touchSession("missing-id");
      } catch (e) {
        touchErr = e;
      }
    } finally {
      release();
      try {
        store.close();
      } catch {
        /* already closed */
      }
    }
    expect(createErr).toBeInstanceOf(Error);
    expect(String(createErr)).toContain("HZ_PRECONDITION_FAILED: bun-mutation-r170 fence");
    expect(touchErr).toBeInstanceOf(Error);
    expect(String(touchErr)).toContain("HZ_PRECONDITION_FAILED: bun-mutation-r170 fence");
    restoreEnv(snap);
  });

  test("timeout fails closed with HZ_PRECONDITION_FAILED", async () => {
    const ws = workspaceRoot();
    const snap = snapshotEnv();
    setEnv({
      HZ_EFFECT_R170_BUN: "1",
      HZ_EFFECT_HOST_KERNEL: "0",
      HZ_EFFECT_R170_BUN_TIMEOUT_MS: "80",
    });
    const lock = effectR170BunMutationLockPath(ws);
    const release = acquireLockSync(lock);
    let err: unknown;
    try {
      await withEffectR170BunMutationFence(ws, async () => undefined);
    } catch (e) {
      err = e;
    } finally {
      release();
    }
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).toContain("HZ_PRECONDITION_FAILED: bun-mutation-r170 fence");
    expect(String(err)).toContain("MCP/hooks barrier OPEN");
    restoreEnv(snap);
  });

  test("formatEffectR170BunFenceLockTimeout names holder", () => {
    const msg = formatEffectR170BunFenceLockTimeout(
      new LockTimeoutError("/tmp/x.lock", 4242, 80),
    );
    expect(msg).toContain("4242");
    expect(msg).toContain("HZ_PRECONDITION_FAILED");
  });
});

describe("effect-r170-bun-mutation-fence — write tool serialization", () => {
  // Ruling 1193: ambient journal append is refused under EffectHost-on
  // (OwnerLog route OPEN), so the write tool fails closed instead of
  // nesting. Fence-nesting itself is covered by the lock tests above.
  test("write under EffectHost-on fails closed (1193 ambient journal refusal)", async () => {
    const ws = workspaceRoot();
    const snap = snapshotEnv();
    setEnv({
      HZ_EFFECT_HOST_KERNEL: "default",
      HZ_EFFECT_R170_BUN: undefined,
      HZ_EFFECT_R170_BUN_TIMEOUT_MS: "500",
    });
    const target = path.join(ws, "nested-write.txt");
    const ctx = {
      cwd: ws,
      workspace: ws,
      sessionId: "nest-sess",
      signal: new AbortController().signal,
      guard: async () => ({ decision: "allow" as const }),
      approve: async () => true,
      receipt: async () => ({}) as never,
    };
    const result = await writeTool.execute({ path: target, content: "hello\n", force: true }, ctx as never);
    expect(result.ok).toBe(false);
    expect(String(result.error ?? result.output ?? "")).toContain("ambient Bun write blocked under EffectHost");
    restoreEnv(snap);
  });

  test("LocalKernel appendEvent fails closed when Bun fence held (1079 head+chain)", async () => {
    const ws = workspaceRoot();
    const snap = snapshotEnv();
    setEnv({
      HZ_EFFECT_HOST_KERNEL: "default",
      HZ_EFFECT_R170_BUN: undefined,
      HZ_EFFECT_R170_BUN_TIMEOUT_MS: "80",
    });
    const stateDir = path.join(ws, ".hzcode", "kernel");
    mkdirSync(stateDir, { recursive: true });
    const kernel = new LocalKernel({ stateDir });
    const lock = effectR170BunMutationLockPath(ws);
    const release = acquireLockSync(lock);
    let err: unknown;
    try {
      await kernel.appendEvent(
        "fence-1079",
        seedFor("fence-1079", EventTypes.sessionStart, { n: 1 }, "fence-1079-1"),
      );
    } catch (e) {
      err = e;
    } finally {
      release();
    }
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).toContain("HZ_PRECONDITION_FAILED: bun-mutation-r170 fence");
    restoreEnv(snap);
  });

  test("two processes cannot interleave write when fence held", async () => {
    const ws = workspaceRoot();
    const snap = snapshotEnv();
    setEnv({ HZ_EFFECT_R170_BUN: "1", HZ_EFFECT_HOST_KERNEL: "0", HZ_EFFECT_R170_BUN_TIMEOUT_MS: "150" });
    const target = path.join(ws, "contended.txt");
    writeFileSync(target, "seed\n");

    const holder = Bun.spawn(["bun", WORKER, "hold", ws, "800"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const heldMarker = path.join(ws, ".fence-held");
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (existsSync(heldMarker)) break;
      await Bun.sleep(25);
    }
    expect(existsSync(heldMarker)).toBe(true);

    const ctx = {
      cwd: ws,
      workspace: ws,
      sessionId: "parent",
      signal: new AbortController().signal,
      guard: async () => ({ decision: "allow" as const }),
      approve: async () => true,
      receipt: async () => ({}) as never,
    };
    const result = await writeTool.execute({ path: target, content: "parent\n", force: true }, ctx as never);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("bun-mutation-r170 fence");

    const childOut = await new Response(holder.stdout).text();
    await holder.exited;
    expect(childOut).toContain('"ok":true');
    expect(readFileSync(target, "utf8")).toBe("seed\n");

    restoreEnv(snap);
  });
});