/**
 * Ruling 1162 — library writeDreamPlan / runDreamConsolidation under EffectHost-on
 * refuse ambient Bun write (product path remains grow --dream OwnerLog).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { writeDreamPlan } from "../../src/core/memory/dream";
import {
  dreamConsolidationPath,
  runDreamConsolidation,
} from "../../src/core/memory/dream-consolidation";
import { createHandoff, resetHandoffsForTests } from "../../src/core/memory/handoff";
import { stateRoot } from "../../src/core/paths";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("dream library EffectHost refuse (ruling 1162)", () => {
  test("writeDreamPlan throws under EffectHost-on and does not write", () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-write-dream-plan-eh-");
    dirs.push(workspace);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      mkdirSync(stateRoot(workspace), { recursive: true });
      expect(() => writeDreamPlan(workspace)).toThrow(/effect-host|ambient|grow --dream/i);
      const dreamDir = path.join(stateRoot(workspace), "dream");
      expect(existsSync(dreamDir) ? true : false).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });

  test("runDreamConsolidation write throws under EffectHost-on", () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-dream-consol-lib-eh-");
    dirs.push(workspace);
    setEnv({
      HZ_EFFECT_HOST_KERNEL: "default",
      HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0",
      HZ_MEMORY_DREAM: "1",
    });
    try {
      resetHandoffsForTests(workspace);
      createHandoff(workspace, {
        summary: "library consolidation refuse evidence",
        tried: ["a"],
        next: ["b"],
      });
      const root = stateRoot(workspace);
      mkdirSync(root, { recursive: true });
      writeFileSync(path.join(root, "MEMORY.md"), "- fact\n", { mode: 0o600 });
      expect(() => runDreamConsolidation(workspace, { dryRun: false })).toThrow(
        /effect-host|ambient|grow --dream/i,
      );
      expect(existsSync(dreamConsolidationPath(workspace))).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });
});
