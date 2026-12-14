/**
 * spill-kernel-route.test.ts — kernel-routed spill writes under
 * EffectHost-on (ruling 1366; closes the 1168 OPEN).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { writeSpillSafelyGuarded } from "../../src/core/loop";
import { writeSpillFile, writeSpillFileGuarded } from "../../src/core/output-budget";
import { workspaceStateDir } from "../../src/core/paths";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeSpill = hasRustKernel ? describe : describe.skip;

describeSpill("spill kernel route (ruling 1366)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-spill-kr-"));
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

  test("guarded spill lands via kernel; sync path still refuses ambient", async () => {
    kernel = new KernelClient({
      workspace,
      stateDir: path.join(workspaceStateDir(workspace), "kernel"),
    });
    expect(await kernel.start()).toBe("trusted");
    const file = path.join(workspaceStateDir(workspace), "spills", "abc.txt");
    await writeSpillFileGuarded(kernel, workspace, { file, contents: "spilled-bytes" });
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("spilled-bytes");
    // Dedup: second guarded write to same path is a no-op success.
    await writeSpillFileGuarded(kernel, workspace, { file, contents: "spilled-bytes" });
    expect(readFileSync(file, "utf8")).toBe("spilled-bytes");
    // Sync writer still refuses under EffectHost-on (1168 contract).
    const other = path.join(workspaceStateDir(workspace), "spills", "other.txt");
    writeSpillFile({ file: other, contents: "nope" });
    expect(existsSync(other)).toBe(false);
  }, 60_000);

  test("loop writeSpillSafelyGuarded refuses non-regular target", async () => {
    kernel = new KernelClient({
      workspace,
      stateDir: path.join(workspaceStateDir(workspace), "kernel"),
    });
    expect(await kernel.start()).toBe("trusted");
    const dirTarget = path.join(workspaceStateDir(workspace), "spills");
    mkdirSync(dirTarget, { recursive: true });
    const refusal = await writeSpillSafelyGuarded(kernel, workspace, dirTarget, "x");
    expect(refusal).toContain("not a regular file");
  }, 60_000);
});
