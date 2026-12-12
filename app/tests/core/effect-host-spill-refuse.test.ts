/**
 * Ruling 1168 — writeSpillFile under EffectHost-on skips ambient Bun write
 * (best-effort; never throws).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import * as path from "node:path";
import { writeSpillFile } from "../../src/core/output-budget";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("writeSpillFile EffectHost refuse (ruling 1168)", () => {
  test("EffectHost-on skips ambient write and does not throw", () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-spill-eh-");
    dirs.push(workspace);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      const file = path.join(workspace, ".hz", "state", "blobs", "spill-eh.txt");
      expect(() => writeSpillFile({ file, contents: "spill-body\n" })).not.toThrow();
      expect(existsSync(file)).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });
});
