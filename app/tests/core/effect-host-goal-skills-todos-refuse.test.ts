/**
 * Rulings 1185/1186 — session-goal / verified-skill refuse + durable-todos skip
 * under EffectHost-on.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import * as path from "node:path";
import { recordLastDurableBranch, saveBranchTodos } from "../../src/core/durable-todos";
import { writeSessionGoal } from "../../src/core/session-goal";
import { saveVerifiedSkill } from "../../src/core/skills";
import { stateRoot } from "../../src/core/paths";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("goal/skills/todos EffectHost refuse (rulings 1185/1186)", () => {
  test("writeSessionGoal throws under EffectHost-on", () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-goal-eh-");
    dirs.push(workspace);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      expect(() => writeSessionGoal(workspace, "sess-1", "ship P0")).toThrow(/effect-host|ambient/i);
      expect(existsSync(path.join(stateRoot(workspace), "goals", "sess-1.json"))).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });

  test("saveVerifiedSkill throws under EffectHost-on", () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-skill-eh-");
    dirs.push(workspace);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      expect(() =>
        saveVerifiedSkill(workspace, {
          name: "demo-skill",
          description: "demo",
          script: "export const x = 1;\n",
          language: "ts",
        }),
      ).toThrow(/effect-host|ambient/i);
      expect(existsSync(path.join(workspace, ".hz", "state", "skills", "demo-skill"))).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });

  test("durable todos / branch-track skip under EffectHost-on", async () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-todos-eh-");
    dirs.push(workspace);
    setEnv({
      HZ_EFFECT_HOST_KERNEL: "default",
      HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0",
      HZ_TODO_DURABLE: "1",
    });
    try {
      saveBranchTodos(workspace, "main", [{ id: "t1", text: "x", done: false }]);
      const refused = await recordLastDurableBranch(workspace, "main");
      expect(refused).toBeUndefined();
      expect(existsSync(path.join(stateRoot(workspace), "durable-todo-branch.json"))).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });
});
