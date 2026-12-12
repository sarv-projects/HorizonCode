/**
 * Ruling 1171 — writeCatalogCache / writeCatalogCacheMeta under EffectHost-on
 * refuse ambient Bun home-path write.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import {
  catalogCacheMetaPath,
  catalogCachePath,
  writeCatalogCache,
  writeCatalogCacheMeta,
} from "../../src/core/catalog/catalog";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("catalog cache EffectHost refuse (ruling 1171)", () => {
  test("writeCatalogCache throws under EffectHost-on", () => {
    const snap = snapshotEnv();
    const home = tempDir("hz-catalog-eh-");
    dirs.push(home);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      expect(() =>
        writeCatalogCache(
          { providers: {} },
          { fetchedAt: new Date().toISOString(), source: "test" },
          home,
        ),
      ).toThrow(/effect-host|ambient/i);
      expect(existsSync(catalogCachePath(home))).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });

  test("writeCatalogCacheMeta throws under EffectHost-on", () => {
    const snap = snapshotEnv();
    const home = tempDir("hz-catalog-meta-eh-");
    dirs.push(home);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      expect(() =>
        writeCatalogCacheMeta(
          {
            fetchedAt: new Date().toISOString(),
            source: "test",
            providerCount: 0,
            modelCount: 0,
          },
          home,
        ),
      ).toThrow(/effect-host|ambient/i);
      expect(existsSync(catalogCacheMetaPath(home))).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });
});
