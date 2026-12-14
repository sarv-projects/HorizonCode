/**
 * auto-dream-kernel-route.test.ts — kernel-routed auto-dream state
 * under EffectHost-on (ruling 1373; closes 1192 state OPEN). MEMORY.md
 * index kernel route stays OPEN (guard ask-protection needs leases).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import {
  autoDreamStatePath,
  readAutoDreamState,
  runAutoDream,
  runAutoDreamGuarded,
  writeAutoDreamState,
  writeAutoDreamStateGuarded,
  type AutoDreamState,
} from "../../src/core/memory/auto-dream";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeDream = hasRustKernel ? describe : describe.skip;

const STATE: AutoDreamState = {
  lastDreamAtMs: 1_700_000_000_000,
  lastDreamAtIso: "2023-11-14T22:13:20.000Z",
  sessionsConsolidated: 3,
};

describeDream("auto-dream kernel route (ruling 1373)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-dream-kr-"));
    setEnv({
      HZ_KERNEL_BIN: rustKernelPath,
      HZ_EFFECT_HOST_KERNEL: "require",
      HZ_SUPERVISOR_LEASE: "0",
      HZ_MEMORY_SYNC_MEMORY_MD: "1",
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

  test("guarded state write lands; sync writer still refuses", async () => {
    expect(await startKernel()).toBe("trusted");
    await writeAutoDreamStateGuarded(kernel!, workspace, STATE);
    expect(readAutoDreamState(workspace)?.lastDreamAtMs).toBe(STATE.lastDreamAtMs);
    expect(() => writeAutoDreamState(workspace, STATE)).toThrow(/ambient Bun write blocked/);
  }, 60_000);


  test("runAutoDreamGuarded persists state; sync run refuses at state write", async () => {
    expect(await startKernel()).toBe("trusted");
    const opts = { force: true, ignoreEnv: true, nowMs: STATE.lastDreamAtMs, turns: [] as never[] };
    const result = await runAutoDreamGuarded(kernel!, workspace, opts);
    expect(result.ran).toBe(true);
    expect(readAutoDreamState(workspace)?.lastDreamAtMs).toBe(STATE.lastDreamAtMs);
    expect(() => runAutoDream(workspace, opts)).toThrow(/ambient Bun write blocked/);
  }, 60_000);

  test("fs.write deny policy refuses guarded state write (no file)", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    await expect(writeAutoDreamStateGuarded(kernel!, workspace, STATE)).rejects.toThrow();
    expect(readAutoDreamState(workspace)).toBeUndefined();
    expect(existsSync(autoDreamStatePath(workspace))).toBe(false);
  }, 60_000);
});
