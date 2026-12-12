/**
 * Ruling 1175 — saveUserEnvVar under EffectHost-on refuses ambient Bun
 * home-path write (OwnerLog home route OPEN).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import * as path from "node:path";
import { saveUserEnvVar } from "../../src/core/config";
import { userConfigDir } from "../../src/core/paths";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("saveUserEnvVar EffectHost refuse (ruling 1175)", () => {
  test("refuses under EffectHost-on — no ambient Bun env file write", () => {
    const snap = snapshotEnv();
    const home = tempDir("hz-user-env-eh-");
    dirs.push(home);
    setEnv({
      HZ_EFFECT_HOST_KERNEL: "default",
      HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0",
    });
    try {
      const target: Record<string, string | undefined> = {};
      const res = saveUserEnvVar("HZ_TEST_KEY", "secret", { home, target });
      expect(res.saved).toBe(false);
      expect(res.error).toMatch(/effect-host|ambient/i);
      expect(existsSync(path.join(userConfigDir(home), "env"))).toBe(false);
      expect(target.HZ_TEST_KEY).toBeUndefined();
    } finally {
      restoreEnv(snap);
    }
  });
});
