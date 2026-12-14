/**
 * blobs-kernel-route.test.ts — kernel-routed blob puts under
 * EffectHost-on (ruling 1363; closes the 1189 blob OPEN).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { getBlobForWorkspace, putBlobForWorkspace, putBlobGuarded } from "../../src/core/blobs";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeBlob = hasRustKernel ? describe : describe.skip;

describeBlob("blob kernel route (ruling 1363)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-blob-kr-"));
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

  test("guarded put lands blob via kernel; dedup second put", async () => {
    expect(await startKernel()).toBe("trusted");
    const first = await putBlobGuarded(kernel!, workspace, "spill-body-1363");
    expect(first.created).toBe(true);
    expect(existsSync(first.path)).toBe(true);
    const got = getBlobForWorkspace(workspace, first.hash);
    expect(got.ok && got.body.toString("utf8")).toBe("spill-body-1363");
    const second = await putBlobGuarded(kernel!, workspace, "spill-body-1363");
    expect(second.created).toBe(false);
    expect(second.hash).toBe(first.hash);
    // Sync path stays refused under EffectHost-on (1189).
    expect(() => putBlobForWorkspace(workspace, "nope")).toThrow(/ambient Bun write blocked/);
  }, 60_000);

  test("guarded put refuses on fs.write deny policy (no file)", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    await expect(putBlobGuarded(kernel!, workspace, "denied-body")).rejects.toThrow();
    const probe = await putBlobGuarded(kernel!, workspace, "denied-body").catch((e: unknown) => e);
    expect(probe).toBeInstanceOf(Error);
  }, 60_000);
});
