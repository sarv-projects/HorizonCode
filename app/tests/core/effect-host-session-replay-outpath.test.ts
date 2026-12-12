/**
 * Ruling 1161 — exportSessionReplayHtml({ outPath }) under EffectHost-on
 * refuses ambient Bun write (hzcode share OwnerLog is the product path).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import * as path from "node:path";
import { exportSessionReplayHtml } from "../../src/core/session-replay";
import { SessionStore } from "../../src/core/session";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("exportSessionReplayHtml outPath EffectHost refuse (ruling 1161)", () => {
  test("EffectHost-on outPath throws and does not write", () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-replay-outpath-eh-");
    dirs.push(workspace);
    setEnv({
      HZ_EFFECT_HOST_KERNEL: "default",
      HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0",
    });
    try {
      const store = new SessionStore(workspace);
      const session = store.createSession("Replay outPath refuse");
      store.appendMessage(session.id, { role: "user", content: "hello" });
      store.close();
      const outPath = path.join(workspace, "replay-ambient.html");
      expect(() =>
        exportSessionReplayHtml({ workspace, sessionId: session.id, outPath }),
      ).toThrow(/effect-host|ambient|hzcode share/i);
      expect(existsSync(outPath)).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });
});
