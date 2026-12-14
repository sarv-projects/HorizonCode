/**
 * ratchet-h2h-kernel-route.test.ts — kernel-routed ratchet decision append
 * + head-to-head report write under EffectHost-on (ruling 1372; closes the
 * 1183 OPEN for both routes).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import {
  appendRatchetDecision,
  appendRatchetDecisionGuarded,
  buildFrozenSplit,
  buildRatchetDecisionRecord,
  loadRatchetDecisions,
  splitScoresFromResults,
  type RatchetDecisionRecord,
} from "../../src/core/eval-approval";
import { runHeadToHeadBench, writeH2HReport, writeH2HReportGuarded } from "../../src/core/head-to-head-bench";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeRoute = hasRustKernel ? describe : describe.skip;

const IDS = ["c1", "c2", "c3", "c4"];

function ratchetRecord(round = 1, decidedAt = "2026-11-17T00:00:00.000Z"): RatchetDecisionRecord {
  const split = buildFrozenSplit(IDS, { heldOutFraction: 0.5, splitSeed: 1 });
  const rows = IDS.map((id) => ({ id, passed: true }));
  const metrics = splitScoresFromResults(split, rows, rows);
  return buildRatchetDecisionRecord({ round, variantId: "variant-A", split, metrics }, { now: () => decidedAt });
}

describeRoute("ratchet + h2h kernel routes (ruling 1372)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-ratchet-kr-"));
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

  test("guarded ratchet append lands; identical replay no-op; kept overwrite refused", async () => {
    expect(await startKernel()).toBe("trusted");
    const log = path.join(workspace, "decisions.jsonl");
    const record = ratchetRecord();
    const first = await appendRatchetDecisionGuarded(kernel!, workspace, log, record);
    expect(first.appended).toBe(true);
    expect(loadRatchetDecisions(log).records).toHaveLength(1);
    const replay = await appendRatchetDecisionGuarded(kernel!, workspace, log, record);
    expect(replay.appended).toBe(false);
    const conflicting = ratchetRecord(1, "2026-11-18T00:00:00.000Z");
    await expect(appendRatchetDecisionGuarded(kernel!, workspace, log, conflicting)).rejects.toThrow(/already kept/);
    expect(loadRatchetDecisions(log).records).toHaveLength(1);
    // Sync path still refuses under EffectHost-on (1183 contract).
    expect(() => appendRatchetDecision(log, ratchetRecord(2))).toThrow(/ambient Bun write blocked/);
  }, 60_000);

  test("guarded H2H report lands under bench/h2h; sync path refuses", async () => {
    expect(await startKernel()).toBe("trusted");
    const report = runHeadToHeadBench({ tasks: [], live: false });
    const out = await writeH2HReportGuarded(kernel!, workspace, report);
    expect(existsSync(out)).toBe(true);
    expect(out).toContain(path.join("bench", "h2h"));
    expect(JSON.parse(readFileSync(out, "utf8")).live).toBe(false);
    await expect(writeH2HReport(workspace, report)).rejects.toThrow(/ambient Bun write blocked/);
  }, 60_000);

  test("fs.write deny policy refuses guarded ratchet append (no file)", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    const log = path.join(workspace, "decisions.jsonl");
    expect(await startKernel(stateDir)).toBe("trusted");
    await expect(appendRatchetDecisionGuarded(kernel!, workspace, log, ratchetRecord())).rejects.toThrow();
    expect(existsSync(log)).toBe(false);
  }, 60_000);
});
