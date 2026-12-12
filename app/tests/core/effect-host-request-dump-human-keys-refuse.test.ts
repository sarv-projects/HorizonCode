/**
 * Rulings 1181/1182 — request-dump skip + human key create refuse under EffectHost-on.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import * as path from "node:path";
import { loadOrCreateHumanKeyPair, humanKeyPaths } from "../../src/core/human-principal-keys";
import { maybeDumpProviderRequest } from "../../src/core/providers/request-dump";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("request-dump / human-keys EffectHost refuse (rulings 1181/1182)", () => {
  test("maybeDumpProviderRequest skips under EffectHost-on", async () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-req-dump-eh-");
    dirs.push(workspace);
    const dump = path.join(workspace, "requests.ndjson");
    setEnv({
      HZ_EFFECT_HOST_KERNEL: "default",
      HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0",
      HZ_DEBUG_REQUESTS: dump,
    });
    try {
      await maybeDumpProviderRequest("mock", { model: "x", messages: [] });
      expect(existsSync(dump)).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });

  test("loadOrCreateHumanKeyPair refuses create under EffectHost-on", () => {
    const snap = snapshotEnv();
    const home = tempDir("hz-human-keys-eh-");
    dirs.push(home);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      expect(() => loadOrCreateHumanKeyPair(home)).toThrow(/effect-host|ambient/i);
      const paths = humanKeyPaths(home);
      expect(existsSync(paths.privateKey)).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });
});
