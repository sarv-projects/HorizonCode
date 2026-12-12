/**
 * Ruling 1173 — persistThemeMode / persistNotifyConfig under EffectHost-on
 * refuse ambient Bun home-path write.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import {
  defaultConfigPath,
  persistNotifyConfig,
  persistThemeMode,
} from "../../src/core/config";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("user config persist EffectHost refuse (ruling 1173)", () => {
  test("persistThemeMode refuses under EffectHost-on", async () => {
    const snap = snapshotEnv();
    const home = tempDir("hz-theme-eh-");
    dirs.push(home);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      const refused = await persistThemeMode("dark", home);
      expect(refused).toMatch(/effect-host|ambient/i);
      expect(existsSync(defaultConfigPath(home))).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });

  test("persistNotifyConfig refuses under EffectHost-on", async () => {
    const snap = snapshotEnv();
    const home = tempDir("hz-notify-eh-");
    dirs.push(home);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      const refused = await persistNotifyConfig({ enabled: false }, home);
      expect(refused).toMatch(/effect-host|ambient/i);
      expect(existsSync(defaultConfigPath(home))).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });
});
