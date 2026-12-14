/**
 * batch-runner-kernel-route.test.ts — kernel-routed batch job/runner-config
 * writes under EffectHost-on (ruling 1369; closes 1184 + 1196 OPENs).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import {
  appendBatchJobRows,
  appendBatchJobRowsGuarded,
  buildBatchRunnerConfig,
  executeBatchJob,
  loadBatchJob,
  loadBatchRunnerConfig,
  upsertBatchJobRow,
  upsertBatchJobRowGuarded,
  writeBatchRunnerConfig,
  writeBatchRunnerConfigGuarded,
  type BatchJobRow,
} from "../../src/core/batch-runner";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeBatch = hasRustKernel ? describe : describe.skip;

function row(id: string, task: string): BatchJobRow {
  return { id, task, status: "pending" };
}

describeBatch("batch-runner kernel route (ruling 1369)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;
  let jobFile = "";

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-batch-kr-"));
    jobFile = path.join(workspace, "jobs.jsonl");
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

  test("guarded append + upsert land; sync paths still refuse ambient", async () => {
    expect(await startKernel()).toBe("trusted");
    await appendBatchJobRowsGuarded(kernel!, workspace, jobFile, [row("a-1", "first"), row("a-2", "second")]);
    expect(loadBatchJob(jobFile).rows.map((r) => r.id)).toEqual(["a-1", "a-2"]);
    await upsertBatchJobRowGuarded(kernel!, workspace, jobFile, "a-1", { status: "done", detail: "ok" });
    const after = loadBatchJob(jobFile).rows;
    expect(after[0]?.status).toBe("done");
    expect(after[0]?.detail).toBe("ok");
    expect(after[1]?.status).toBe("pending");
    // Sync writers still refuse under EffectHost-on (1184 contract).
    expect(() => appendBatchJobRows(jobFile, [row("b-1", "nope")])).toThrow(/ambient Bun write blocked/);
    expect(() => writeBatchRunnerConfig(path.join(workspace, "c.json"), buildBatchRunnerConfig(jobFile))).toThrow(
      /ambient Bun write blocked/,
    );
  }, 60_000);

  test("guarded runner-config lands; bad selection hash refused", async () => {
    expect(await startKernel()).toBe("trusted");
    writeFileSync(jobFile, `${JSON.stringify(row("a-1", "first"))}\n`);
    const cfgFile = path.join(workspace, "jobs.runner-config.json");
    const config = buildBatchRunnerConfig(jobFile, { arm: "a" });
    await writeBatchRunnerConfigGuarded(kernel!, workspace, cfgFile, config);
    expect(loadBatchRunnerConfig(cfgFile).arm).toBe("a");
    const bad = { ...config, selectionHash: "0".repeat(64) };
    await expect(writeBatchRunnerConfigGuarded(kernel!, workspace, cfgFile, bad)).rejects.toThrow(/selectionHash/);
    expect(loadBatchRunnerConfig(cfgFile).selectionHash).toBe(config.selectionHash);
  }, 60_000);

  test("executeBatchJob with kernel opts persists transitions via kernel", async () => {
    expect(await startKernel()).toBe("trusted");
    await appendBatchJobRowsGuarded(kernel!, workspace, jobFile, [row("a-1", "first")]);
    const summary = await executeBatchJob({
      file: jobFile,
      execute: async () => ({ terminal: "succeeded" }),
      kernel: kernel!,
      workspace,
    });
    expect(summary.done).toBe(1);
    expect(loadBatchJob(jobFile).rows[0]?.status).toBe("done");
  }, 60_000);

  test("fs.write deny policy refuses guarded upsert (file unchanged)", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    const seed = `${JSON.stringify(row("a-1", "first"))}\n`;
    writeFileSync(jobFile, seed);
    expect(await startKernel(stateDir)).toBe("trusted");
    await expect(upsertBatchJobRowGuarded(kernel!, workspace, jobFile, "a-1", { status: "done" })).rejects.toThrow();
    expect(readFileSync(jobFile, "utf8")).toBe(seed);
    expect(existsSync(jobFile)).toBe(true);
  }, 60_000);
});
