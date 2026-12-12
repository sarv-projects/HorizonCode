/**
 * Ruling 1164 — .hzs export under EffectHost-on routes OwnerLog via
 * writeSessionArchiveGuarded (or refuses); writeSessionArchive library ambient refuses.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import {
  defaultHzsExportPath,
  writeSessionArchive,
  writeSessionArchiveGuarded,
} from "../../src/core/archive";
import { SessionStore } from "../../src/core/session";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe(".hzs export EffectHost OwnerLog (ruling 1164)", () => {
  test("writeSessionArchive throws under EffectHost-on", () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-hzs-lib-eh-");
    dirs.push(workspace);
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      const store = new SessionStore(workspace);
      const session = store.createSession("hzs-lib");
      store.appendMessage(session.id, { role: "user", content: "hi" });
      store.close();
      expect(() => writeSessionArchive(workspace, session.id)).toThrow(
        /effect-host|ambient|writeSessionArchiveGuarded/i,
      );
      expect(existsSync(defaultHzsExportPath(workspace, session.id))).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });

  test(
    "writeSessionArchiveGuarded routes or refuses under EffectHost-on",
    async () => {
      const snap = snapshotEnv();
      const workspace = tempDir("hz-hzs-guarded-eh-");
      dirs.push(workspace);
      setEnv({
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "0",
        HZ_HUMAN_PRINCIPAL_STRICT: "0",
        HZ_EFFECT_HOST_EDIT_REPAIR: "0",
      });
      try {
        const store = new SessionStore(workspace);
        const session = store.createSession("hzs-guarded");
        store.appendMessage(session.id, { role: "user", content: "hi" });
        store.close();
        const target = defaultHzsExportPath(workspace, session.id);
        try {
          const result = await writeSessionArchiveGuarded(workspace, session.id);
          expect(result.path).toBe(target);
          expect(existsSync(target)).toBe(true);
        } catch (err) {
          expect(String(err)).toMatch(/effect-host|refused|kernel|ambient/i);
          expect(existsSync(target)).toBe(false);
        }
      } finally {
        restoreEnv(snap);
      }
    },
    60_000,
  );
});
