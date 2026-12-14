/**
 * spawn-ledger-kernel-route.test.ts — kernel-routed spawn ledger append
 * under EffectHost-on (ruling 1378; closes the 1205 OPEN).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import {
  appendSpawnLedgerRowGuarded,
  clearSpawnLedgerRouteForTests,
  kernelStateDir,
  readSpawnLedger,
  setSpawnLedgerRoute,
  spawnLedgerPath,
  type SpawnLedgerEntry,
} from "../../src/core/owned-spawn";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeSpawn = hasRustKernel ? describe : describe.skip;

function entry(label: string): SpawnLedgerEntry {
  return { pid: 4242, pgid: null, birthIdentity: null, label, ts: new Date().toISOString(), cmd: "true" } as never;
}

describeSpawn("spawn ledger kernel route (ruling 1378)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-spawn-kr-"));
    setEnv({
      HZ_KERNEL_BIN: rustKernelPath,
      HZ_EFFECT_HOST_KERNEL: "require",
      HZ_SUPERVISOR_LEASE: "0",
    });
  });

  afterEach(async () => {
    clearSpawnLedgerRouteForTests();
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

  test("guarded append lands rows in kernel-state ledger; second append chains", async () => {
    expect(await startKernel()).toBe("trusted");
    const stateDir = kernelStateDir(workspace);
    await appendSpawnLedgerRowGuarded(kernel!, workspace, stateDir, entry("first"));
    expect(existsSync(spawnLedgerPath(stateDir))).toBe(true);
    await appendSpawnLedgerRowGuarded(kernel!, workspace, stateDir, entry("second"));
    const read = await readSpawnLedger(stateDir);
    expect(read.corrupt).toBe(false);
    expect(read.entries.map((e) => e.label)).toEqual(["first", "second"]);
  }, 60_000);

  test("registered route setter accepts trusted kernel (no throw)", async () => {
    expect(await startKernel()).toBe("trusted");
    setSpawnLedgerRoute(kernel!, workspace);
    const stateDir = kernelStateDir(workspace);
    await appendSpawnLedgerRowGuarded(kernel!, workspace, stateDir, entry("routed"));
    expect((await readSpawnLedger(stateDir)).entries).toHaveLength(1);
  }, 60_000);

  test("fs.write deny policy refuses guarded append (no ledger)", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    await expect(appendSpawnLedgerRowGuarded(kernel!, workspace, kernelStateDir(workspace), entry("x"))).rejects.toThrow();
    expect(existsSync(spawnLedgerPath(kernelStateDir(workspace)))).toBe(false);
  }, 60_000);
});
