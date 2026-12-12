/**
 * Rulings 1183/1184 — H2H report / ratchet append / batch job mutate refuse
 * under EffectHost-on.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { appendBatchJobRows, upsertBatchJobRow } from "../../src/core/batch-runner";
import { appendRatchetDecision } from "../../src/core/eval-approval";
import { writeH2HReport } from "../../src/core/head-to-head-bench";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("bench/eval/batch EffectHost refuse (rulings 1183/1184)", () => {
  test("writeH2HReport throws under EffectHost-on", async () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-h2h-eh-");
    dirs.push(workspace);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      await expect(
        writeH2HReport(workspace, {
          schema: "hz.h2h.bench.v1",
          createdAt: new Date().toISOString(),
          live: false,
          taskCount: 0,
          competitors: [],
          results: [],
          summary: "n/a",
        }),
      ).rejects.toThrow(/effect-host|ambient/i);
    } finally {
      restoreEnv(snap);
    }
  });

  test("appendRatchetDecision throws under EffectHost-on", () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-ratchet-eh-");
    dirs.push(workspace);
    const logPath = path.join(workspace, "ratchet.ndjson");
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      expect(() =>
        appendRatchetDecision(logPath, {
          schemaVersion: 1,
          round: 1,
          variantId: "v1",
          verdict: "revert",
          reason: "test",
          tieBreak: false,
          splitHash: "a".repeat(64),
          recordHash: "b".repeat(64),
          decidedAt: new Date().toISOString(),
          baselineHeldOut: { passed: 0, total: 1 },
          candidateHeldOut: { passed: 0, total: 1 },
        } as never),
      ).toThrow(/effect-host|ambient/i);
      expect(existsSync(logPath)).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });

  test("upsertBatchJobRow / appendBatchJobRows refuse under EffectHost-on", async () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-batch-eh-");
    dirs.push(workspace);
    const file = path.join(workspace, "job.jsonl");
    writeFileSync(
      file,
      `${JSON.stringify({ id: "r1", task: "t", status: "pending", updatedAt: new Date().toISOString() })}\n`,
    );
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      await expect(upsertBatchJobRow(file, "r1", { status: "done" }, workspace)).rejects.toThrow(
        /effect-host|ambient/i,
      );
      expect(() =>
        appendBatchJobRows(file, [{ id: "r2", task: "u", status: "pending", updatedAt: new Date().toISOString() }]),
      ).toThrow(/effect-host|ambient/i);
    } finally {
      restoreEnv(snap);
    }
  });
});
