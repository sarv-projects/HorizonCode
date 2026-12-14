/**
 * saved-allows-kernel-route.test.ts — kernel sqlite.exec route for the
 * saved-allows store + JSON mirror under EffectHost-on (ruling 1393;
 * closes 1189 OPEN).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import {
  clearSavedAllowsRouteForTests,
  flushSavedAllowsWrites,
  importJsonIntoSqlIfEmptyGuarded,
  loadSavedAllowsSql,
  setSavedAllowsRoute,
  upsertSavedAllowsSql,
  upsertSavedAllowsSqlGuarded,
} from "../../src/core/saved-allows-sql";
import { appendSavedAllow, savedAllowsPath, type SavedAllowRow } from "../../src/core/saved-allows";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeAllows = hasRustKernel ? describe : describe.skip;

function row(target: string, savedAt: string): SavedAllowRow {
  return { kind: "fs.write", target, savedAt };
}

describeAllows("saved-allows kernel route (ruling 1393)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-allows-kr-"));
    setEnv({
      HZ_KERNEL_BIN: rustKernelPath,
      HZ_EFFECT_HOST_KERNEL: "require",
      HZ_SUPERVISOR_LEASE: "0",
    });
  });

  afterEach(async () => {
    clearSavedAllowsRouteForTests();
    await flushSavedAllowsWrites().catch(() => undefined);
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

  test("sync upsert refuses unrouted; guarded lands loadable rows + cap", async () => {
    expect(() => upsertSavedAllowsSql(workspace, [row("a", "2026-01-01T00:00:00.000Z")], 64)).toThrow(/ambient Bun write blocked/);
    expect(await startKernel()).toBe("trusted");
    await upsertSavedAllowsSqlGuarded(kernel!, workspace, [row("a", "2026-01-01T00:00:00.000Z"), row("b", "2026-01-02T00:00:00.000Z")], 64);
    expect(loadSavedAllowsSql(workspace).map((r) => r.target)).toEqual(["b", "a"]);
    await upsertSavedAllowsSqlGuarded(kernel!, workspace, [row("c", "2026-01-03T00:00:00.000Z")], 2);
    expect(loadSavedAllowsSql(workspace).map((r) => r.target)).toEqual(["c", "b"]);
  }, 60_000);

  test("guarded import lands only when empty", async () => {
    expect(await startKernel()).toBe("trusted");
    const rows = [row("x", "2026-01-01T00:00:00.000Z")];
    expect(await importJsonIntoSqlIfEmptyGuarded(kernel!, workspace, rows, 64)).toBe(true);
    expect(loadSavedAllowsSql(workspace)).toHaveLength(1);
    expect(await importJsonIntoSqlIfEmptyGuarded(kernel!, workspace, rows, 64)).toBe(false);
  }, 60_000);

  test("registered route lands sync upsert via chain", async () => {
    expect(await startKernel()).toBe("trusted");
    setSavedAllowsRoute(kernel!, workspace);
    upsertSavedAllowsSql(workspace, [row("routed", "2026-01-01T00:00:00.000Z")], 64);
    await flushSavedAllowsWrites();
    expect(loadSavedAllowsSql(workspace).map((r) => r.target)).toEqual(["routed"]);
  }, 60_000);

  test("registered route lands appendSavedAllow SQL + JSON mirror via chain", async () => {
    expect(await startKernel()).toBe("trusted");
    setSavedAllowsRoute(kernel!, workspace);
    const refused = await appendSavedAllow(workspace, "fs.write", "/tmp/thing.txt");
    expect(refused).toBeUndefined();
    await flushSavedAllowsWrites();
    expect(loadSavedAllowsSql(workspace).map((r) => r.target)).toContain("/tmp/thing.txt");
    expect(existsSync(savedAllowsPath(workspace))).toBe(true);
  }, 60_000);

  test("fs.write deny policy refuses guarded upsert", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    await expect(upsertSavedAllowsSqlGuarded(kernel!, workspace, [row("a", "2026-01-01T00:00:00.000Z")], 64)).rejects.toThrow();
    expect(loadSavedAllowsSql(workspace)).toEqual([]);
    expect(existsSync(path.join(workspaceStateDir(workspace), "hzcode.db"))).toBe(false);
  }, 60_000);
});
