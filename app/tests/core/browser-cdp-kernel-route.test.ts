/**
 * browser-cdp-kernel-route.test.ts — kernel-routed CDP screenshot persist
 * under EffectHost-on (ruling 1384; closes the 1195 CDP OPEN).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import { writeScreenshotBytesGuarded } from "../../src/core/browser-cdp";
import { resolveHzVerificationPath } from "../../src/core/verification-artifact";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeCdp = hasRustKernel ? describe : describe.skip;

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

describeCdp("browser CDP kernel route (ruling 1384)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-cdp-kr-"));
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

  test("guarded bytes land byte-identical under verification/screenshots", async () => {
    expect(await startKernel()).toBe("trusted");
    const out = resolveHzVerificationPath(workspace, ["verification", "screenshots"], "shot-test.png");
    await writeScreenshotBytesGuarded(kernel!, workspace, out, PNG);
    expect(existsSync(out)).toBe(true);
    expect(readFileSync(out).equals(PNG)).toBe(true);
  }, 60_000);

  test("outside-workspace target refused", async () => {
    expect(await startKernel()).toBe("trusted");
    const outside = path.join(tmpdir(), `hz-cdp-out-${Date.now()}.png`);
    await expect(writeScreenshotBytesGuarded(kernel!, workspace, outside, PNG)).rejects.toThrow(/outside workspace/);
    expect(existsSync(outside)).toBe(false);
  }, 60_000);

  test("fs.write deny policy refuses guarded bytes (no file)", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    const out = resolveHzVerificationPath(workspace, ["verification", "screenshots"], "shot-deny.png");
    await expect(writeScreenshotBytesGuarded(kernel!, workspace, out, PNG)).rejects.toThrow();
    expect(existsSync(out)).toBe(false);
  }, 60_000);
});
