/**
 * batch-cli-kernel-route.test.ts — `hzcode batch` CLI kernel construction
 * under EffectHost-on (ruling 1387; closes the 1369 CLI residual):
 * runner-config write + row transitions land via OwnerLog.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { runBatchCli } from "../../src/batch-run";
import { defaultBatchRunnerConfigPath, loadBatchJob } from "../../src/core/batch-runner";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeCli = hasRustKernel ? describe : describe.skip;

describeCli("batch CLI kernel route (ruling 1387)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let jobFile = "";
  let prevCwd = "";

  beforeEach(() => {
    envSnap = snapshotEnv();
    prevCwd = process.cwd();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-batch-cli-"));
    jobFile = path.join(workspace, "jobs.jsonl");
    writeFileSync(jobFile, `${JSON.stringify({ id: "a-1", task: "first", status: "pending" })}\n`);
    process.chdir(workspace);
    setEnv({
      HZ_KERNEL_BIN: rustKernelPath,
      HZ_EFFECT_HOST_KERNEL: "require",
      HZ_SUPERVISOR_LEASE: "0",
    });
  });

  afterEach(() => {
    process.chdir(prevCwd);
    restoreEnv(envSnap);
    try {
      rmSync(workspace, { recursive: true, force: true });
    } catch {
      /* Windows handles still open; OS reclaims */
    }
  });

  const io = { out: (_line: string) => undefined, err: (_line: string) => undefined };

  test("--write-config lands via kernel under EffectHost-on", async () => {
    const exit = await runBatchCli(["--job", jobFile, "--write-config"], io, { workspace });
    expect(exit).toBe(0);
    expect(existsSync(defaultBatchRunnerConfigPath(jobFile))).toBe(true);
  }, 60_000);

  test("row execution persists transitions via kernel", async () => {
    const exit = await runBatchCli(["--job", jobFile], io, {
      workspace,
      executor: async () => ({ terminal: "succeeded" }),
    });
    expect(exit).toBe(0);
    expect(loadBatchJob(jobFile).rows[0]?.status).toBe("done");
    expect(readFileSync(jobFile, "utf8")).toContain("done");
  }, 60_000);
});
