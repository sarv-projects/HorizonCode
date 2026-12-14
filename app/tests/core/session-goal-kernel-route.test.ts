/**
 * session-goal-kernel-route.test.ts — kernel-routed session goal writes
 * under EffectHost-on (ruling 1367; closes the 1185 OPEN).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import { readSessionGoal, sessionGoalPath, writeSessionGoal, writeSessionGoalGuarded } from "../../src/core/session-goal";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeGoal = hasRustKernel ? describe : describe.skip;

describeGoal("session goal kernel route (ruling 1367)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-goal-kr-"));
    setEnv({
      HZ_KERNEL_BIN: rustKernelPath,
      HZ_EFFECT_HOST_KERNEL: "require",
      HZ_SUPERVISOR_LEASE: "0",
    });
  });

  afterEach(async () => {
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

  test("guarded write lands goal + revision increments", async () => {
    expect(await startKernel()).toBe("trusted");
    const first = await writeSessionGoalGuarded(kernel!, workspace, "s-goal-kr", "ship the thing");
    expect(first.revision).toBe(1);
    expect(first.statement).toBe("ship the thing");
    const file = sessionGoalPath(workspace, "s-goal-kr");
    expect(existsSync(file)).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8")).statement).toBe("ship the thing");
    const second = await writeSessionGoalGuarded(kernel!, workspace, "s-goal-kr", "ship it v2", "achieved");
    expect(second.revision).toBe(2);
    expect(second.goalId).toBe(first.goalId);
    expect(readSessionGoal(workspace, "s-goal-kr")?.statement).toBe("ship it v2");
    // Sync path stays refused under EffectHost-on (1185).
    expect(() => writeSessionGoal(workspace, "s-goal-kr", "nope")).toThrow(/ambient Bun write blocked/);
  }, 60_000);

  test("guarded write refuses on fs.write deny policy (no file)", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    await expect(writeSessionGoalGuarded(kernel!, workspace, "s-goal-deny", "x")).rejects.toThrow();
    expect(existsSync(sessionGoalPath(workspace, "s-goal-deny"))).toBe(false);
  }, 60_000);
});
