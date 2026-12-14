/**
 * repo-map-cache-kernel-route.test.ts — kernel-routed repo-map index cache
 * under EffectHost-on (ruling 1382; closes 1194 repo-map half).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import {
  clearRepoMapCacheRouteForTests,
  flushRepoMapCacheWrites,
  loadRepoMapIndex,
  repoMapCachePath,
  saveRepoMapIndex,
  saveRepoMapIndexGuarded,
  setRepoMapCacheRoute,
  type RepoMapFileEntry,
} from "../../src/tools/repo-map-cache";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeCache = hasRustKernel ? describe : describe.skip;

function entries(): Map<string, RepoMapFileEntry> {
  return new Map([["src/a.ts", { mtimeMs: 1, size: 2, defs: ["x"], exported: [true], refs: { x: 1 } }]]);
}

describeCache("repo-map cache kernel route (ruling 1382)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;
  let file = "";

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-repomap-kr-"));
    file = path.join(workspaceStateDir(workspace), "repo-map", "index.json");
    setEnv({
      HZ_KERNEL_BIN: rustKernelPath,
      HZ_EFFECT_HOST_KERNEL: "require",
      HZ_SUPERVISOR_LEASE: "0",
    });
  });

  afterEach(async () => {
    clearRepoMapCacheRouteForTests();
    await flushRepoMapCacheWrites().catch(() => undefined);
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

  test("sync save refuses without route; guarded save lands loadable index", async () => {
    const refused = saveRepoMapIndex(file, entries());
    expect(refused.ok).toBe(false);
    expect(refused.reason).toContain("ambient Bun write blocked");
    expect(await startKernel()).toBe("trusted");
    const saved = await saveRepoMapIndexGuarded(kernel!, workspace, file, entries());
    expect(saved.ok).toBe(true);
    expect(saved.written).toBe(true);
    expect(repoMapCachePath(workspace)).toBe(file);
    const loaded = loadRepoMapIndex(file);
    expect(loaded.kind).toBe("valid");
    if (loaded.kind === "valid") {
      expect(loaded.entries.get("src/a.ts")?.defs).toEqual(["x"]);
    }
  }, 60_000);

  test("registered route lands sync save via kernel chain", async () => {
    expect(await startKernel()).toBe("trusted");
    setRepoMapCacheRoute(kernel!, workspace);
    const saved = saveRepoMapIndex(file, entries());
    expect(saved.ok).toBe(true);
    await flushRepoMapCacheWrites();
    expect(loadRepoMapIndex(file).kind).toBe("valid");
  }, 60_000);

  test("fs.write deny policy: guarded save reports failure, no file", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    const saved = await saveRepoMapIndexGuarded(kernel!, workspace, file, entries());
    expect(saved.ok).toBe(false);
    expect(existsSync(file)).toBe(false);
  }, 60_000);
});
