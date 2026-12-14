/**
 * eval-kernel-route.test.ts — kernel-routed eval metrics/approval JSON
 * writes under EffectHost-on (ruling 1375; closes the 1197 OPEN).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import { writeEvalJsonGuarded } from "../../src/eval-run";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeEval = hasRustKernel ? describe : describe.skip;

describeEval("eval kernel route (ruling 1375)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-eval-kr-"));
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

  test("guarded JSON lands and parses", async () => {
    expect(await startKernel()).toBe("trusted");
    const file = path.join(workspace, "metrics.json");
    await writeEvalJsonGuarded(kernel!, workspace, file, { totals: { caseCount: 2 } }, "eval metrics-out");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ totals: { caseCount: 2 } });
  }, 60_000);

  test("outside-workspace target refused", async () => {
    expect(await startKernel()).toBe("trusted");
    const outside = path.join(tmpdir(), `hz-eval-out-${Date.now()}.json`);
    await expect(writeEvalJsonGuarded(kernel!, workspace, outside, { x: 1 }, "eval metrics-out")).rejects.toThrow(/outside workspace/);
    expect(existsSync(outside)).toBe(false);
  }, 60_000);

  test("fs.write deny policy refuses guarded write (no file)", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    const file = path.join(workspace, "approval.json");
    await expect(writeEvalJsonGuarded(kernel!, workspace, file, { v: 1 }, "eval --write-approval")).rejects.toThrow();
    expect(existsSync(file)).toBe(false);
  }, 60_000);
});
