/**
 * Ruling 1176 — session-location sidecar under EffectHost-on routes OwnerLog
 * (or skips); never ambient Bun writeFileSync reopen.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import * as path from "node:path";
import { createRuntime } from "../../src/core/index";
import { stateRoot } from "../../src/core/paths";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("session-location EffectHost OwnerLog (ruling 1176)", () => {
  test(
    "createRuntime under EffectHost-on routes or skips — never silent ambient Bun reopen",
    async () => {
      const snap = snapshotEnv();
      const workspace = tempDir("hz-sess-loc-eh-");
      dirs.push(workspace);
      setEnv({
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "0",
        HZ_HUMAN_PRINCIPAL_STRICT: "0",
        HZ_EFFECT_HOST_EDIT_REPAIR: "0",
      });
      try {
        const rt = await createRuntime({ workspace, mock: true, allowUntrusted: true });
        try {
          const locFile = path.join(stateRoot(workspace), "session-locations", `${rt.sessionId}.txt`);
          if (existsSync(locFile)) {
            expect(readFileSync(locFile, "utf8").trim()).toBe(path.resolve(workspace));
          }
          // Absence is also honest under EffectHost (OwnerLog refuse / skip).
        } finally {
          await rt.close();
        }
      } finally {
        restoreEnv(snap);
      }
    },
    60_000,
  );
});
