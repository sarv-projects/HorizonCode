/**
 * durable-branch-kernel-route.test.ts — kernel-routed durable-todo branch
 * track persist under EffectHost-on (ruling 1386; closes 1186 branch-track
 * OPEN. SQLite todo store remains OPEN pending a kernel sqlite effect.)
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { stateRoot, workspaceStateDir } from "../../src/core/paths";
import {
  clearDurableTodosRouteForTests,
  flushDurableTodosWrites,
  persistLastDurableBranchGuarded,
  readLastDurableBranch,
  recordLastDurableBranch,
  setDurableTodosRoute,
} from "../../src/core/durable-todos";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeBranch = hasRustKernel ? describe : describe.skip;

describeBranch("durable branch-track kernel route (ruling 1386)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-dbranch-kr-"));
    setEnv({
      HZ_KERNEL_BIN: rustKernelPath,
      HZ_EFFECT_HOST_KERNEL: "require",
      HZ_SUPERVISOR_LEASE: "0",
    });
  });

  afterEach(async () => {
    clearDurableTodosRouteForTests();
    await flushDurableTodosWrites().catch(() => undefined);
    await kernel?.close().catch(() => undefined);
    kernel = undefined;
    restoreEnv(envSnap);
    try {
      rmSync(workspace, { recursive: true, force: true });
    } catch {
      /* Windows handles still open; OS reclaims */
    }
  });

  function startKernel(stateDir?: string): Promise<string> {
    kernel = new KernelClient({
      workspace,
      stateDir: stateDir ?? path.join(workspaceStateDir(workspace), "kernel"),
    });
    return kernel.start();
  }

  test("unrouted record skips; guarded persist lands and reads back", async () => {
    await recordLastDurableBranch(workspace, "feat/x");
    expect(readLastDurableBranch(workspace)).toBeUndefined();
    expect(await startKernel()).toBe("trusted");
    await persistLastDurableBranchGuarded(kernel!, workspace, "feat/x");
    expect(readLastDurableBranch(workspace)).toBe("feat/x");
  }, 60_000);

  test("registered route lands admit-gated record via chain", async () => {
    expect(await startKernel()).toBe("trusted");
    setDurableTodosRoute(kernel!, workspace);
    const refused = await recordLastDurableBranch(workspace, "feat/y");
    expect(refused).toBeUndefined();
    await flushDurableTodosWrites();
    expect(readLastDurableBranch(workspace)).toBe("feat/y");
  }, 60_000);

  test("fs.write deny policy refuses guarded persist", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    await expect(persistLastDurableBranchGuarded(kernel!, workspace, "feat/z")).rejects.toThrow();
    expect(readLastDurableBranch(workspace)).toBeUndefined();
    expect(existsSync(path.join(stateRoot(workspace), "durable-todo-branch.json"))).toBe(false);
  }, 60_000);
});
