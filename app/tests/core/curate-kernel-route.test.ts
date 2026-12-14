/**
 * curate-kernel-route.test.ts — kernel-routed curate() orchestration
 * under EffectHost-on (ruling 1390; closes 1201 curate OPEN).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import { curate, curateViaKernel, proposalsFilePath } from "../../src/core/curator";
import { curatorArchivePath, loadArchiveLog } from "../../src/core/curator-archive";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeCurate = hasRustKernel ? describe : describe.skip;

function proposal() {
  return { kind: "memory" as const, title: "Prefer digestOf", body: "Use the canonical helper for stable hashes.", evidence: ["evt-1"], reads: [] };
}

describeCurate("curate kernel route (ruling 1390)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;
  let stateDir = "";

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-curate-kr-"));
    stateDir = path.join(workspaceStateDir(workspace), "curator");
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

  function startKernel(kStateDir?: string): Promise<string> {
    kernel = new KernelClient({
      workspace,
      stateDir: kStateDir ?? path.join(workspaceStateDir(workspace), "kernel"),
    });
    return kernel.start();
  }

  test("guarded curate lands store + archive; sync curate still refuses", async () => {
    expect(() => curate([proposal()], { stateDir, transcriptIds: ["evt-1"] })).toThrow(/ambient Bun write blocked/);
    expect(await startKernel()).toBe("trusted");
    const result = await curateViaKernel(kernel!, workspace, [proposal()], { stateDir, transcriptIds: ["evt-1"] });
    expect(result.appended).toHaveLength(1);
    expect(result.refused).toHaveLength(0);
    expect(result.archive?.totalArchived).toBe(1);
    expect(readFileSync(proposalsFilePath(stateDir), "utf8")).toContain("Prefer digestOf");
    const loaded = loadArchiveLog(stateDir);
    expect(loaded.archive.proposals).toHaveLength(1);
  }, 60_000);

  test("fs.write deny policy refuses guarded curate (no store, no archive)", async () => {
    const kStateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(kStateDir, { recursive: true });
    writeFileSync(
      path.join(kStateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(kStateDir)).toBe("trusted");
    await expect(curateViaKernel(kernel!, workspace, [proposal()], { stateDir, transcriptIds: ["evt-1"] })).rejects.toThrow();
    expect(existsSync(proposalsFilePath(stateDir))).toBe(false);
    expect(existsSync(curatorArchivePath(stateDir))).toBe(false);
  }, 60_000);
});
