/**
 * Rulings 1191/1192 — SpendLedger write refuse; MEMORY.md / auto-dream skip/refuse
 * under EffectHost-on.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import * as path from "node:path";
import { writeAutoDreamState } from "../../src/core/memory/auto-dream";
import { appendRememberedFactToMemoryIndex } from "../../src/core/memory/manifest";
import { SpendLedger } from "../../src/core/spend-ledger";
import { stateRoot } from "../../src/core/paths";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("spend/memory EffectHost refuse (rulings 1191/1192)", () => {
  test("SpendLedger.reserve fails closed under EffectHost-on", () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-spend-eh-");
    dirs.push(workspace);
    setEnv({
      HZ_EFFECT_HOST_KERNEL: "default",
      HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0",
      HZ_SPEND_LIMIT_USD: "1",
    });
    try {
      const ledger = new SpendLedger(workspace, { limitMicroUsd: 1_000_000 });
      expect(() => ledger.reserve(0.01, { note: "test" })).toThrow(/effect-host|ambient/i);
      expect(existsSync(path.join(stateRoot(workspace), "spend.json"))).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });

  test("appendRememberedFactToMemoryIndex skips under EffectHost-on", () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-mem-eh-");
    dirs.push(workspace);
    setEnv({
      HZ_EFFECT_HOST_KERNEL: "default",
      HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0",
      HZ_MEMORY_SYNC_MEMORY_MD: "1",
    });
    try {
      expect(appendRememberedFactToMemoryIndex(workspace, "remember this")).toBe("skipped");
      expect(existsSync(path.join(stateRoot(workspace), "MEMORY.md"))).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });

  test("writeAutoDreamState throws under EffectHost-on", () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-autodream-eh-");
    dirs.push(workspace);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      expect(() =>
        writeAutoDreamState(workspace, {
          lastDreamAtMs: Date.now(),
          lastDreamAtIso: new Date().toISOString(),
          sessionsConsolidated: 0,
        }),
      ).toThrow(/effect-host|ambient/i);
    } finally {
      restoreEnv(snap);
    }
  });
});
