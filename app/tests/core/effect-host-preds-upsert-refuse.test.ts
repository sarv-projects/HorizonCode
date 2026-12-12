/**
 * Ruling 1167 — upsertPredsRecord under EffectHost-on refuses ambient Bun write.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import * as path from "node:path";
import { upsertPredsRecord } from "../../src/core/preds-writer";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("upsertPredsRecord EffectHost refuse (ruling 1167)", () => {
  test("EffectHost-on throws and does not write", () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-preds-eh-");
    dirs.push(workspace);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      const file = path.join(workspace, "preds.json");
      expect(() =>
        upsertPredsRecord(file, {
          model_name_or_path: "m",
          instance_id: "i1",
          model_patch: "diff",
        }),
      ).toThrow(/effect-host|ambient/i);
      expect(existsSync(file)).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });
});
