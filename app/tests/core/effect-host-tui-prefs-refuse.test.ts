/**
 * Ruling 1177 — saveSessionPreferences / saveModelPreferences under
 * EffectHost-on refuse ambient Bun home-path write.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import * as path from "node:path";
import { saveModelPreferences } from "../../src/tui/model-preferences";
import { saveSessionPreferences } from "../../src/tui/session-preferences";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("TUI prefs EffectHost refuse (ruling 1177)", () => {
  test("saveSessionPreferences refuses under EffectHost-on", () => {
    const snap = snapshotEnv();
    const home = tempDir("hz-sess-prefs-eh-");
    dirs.push(home);
    const file = path.join(home, ".config", "horizon", "session-prefs.json");
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      const ok = saveSessionPreferences({ pinned: ["s1"], allProjects: false }, file);
      expect(ok).toBe(false);
      expect(existsSync(file)).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });

  test("saveModelPreferences refuses under EffectHost-on", () => {
    const snap = snapshotEnv();
    const home = tempDir("hz-model-prefs-eh-");
    dirs.push(home);
    const file = path.join(home, ".config", "horizon", "model-prefs.json");
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      const ok = saveModelPreferences({ favorites: ["m1"], recent: ["m1"] }, file);
      expect(ok).toBe(false);
      expect(existsSync(file)).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });
});
