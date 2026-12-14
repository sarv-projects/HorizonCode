/**
 * codemode-kv-kernel-route.test.ts — kernel-routed codemode KV writes
 * under EffectHost-on (ruling 1364; closes the 1193 kv OPEN).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import { CodemodeSessionKv, codemodeKvPath } from "../../src/tools/codemode-kv";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeKv = hasRustKernel ? describe : describe.skip;

describeKv("codemode kv kernel route (ruling 1364)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-kvkr-"));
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

  test("setGuarded lands durable KV via kernel under EffectHost-on", async () => {
    expect(await startKernel()).toBe("trusted");
    const kv = new CodemodeSessionKv(workspace, "s-kv-kr");
    await kv.setGuarded(kernel!, "answer", 42);
    const file = codemodeKvPath(workspace, "s-kv-kr");
    expect(existsSync(file)).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ answer: 42 });
    expect(new CodemodeSessionKv(workspace, "s-kv-kr").get("answer")).toBe(42);
    await kv.setGuarded(kernel!, "second", "v2");
    expect(new CodemodeSessionKv(workspace, "s-kv-kr").get("second")).toBe("v2");
    // Sync path stays refused under EffectHost-on (1193).
    expect(() => kv.set("nope", 1)).toThrow(/ambient Bun write blocked/);
  }, 60_000);

  test("setGuarded refuses on fs.write deny policy (no file)", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    const kv = new CodemodeSessionKv(workspace, "s-kv-deny");
    await expect(kv.setGuarded(kernel!, "k", "v")).rejects.toThrow();
    expect(existsSync(codemodeKvPath(workspace, "s-kv-deny"))).toBe(false);
  }, 60_000);
});
