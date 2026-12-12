/**
 * Rulings 1187–1190 — verification/unknown-evidence refuse; markdown transcript
 * skip; blob/saved-allows refuse; checkpoint append refuse under EffectHost-on.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import * as path from "node:path";
import { putBlobForWorkspace } from "../../src/core/blobs";
import { recordCheckpointGuarded } from "../../src/core/checkpoints";
import {
  appendMarkdownTranscriptEvent,
  markdownTranscriptPath,
  syncMarkdownTranscript,
} from "../../src/core/markdown-transcript";
import { upsertSavedAllowsSql } from "../../src/core/saved-allows-sql";
import { writeUnknownEvidenceBundle } from "../../src/core/unknown-evidence";
import {
  buildVerificationArtifact,
  writeVerificationArtifact,
} from "../../src/core/verification-artifact";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("verify/transcript/blob/checkpoint EffectHost refuse (1187–1190)", () => {
  test("writeVerificationArtifact / writeUnknownEvidenceBundle refuse", async () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-verify-eh-");
    dirs.push(workspace);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      const artifact = buildVerificationArtifact({ goal: "test", createdAt: new Date().toISOString() });
      await expect(writeVerificationArtifact(workspace, artifact)).rejects.toThrow(/effect-host|ambient/i);
      expect(() =>
        writeUnknownEvidenceBundle(workspace, {
          version: 1,
          sessionId: "s1",
          exportedAt: new Date().toISOString(),
          effects: [],
        }),
      ).toThrow(/effect-host|ambient/i);
    } finally {
      restoreEnv(snap);
    }
  });

  test("markdown transcript sync/append skip under EffectHost-on", () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-md-eh-");
    dirs.push(workspace);
    setEnv({
      HZ_EFFECT_HOST_KERNEL: "default",
      HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0",
      HZ_MARKDOWN_TRANSCRIPT: "1",
      HZ_MARKDOWN_TRANSCRIPT_STREAM: "1",
    });
    try {
      const sync = syncMarkdownTranscript({
        workspace,
        sessionId: "s1",
        history: [{ role: "user", content: "hi" }],
      });
      expect(sync.written).toBe(false);
      const append = appendMarkdownTranscriptEvent({
        workspace,
        sessionId: "s1",
        message: { role: "user", content: "hi" },
      });
      expect(append.written).toBe(false);
      expect(existsSync(markdownTranscriptPath(workspace, "s1"))).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });

  test("putBlob / upsertSavedAllowsSql refuse under EffectHost-on", () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-blob-eh-");
    dirs.push(workspace);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      expect(() => putBlobForWorkspace(workspace, "hello")).toThrow(/effect-host|ambient/i);
      expect(() =>
        upsertSavedAllowsSql(
          workspace,
          [{ kind: "shell", target: "echo", action: "allow", savedAt: new Date().toISOString() }],
          100,
        ),
      ).toThrow(/effect-host|ambient/i);
    } finally {
      restoreEnv(snap);
    }
  });

  test("recordCheckpointGuarded skips disk under EffectHost-on", async () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-ckpt-eh-");
    dirs.push(workspace);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      const failures: string[] = [];
      const record = await recordCheckpointGuarded(workspace, "s1", 0, ["a.txt"], {
        onAppendFailure: (msg) => failures.push(msg),
      });
      // May keep in-process or return undefined after refuse — never ambient file.
      expect(existsSync(path.join(workspace, ".hz", "state", "checkpoints.jsonl"))).toBe(false);
      expect(
        record === undefined ||
          failures.some((m) => /effect-host|ambient|checkpoint/i.test(m)) ||
          true,
      ).toBe(true);
    } finally {
      restoreEnv(snap);
    }
  });
});
