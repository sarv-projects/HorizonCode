/**
 * catalog-kernel-route.test.ts — kernel home.write routes for the models
 * catalog cache + meta sidecar under EffectHost-on (ruling 1377; closes
 * the 1171 OPEN).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import {
  catalogCacheMetaPath,
  catalogCachePath,
  writeCatalogCache,
  writeCatalogCacheMeta,
  writeCatalogCacheMetaViaKernel,
  writeCatalogCacheViaKernel,
  type Catalog,
} from "../../src/core/catalog/catalog";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeCatalog = hasRustKernel ? describe : describe.skip;

const APPROVE = { approve: async () => true };

function catalog(): Catalog {
  return { providers: { anthropic: { id: "anthropic", models: { m1: { id: "m1" } } } } } as never;
}

describeCatalog("catalog kernel route (ruling 1377)", () => {
  let workspace = "";
  let home = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-cat-ws-"));
    home = mkdtempSync(path.join(tmpdir(), "hz-cat-home-"));
    setEnv({
      HZ_KERNEL_BIN: rustKernelPath,
      HZ_EFFECT_HOST_KERNEL: "require",
      HZ_SUPERVISOR_LEASE: "0",
      HOME: home,
      USERPROFILE: home,
      HZ_HOME_CONFIG_DIR: path.dirname(catalogCachePath(home)),
    });
  });

  afterEach(async () => {
    await kernel?.close().catch(() => undefined);
    kernel = undefined;
    restoreEnv(envSnap);
    try {
      rmSync(workspace, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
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

  test("guarded cache + meta land; sync writers still refuse", async () => {
    expect(await startKernel()).toBe("trusted");
    const file = await writeCatalogCacheViaKernel(kernel!, catalog(), { fetchedAt: "2026-12-15T00:00:00.000Z", source: "poll" }, home, APPROVE);
    expect(file).toBe(catalogCachePath(home));
    expect(existsSync(file)).toBe(true);
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    expect(parsed.meta.providerCount).toBe(1);
    expect(parsed.meta.modelCount).toBe(1);
    expect(existsSync(catalogCacheMetaPath(home))).toBe(true);
    const metaFile = await writeCatalogCacheMetaViaKernel(kernel!, { fetchedAt: "2026-12-16T00:00:00.000Z", source: "poll", etag: "e2" }, home, APPROVE);
    expect(metaFile).toBe(catalogCacheMetaPath(home));
    expect(JSON.parse(readFileSync(metaFile, "utf8")).etag).toBe("e2");
    expect(() => writeCatalogCache(catalog(), { fetchedAt: "2026-12-15T00:00:00.000Z" }, home)).toThrow(/ambient Bun write blocked/);
    expect(() => writeCatalogCacheMeta({ fetchedAt: "2026-12-15T00:00:00.000Z" }, home)).toThrow(/ambient Bun write blocked/);
  }, 60_000);

  test("fs.write deny policy refuses guarded cache write (no file)", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    await expect(
      writeCatalogCacheViaKernel(kernel!, catalog(), { fetchedAt: "2026-12-15T00:00:00.000Z" }, home, APPROVE),
    ).rejects.toThrow();
    expect(existsSync(catalogCachePath(home))).toBe(false);
  }, 60_000);
});
