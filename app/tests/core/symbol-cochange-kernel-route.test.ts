/**
 * symbol-cochange-kernel-route.test.ts — kernel-routed symbol-graph +
 * cochange cache writes under EffectHost-on (ruling 1383; completes 1194).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import {
  loadSymbolGraphFile,
  saveSymbolGraph,
  saveSymbolGraphGuarded,
  setSymbolGraphRoute,
  clearSymbolGraphRouteForTests,
  flushSymbolGraphWrites,
  symbolGraphCachePath,
  type ExportedSymbolGraph,
} from "../../src/tools/symbol-graph";
import {
  clearCochangeCacheRouteForTests,
  cochangeCachePath,
  flushCochangeCacheWrites,
  saveCochangeCache,
  saveCochangeCacheGuarded,
  setCochangeCacheRoute,
} from "../../src/tools/repo-map-cochanges";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeCache = hasRustKernel ? describe : describe.skip;

const GRAPH: ExportedSymbolGraph = { version: 1, symbols: { x: { definePaths: ["src/a.ts"], importers: [] } } };

describeCache("symbol + cochange kernel routes (ruling 1383)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-sym-kr-"));
    setEnv({
      HZ_KERNEL_BIN: rustKernelPath,
      HZ_EFFECT_HOST_KERNEL: "require",
      HZ_SUPERVISOR_LEASE: "0",
    });
  });

  afterEach(async () => {
    clearSymbolGraphRouteForTests();
    clearCochangeCacheRouteForTests();
    await flushSymbolGraphWrites().catch(() => undefined);
    await flushCochangeCacheWrites().catch(() => undefined);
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

  test("symbol graph: sync refuses unrouted; guarded lands; registered sync lands via chain", async () => {
    const file = symbolGraphCachePath(workspace);
    const refused = saveSymbolGraph(file, GRAPH);
    expect(refused.ok).toBe(false);
    expect(refused.reason).toContain("ambient Bun write blocked");
    expect(await startKernel()).toBe("trusted");
    const saved = await saveSymbolGraphGuarded(kernel!, workspace, file, GRAPH);
    expect(saved).toEqual({ ok: true, written: true });
    expect(loadSymbolGraphFile(file).kind).toBe("valid");
    setSymbolGraphRoute(kernel!, workspace);
    const routed = saveSymbolGraph(file, { version: 1, symbols: { y: { definePaths: ["src/b.ts"], importers: [] } } });
    expect(routed.ok).toBe(true);
    await flushSymbolGraphWrites();
    const loaded = loadSymbolGraphFile(file);
    expect(loaded.kind).toBe("valid");
    if (loaded.kind === "valid") expect(loaded.graph.symbols.y?.definePaths).toEqual(["src/b.ts"]);
  }, 60_000);

  test("cochange: guarded lands; registered sync save lands via chain", async () => {
    expect(await startKernel()).toBe("trusted");
    const file = cochangeCachePath(workspace);
    const bonuses = new Map([["a.ts\0b.ts", 0.25]]);
    await saveCochangeCacheGuarded(kernel!, workspace, file, "key1", bonuses);
    expect(JSON.parse(readFileSync(file, "utf8")).key).toBe("key1");
    setCochangeCacheRoute(kernel!, workspace);
    saveCochangeCache(file, "key2", new Map([["a.ts\0c.ts", 0.5]]));
    await flushCochangeCacheWrites();
    expect(JSON.parse(readFileSync(file, "utf8")).key).toBe("key2");
  }, 60_000);

  test("fs.write deny policy refuses guarded symbol save (no file)", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    const file = symbolGraphCachePath(workspace);
    const saved = await saveSymbolGraphGuarded(kernel!, workspace, file, GRAPH);
    expect(saved.ok).toBe(false);
    expect(existsSync(file)).toBe(false);
  }, 60_000);
});
