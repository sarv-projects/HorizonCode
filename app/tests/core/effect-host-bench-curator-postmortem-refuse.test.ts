/**
 * Rulings 1198–1202 — bench mergeArmRows early refuse; OAuth store early refuse;
 * compaction ledger skip; curator/archive refuse; postmortem refuse under EffectHost-on.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import * as path from "node:path";
import { writeOAuthToken, oauthTokenPath } from "../../src/core/auth/store";
import { executeBenchmarkArms } from "../../src/core/bench-execution";
import { appendCompactionRecord, compactionsLedgerPath } from "../../src/core/compaction-journal";
import { curate, proposalsFilePath } from "../../src/core/curator";
import { appendArchiveArtifacts, curatorArchivePath } from "../../src/core/curator-archive";
import { ensureMemoryBankNotesDir, memoryBankNotesDir } from "../../src/core/curator-apply";
import { recordPostmortem, postmortemsDir } from "../../src/core/postmortem";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("bench/curator/postmortem EffectHost refuse (rulings 1198–1202)", () => {
  test("executeBenchmarkArms merge refuses before mkdir under EffectHost-on", async () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-bench-eh-");
    dirs.push(workspace);
    const file = path.join(workspace, "job.jsonl");
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      await expect(
        executeBenchmarkArms({
          file,
          arms: [{ arm: "a", tasks: ["t1"] }],
          execute: async () => ({ status: "done" as const }),
        }),
      ).rejects.toThrow(/effect-host|ambient/i);
      // No empty file create from mergeArmRows before refuse.
      expect(existsSync(file)).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });

  test("ensureMemoryBankNotesDir skips mkdir under EffectHost-on", () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-notes-eh-");
    dirs.push(workspace);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      const dir = ensureMemoryBankNotesDir(workspace);
      expect(dir).toBe(memoryBankNotesDir(workspace));
      expect(existsSync(dir)).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });

  test("writeOAuthToken refuses before legacy-dir mkdir under EffectHost-on", async () => {
    const snap = snapshotEnv();
    const home = tempDir("hz-oauth-store-eh-");
    dirs.push(home);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      await expect(
        writeOAuthToken(
          {
            provider: "test",
            accessToken: "tok",
            obtainedAt: new Date().toISOString(),
          },
          home,
        ),
      ).rejects.toThrow(/effect-host|ambient/i);
      expect(existsSync(path.dirname(oauthTokenPath("test", home)))).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });

  test("appendCompactionRecord skips under EffectHost-on", () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-compact-eh-");
    dirs.push(workspace);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      const out = appendCompactionRecord(workspace, {
        trigger: "history-window",
        tokensBefore: 100,
        tokensAfter: 50,
        dropped: 10,
        kept: 5,
        window: 20,
        summaryDigest: "a".repeat(64),
      });
      expect(out).toBeUndefined();
      expect(existsSync(compactionsLedgerPath(workspace))).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });

  test("curate / appendArchiveArtifacts refuse under EffectHost-on", () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-curator-eh-");
    dirs.push(workspace);
    const stateDir = path.join(workspace, ".hz", "state");
    mkdirSync(stateDir, { recursive: true });
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      expect(() =>
        curate(
          [
            {
              kind: "memory",
              title: "t",
              body: "b",
              evidence: [],
              reads: [],
            },
          ],
          { stateDir },
        ),
      ).toThrow(/effect-host|ambient/i);
      expect(existsSync(proposalsFilePath(stateDir))).toBe(false);

      expect(() =>
        appendArchiveArtifacts(stateDir, {
          rows: [],
          pins: {},
        }),
      ).toThrow(/effect-host|ambient/i);
      expect(existsSync(curatorArchivePath(stateDir))).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });

  test("recordPostmortem refuses under EffectHost-on", async () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-pm-eh-");
    dirs.push(workspace);
    const stateDir = path.join(workspace, ".hz", "state");
    mkdirSync(stateDir, { recursive: true });
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      await expect(
        recordPostmortem({
          stateDir,
          sessionId: "s1",
          terminal: "failed",
          detail: "provider_error",
          transcript: [{ seq: 1, role: "user", text: "task" }],
          toolCalls: [],
          failureClass: "provider_error",
          now: 1_700_000_000_000,
        }),
      ).rejects.toThrow(/effect-host|ambient/i);
      expect(existsSync(postmortemsDir(stateDir))).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });
});
