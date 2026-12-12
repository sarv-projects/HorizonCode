/**
 * Ruling 1172 — saveTrustStore under EffectHost-on refuses ambient Bun
 * home-path write.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import * as path from "node:path";
import { saveTrustStore, trustStorePath } from "../../src/core/trust";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("saveTrustStore EffectHost refuse (ruling 1172)", () => {
  test("EffectHost-on returns refuse string and does not write", async () => {
    const snap = snapshotEnv();
    const home = tempDir("hz-trust-eh-");
    dirs.push(home);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      const refused = await saveTrustStore(home, { version: 1, records: [] });
      expect(refused).toMatch(/effect-host|ambient/i);
      expect(existsSync(trustStorePath(home))).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });
});
