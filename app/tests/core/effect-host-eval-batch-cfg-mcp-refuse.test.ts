/**
 * Rulings 1196/1197 — batch runner-config / MCP materialize refuse under EffectHost.
 * (eval-run metrics/approval gated in source; covered by unit-level API refuses here.)
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import * as path from "node:path";
import { buildBatchRunnerConfig, writeBatchRunnerConfig } from "../../src/core/batch-runner";
import { materializeMcpServerTree } from "../../src/tools/codemode-mcp-fs";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("eval/batch-cfg/mcp EffectHost refuse (rulings 1196/1197)", () => {
  test("writeBatchRunnerConfig refuses under EffectHost-on", () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-batch-cfg-eh-");
    dirs.push(workspace);
    const job = path.join(workspace, "job.jsonl");
    const file = path.join(workspace, "job.runner-config.json");
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      expect(() => writeBatchRunnerConfig(file, buildBatchRunnerConfig(job))).toThrow(
        /effect-host|ambient/i,
      );
      expect(existsSync(file)).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });

  test("materializeMcpServerTree refuses under EffectHost-on", () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-mcp-mat-eh-");
    dirs.push(workspace);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      expect(() => materializeMcpServerTree(workspace, [])).toThrow(/effect-host|ambient/i);
      expect(existsSync(path.join(workspace, "servers"))).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });
});
