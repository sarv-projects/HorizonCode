/**
 * checkpoints-kernel-route.test.ts — kernel-routed checkpoint appends
 * under EffectHost-on (ruling 1361; closes the 1190 OwnerLog-route OPEN).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  __resetCheckpointsForTests,
  listCheckpoints,
  recordCheckpointGuarded,
  recordCheckpointKernelRoute,
} from "../../src/core/checkpoints";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeCkpt = hasRustKernel ? describe : describe.skip;

describeCkpt("checkpoint kernel route (ruling 1361)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    __resetCheckpointsForTests();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-ckpt-kr-"));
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
    __resetCheckpointsForTests();
    try {
      rmSync(workspace, { recursive: true, force: true });
    } catch {
      /* Windows handles still open; OS reclaims */
    }
  });

  function startKernel(): Promise<string> {
    kernel = new KernelClient({
      workspace,
      stateDir: path.join(workspaceStateDir(workspace), "kernel"),
    });
    return kernel.start();
  }

  test("recordCheckpointKernelRoute lands durable checkpoint under EffectHost-on", async () => {
    expect(await startKernel()).toBe("trusted");
    const record = await recordCheckpointKernelRoute(kernel!, workspace, "s-ckpt-kr", 3, ["entry-1"], {
      label: "turn-1",
    });
    expect(record).toBeDefined();
    const file = path.join(workspaceStateDir(workspace), "checkpoints.jsonl");
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toContain("turn-1");
    __resetCheckpointsForTests();
    const listed = listCheckpoints(workspace);
    expect(listed.checkpoints.some((c) => c.id === record!.id)).toBe(true);
  }, 60_000);

  test("guarded route lands via kernel when supplied; deny skips disk", async () => {
    expect(await startKernel()).toBe("trusted");
    const failures: string[] = [];
    const recorded = await recordCheckpointGuarded(workspace, "s-ckpt-kr2", 0, ["e1"], {
      label: "guarded",
      onAppendFailure: (m) => failures.push(m),
    }, kernel);
    expect(recorded).toBeDefined();
    const file = path.join(workspaceStateDir(workspace), "checkpoints.jsonl");
    expect(existsSync(file)).toBe(true);
    expect(failures).toHaveLength(0);
  }, 60_000);

  test("kernel route refuses on fs.write deny policy", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel()).toBe("trusted");
    const failures: string[] = [];
    const record = await recordCheckpointKernelRoute(kernel!, workspace, "s-ckpt-kr3", 0, ["e1"], {
      onAppendFailure: (m) => failures.push(m),
    });
    expect(record).toBeUndefined();
    expect(failures.length).toBeGreaterThan(0);
    expect(existsSync(path.join(workspaceStateDir(workspace), "checkpoints.jsonl"))).toBe(false);
  }, 60_000);
});
