/**
 * Ruling 1170 — bumpOAuthRefreshGeneration under EffectHost-on skips ambient
 * Bun home-path write (returns undefined).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import {
  bumpOAuthRefreshGeneration,
  oauthRefreshNotifyPath,
} from "../../src/core/auth/oauth-refresh-notify";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("bumpOAuthRefreshGeneration EffectHost refuse (ruling 1170)", () => {
  test("EffectHost-on returns undefined and does not write", async () => {
    const snap = snapshotEnv();
    const home = tempDir("hz-oauth-eh-home-");
    dirs.push(home);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      const next = await bumpOAuthRefreshGeneration("openai", home);
      expect(next).toBeUndefined();
      expect(existsSync(oauthRefreshNotifyPath("openai", home))).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });
});
