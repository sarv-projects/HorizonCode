/**
 * Rulings 1203–1204 — review-fork journal refuse; harness gitignore / legacy
 * migrate skip under EffectHost-on.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import {
  CANONICAL_WORKSPACE_DIR,
  ensureHarnessGitignore,
  workspaceStateFile,
} from "../../src/core/paths";
import {
  appendJournalEvent,
  reviewForkJournalPath,
} from "../../src/core/review-fork-journal";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("review-fork-journal/paths EffectHost refuse (rulings 1203–1204)", () => {
  test("appendJournalEvent refuses under EffectHost-on", () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-rfj-eh-");
    dirs.push(workspace);
    const stateDir = path.join(workspace, ".hz", "state");
    mkdirSync(stateDir, { recursive: true });
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      expect(() =>
        appendJournalEvent(stateDir, {
          v: 1,
          jobId: "rfj-test",
          transition: "reserved",
          at: new Date().toISOString(),
          reservationId: "r1",
          reserveUsd: 0.01,
        }),
      ).toThrow(/effect-host|ambient/i);
      expect(existsSync(reviewForkJournalPath(stateDir))).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });

  test("ensureHarnessGitignore skips write under EffectHost-on", () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-gitignore-eh-");
    dirs.push(workspace);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      const file = ensureHarnessGitignore(workspace);
      expect(file.endsWith(`${path.sep}.gitignore`)).toBe(true);
      expect(existsSync(file)).toBe(false);
      expect(existsSync(path.join(workspace, CANONICAL_WORKSPACE_DIR))).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });

  test("workspaceStateFile skips legacy migrate under EffectHost-on", () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-migrate-eh-");
    dirs.push(workspace);
    // Canonical layout: legacy bytes under `.hz/<name>` migrate into `.hz/state/`.
    const hz = path.join(workspace, CANONICAL_WORKSPACE_DIR);
    mkdirSync(hz, { recursive: true });
    const legacy = path.join(hz, "notes.txt");
    writeFileSync(legacy, "legacy\n", "utf8");
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      const target = workspaceStateFile(workspace, "notes.txt");
      expect(target).toContain(`${path.sep}state${path.sep}notes.txt`);
      expect(existsSync(target)).toBe(false);
      expect(existsSync(legacy)).toBe(true);
    } finally {
      restoreEnv(snap);
    }
  });
});
