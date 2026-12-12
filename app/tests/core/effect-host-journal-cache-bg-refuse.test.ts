/**
 * Rulings 1193–1195 — change-journal/codemode-kv refuse; repo-map/symbol-graph/
 * cochange refuse; shell-auto-background spill skip under EffectHost-on.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import * as path from "node:path";
import { beginBackgroundCapture } from "../../src/core/shell-auto-background";
import {
  bindJournalWorkspace,
  journalPath,
  recordChange,
  __resetJournalForTests,
} from "../../src/tools/change-journal";
import { CodemodeSessionKv, codemodeKvPath } from "../../src/tools/codemode-kv";
import { saveRepoMapIndex, repoMapCachePath } from "../../src/tools/repo-map-cache";
import { saveSymbolGraph, symbolGraphCachePath } from "../../src/tools/symbol-graph";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  __resetJournalForTests();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("journal/cache/bg EffectHost refuse (rulings 1193–1195)", () => {
  test("recordChange / CodemodeSessionKv refuse under EffectHost-on", () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-journal-eh-");
    dirs.push(workspace);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      bindJournalWorkspace("sess-j", workspace);
      expect(() =>
        recordChange("sess-j", {
          path: path.join(workspace, "a.txt"),
          rel: "a.txt",
          before: "old",
          at: Date.now(),
        }),
      ).toThrow(/effect-host|ambient/i);
      expect(existsSync(journalPath(workspace))).toBe(false);

      const kv = new CodemodeSessionKv(workspace, "sess-j");
      expect(() => kv.set("k", "v")).toThrow(/effect-host|ambient/i);
      expect(existsSync(codemodeKvPath(workspace, "sess-j"))).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });

  test("saveRepoMapIndex / saveSymbolGraph refuse under EffectHost-on", () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-cache-eh-");
    dirs.push(workspace);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      const mapFile = repoMapCachePath(workspace);
      const mapSave = saveRepoMapIndex(
        mapFile,
        new Map([
          [
            "a.ts",
            {
              mtimeMs: 1,
              size: 1,
              defs: ["Foo"],
              exported: [true],
              refs: { Foo: 1 },
            },
          ],
        ]),
      );
      expect(mapSave.ok).toBe(false);
      expect(mapSave.reason).toMatch(/effect-host|ambient/i);
      expect(existsSync(mapFile)).toBe(false);

      const graphFile = symbolGraphCachePath(workspace);
      const graphSave = saveSymbolGraph(graphFile, { version: 1, symbols: {} });
      expect(graphSave.ok).toBe(false);
      expect(graphSave.reason).toMatch(/effect-host|ambient/i);
      expect(existsSync(graphFile)).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });

  test("beginBackgroundCapture skips disk spill under EffectHost-on", () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-bg-eh-");
    dirs.push(workspace);
    const logPath = path.join(workspace, "bg.log");
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      beginBackgroundCapture({
        pid: 424242,
        sessionId: "s1",
        cwd: workspace,
        logPath,
        startedAtMs: Date.now(),
        initialOutput: "hello",
      });
      expect(existsSync(logPath)).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });
});
