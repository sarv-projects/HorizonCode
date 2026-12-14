/**
 * ratchet-gate-kernel-route.test.ts — kernel-routed ratchet gate entries
 * under EffectHost-on (ruling 1389; closes the 1372 gate-wiring residual).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import { buildEvalApproval, buildFrozenSplit, loadRatchetDecisions } from "../../src/core/eval-approval";
import {
  parseRatchetGateSpec,
  runAutoRatchet,
  runAutoRatchetGuarded,
  runRatchetGate,
  runRatchetGateGuarded,
} from "../../src/core/eval-ratchet";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeGate = hasRustKernel ? describe : describe.skip;

const IDS = ["c1", "c2", "c3", "c4"];

describeGate("ratchet gate kernel route (ruling 1389)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;
  let specPath = "";
  let log = "";

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-gate-kr-"));
    const split = buildFrozenSplit(IDS, { heldOutFraction: 0.5, splitSeed: 1 });
    const cases = IDS.map((id) => ({ id, from: "pm", task: `task ${id}`, setup: { tools: [] }, assertions: [{ kind: "terminal" as const, value: "succeeded" as const }] }));
    const approval = buildEvalApproval(cases as never, "gate test", split);
    const approvalPath = path.join(workspace, "approval.json");
    writeFileSync(approvalPath, JSON.stringify(approval));
    const rows = IDS.map((id) => ({ id, passed: true }));
    const baselinePath = path.join(workspace, "baseline.json");
    const candidatePath = path.join(workspace, "candidate.json");
    writeFileSync(baselinePath, JSON.stringify(rows));
    writeFileSync(candidatePath, JSON.stringify(rows));
    log = path.join(workspace, "decisions.jsonl");
    specPath = path.join(workspace, "spec.json");
    writeFileSync(
      specPath,
      JSON.stringify({
        approval: approvalPath,
        baseline: baselinePath,
        candidate: candidatePath,
        variantId: "variant-A",
        round: 1,
        decisionLog: log,
        decidedAt: "2026-11-17T00:00:00.000Z",
      }),
    );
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

  function spec() {
    return parseRatchetGateSpec(require("node:fs").readFileSync(specPath, "utf8") as string, specPath);
  }

  test("guarded gate lands decision; sync gate still refuses", async () => {
    expect(() => runRatchetGate(spec())).toThrow(/ambient Bun write blocked/);
    expect(await startKernel()).toBe("trusted");
    const report = await runRatchetGateGuarded(kernel!, workspace, spec());
    expect(report.verdict).toBe("keep");
    expect(report.append.appended).toBe(true);
    expect(loadRatchetDecisions(log).records).toHaveLength(1);
  }, 60_000);

  test("guarded auto gate feeds run results via kernel", async () => {
    expect(await startKernel()).toBe("trusted");
    const resultFile = path.join(workspace, "metrics.json");
    writeFileSync(resultFile, JSON.stringify({ cases: IDS.map((id) => ({ caseId: id, passed: true })) }));
    const report = await runAutoRatchetGuarded(kernel!, workspace, { spec: spec(), resultFile });
    expect(report.verdict).toBe("keep");
    expect(loadRatchetDecisions(log).records).toHaveLength(1);
    expect(() => runAutoRatchet({ spec: spec(), resultFile })).toThrow(/ambient Bun write blocked/);
  }, 60_000);

  test("fs.write deny policy refuses guarded gate (no log)", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    await expect(runRatchetGateGuarded(kernel!, workspace, spec())).rejects.toThrow();
    expect(existsSync(log)).toBe(false);
  }, 60_000);
});
