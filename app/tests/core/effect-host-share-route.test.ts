/**
 * Ruling 1160 — hzcode share under EffectHost-on routes OwnerLog write
 * (or refuses); never ambient Bun writeFileSync reopen.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { SessionStore } from "../../src/core/session";
import { stateRoot } from "../../src/core/paths";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("hzcode share EffectHost OwnerLog (ruling 1160)", () => {
  test(
    "EffectHost-on share routes or refuses — never silent ambient Bun export reopen",
    () => {
      const snap = snapshotEnv();
      const workspace = tempDir("hz-share-eh-");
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
        const session = store.createSession("Share EffectHost");
        store.appendMessage(session.id, { role: "user", content: "hello share" });
        store.close();

        const appDir = path.resolve(import.meta.dir, "..", "..");
        const res = spawnSync(
          process.execPath,
          ["--no-env-file", "src/main.ts", "share", session.id, "--workspace", workspace],
          {
            cwd: appDir,
            encoding: "utf8",
            env: { ...process.env },
          },
        );
        const exportDir = path.join(stateRoot(workspace), "exports");
        const exported =
          existsSync(exportDir) &&
          // default path includes session id
          existsSync(path.join(exportDir, `replay-${session.id}.html`));
        if (res.status === 0) {
          expect(res.stdout).toMatch(/exported session replay/i);
          expect(exported).toBe(true);
        } else {
          expect(res.status).toBe(1);
          expect(`${res.stdout}\n${res.stderr}`).toMatch(/effect-host|refused|kernel|ambient/i);
          expect(exported).toBe(false);
        }
      } finally {
        restoreEnv(snap);
      }
    },
    60_000,
  );
});
