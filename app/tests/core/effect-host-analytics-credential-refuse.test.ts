/**
 * Rulings 1179/1180 — analytics append skip + OAuth credential DB refuse
 * under EffectHost-on (no ambient Bun reopen).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import * as path from "node:path";
import { appendAnalyticsEvent } from "../../src/core/analytics-log";
import { deleteOAuthTokenDb, writeOAuthTokenDb } from "../../src/core/auth/credential-db";
import { workspaceStateDir } from "../../src/core/paths";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("analytics/credential EffectHost refuse (rulings 1179/1180)", () => {
  test("appendAnalyticsEvent skips under EffectHost-on", async () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-analytics-eh-");
    dirs.push(workspace);
    setEnv({
      HZ_EFFECT_HOST_KERNEL: "default",
      HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0",
      HZ_ANALYTICS_LOG: "1",
    });
    try {
      const written = await appendAnalyticsEvent({
        workspace,
        event: "session.start",
        sessionId: "s1",
      });
      expect(written).toBeUndefined();
      expect(existsSync(path.join(workspaceStateDir(workspace), "analytics.ndjson"))).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });

  test("writeOAuthTokenDb throws under EffectHost-on", () => {
    const snap = snapshotEnv();
    const home = tempDir("hz-oauth-db-eh-");
    dirs.push(home);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      expect(() =>
        writeOAuthTokenDb(
          {
            provider: "test",
            accessToken: "tok",
            obtainedAt: new Date().toISOString(),
          },
          home,
        ),
      ).toThrow(/effect-host|ambient/i);
    } finally {
      restoreEnv(snap);
    }
  });

  test("deleteOAuthTokenDb returns false under EffectHost-on", () => {
    const snap = snapshotEnv();
    const home = tempDir("hz-oauth-del-eh-");
    dirs.push(home);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      expect(deleteOAuthTokenDb("test", home)).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });
});
