/**
 * compaction-kernel-route.test.ts — kernel-routed compaction ledger append
 * + chain head under EffectHost-on (ruling 1370; closes the 1200 OPEN).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import {
  appendCompactionRecord,
  appendCompactionRecordGuarded,
  compactionAnchorDigest,
  compactionsLedgerPath,
  hashCompactionRecord,
  type CompactionRecordV1,
} from "../../src/core/compaction-journal";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeCompaction = hasRustKernel ? describe : describe.skip;

const INPUT = {
  sessionId: "s-compact-kr",
  trigger: "history-window" as const,
  tokensBefore: 9000,
  tokensAfter: 3000,
  dropped: 40,
  kept: 12,
  window: 52,
  summaryDigest: "d".repeat(64),
};

describeCompaction("compaction journal kernel route (ruling 1370)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-compact-kr-"));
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

  test("sync append skips under EffectHost-on; guarded append lands record + head chained", async () => {
    const ledger = compactionsLedgerPath(workspace);
    expect(appendCompactionRecord(workspace, INPUT)).toBeUndefined();
    expect(existsSync(ledger)).toBe(false);
    expect(await startKernel()).toBe("trusted");
    const first = await appendCompactionRecordGuarded(kernel!, workspace, INPUT);
    expect(first?.seq).toBe(1);
    expect(first?.prevHash).toBeNull();
    expect(first && hashCompactionRecord(first)).toBe(first?.hash);
    const second = await appendCompactionRecordGuarded(kernel!, workspace, INPUT);
    expect(second?.seq).toBe(2);
    expect(second?.prevHash).toBe(first?.hash);
    const lines = readFileSync(ledger, "utf8").trim().split("\n").map((l) => JSON.parse(l) as CompactionRecordV1);
    expect(lines.length).toBe(2);
    const head = JSON.parse(readFileSync(`${ledger}.head`, "utf8")) as { seq: number; hash: string };
    expect(head.seq).toBe(2);
    expect(second && head.hash).toBe(second && compactionAnchorDigest(second));
  }, 60_000);

  test("fs.write deny policy: guarded append returns undefined, no ledger", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    const result = await appendCompactionRecordGuarded(kernel!, workspace, INPUT);
    expect(result).toBeUndefined();
    expect(existsSync(compactionsLedgerPath(workspace))).toBe(false);
  }, 60_000);
});
