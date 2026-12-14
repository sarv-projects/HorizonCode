/**
 * eval-seed-kernel-route.test.ts — kernel-routed eval scratch seeding
 * under EffectHost-on (ruling 1391; closes 1196 seed OPEN for the
 * scripted-executor path. MCP tree materialize stays documented OPEN:
 * its root is os.tmpdir(), outside any bound workspace kernel root.)
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import { seedWorkspaceGuarded } from "../../src/core/eval-executor";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeSeed = hasRustKernel ? describe : describe.skip;

describeSeed("eval seed kernel route (ruling 1391)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-seed-kr-"));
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

  test("guarded seed lands flat + nested files", async () => {
    expect(await startKernel()).toBe("trusted");
    await seedWorkspaceGuarded(kernel!, workspace, { "a.txt": "alpha", "sub/b.txt": "beta" });
    expect(readFileSync(path.join(workspace, "a.txt"), "utf8")).toBe("alpha");
    expect(readFileSync(path.join(workspace, "sub", "b.txt"), "utf8")).toBe("beta");
  }, 60_000);

  test("escape rel refused before any write", async () => {
    expect(await startKernel()).toBe("trusted");
    await expect(seedWorkspaceGuarded(kernel!, workspace, { "../escape.txt": "x" })).rejects.toThrow(/escapes the scratch workspace/);
    expect(existsSync(path.join(tmpdir(), "escape.txt"))).toBe(false);
  }, 60_000);

  test("fs.write deny policy refuses guarded seed (no file)", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    await expect(seedWorkspaceGuarded(kernel!, workspace, { "a.txt": "alpha" })).rejects.toThrow();
    expect(existsSync(path.join(workspace, "a.txt"))).toBe(false);
  }, 60_000);
});
