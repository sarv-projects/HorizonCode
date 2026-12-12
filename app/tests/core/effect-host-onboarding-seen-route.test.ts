/**
 * Ruling 1174 — markOnboardingSeen under EffectHost-on routes OwnerLog
 * (or refuses); never ambient Bun writeFileSync reopen.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import {
  hasSeenOnboarding,
  markOnboardingSeen,
  onboardingSeenFile,
} from "../../src/core/onboarding-state";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("markOnboardingSeen EffectHost OwnerLog (ruling 1174)", () => {
  test(
    "EffectHost-on routes or refuses — never silent ambient Bun reopen",
    async () => {
      const snap = snapshotEnv();
      const workspace = tempDir("hz-onboard-eh-");
      dirs.push(workspace);
      setEnv({
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "0",
        HZ_HUMAN_PRINCIPAL_STRICT: "0",
        HZ_EFFECT_HOST_EDIT_REPAIR: "0",
      });
      try {
        const refused = await markOnboardingSeen(workspace);
        const file = onboardingSeenFile(workspace);
        if (refused === undefined) {
          expect(existsSync(file)).toBe(true);
          expect(hasSeenOnboarding(workspace)).toBe(true);
        } else {
          expect(refused).toMatch(/effect-host|refused|kernel|ambient/i);
          expect(existsSync(file)).toBe(false);
        }
      } finally {
        restoreEnv(snap);
      }
    },
    60_000,
  );
});
