/**
 * Ruling 1158 — grow --dream under EffectHost-on routes OwnerLog write
 * (or refuses); never ambient Bun writeFileSync reopen.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, rmSync } from "node:fs";
import * as path from "node:path";
import { runGrowCli, type GrowCliIo } from "../../src/grow";
import { stateRoot } from "../../src/core/paths";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function capture(): { lines: string[]; errors: string[]; io: GrowCliIo } {
  const lines: string[] = [];
  const errors: string[] = [];
  return { lines, errors, io: { out: (l) => lines.push(l), err: (l) => errors.push(l) } };
}

describe("grow --dream EffectHost OwnerLog (ruling 1158)", () => {
  test(
    "EffectHost-on dream routes or refuses — never silent ambient Bun plan write reopen",
    async () => {
      const snap = snapshotEnv();
      const workspace = tempDir("hz-grow-dream-eh-");
      dirs.push(workspace);
      setEnv({
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "0",
        HZ_HUMAN_PRINCIPAL_STRICT: "0",
        HZ_EFFECT_HOST_EDIT_REPAIR: "0",
        HZ_MEMORY_DREAM: "0",
      });
      try {
        const dream = capture();
        const code = await runGrowCli(["--dream", "--workspace", workspace], dream.io, {
          workspace,
        });
        const dreamDir = path.join(stateRoot(workspace), "dream");
        const plans = existsSync(dreamDir)
          ? readdirSync(dreamDir).filter((n) => n.startsWith("plan-"))
          : [];
        if (code === 0) {
          expect(dream.lines.some((l) => l.includes("grow --dream:") && l.includes("plan-"))).toBe(
            true,
          );
          expect(plans.length).toBe(1);
        } else {
          expect(code).toBe(1);
          expect(dream.errors.join("\n")).toMatch(/effect-host|refused|kernel|ambient/i);
          expect(plans).toEqual([]);
        }
      } finally {
        restoreEnv(snap);
      }
    },
    60_000,
  );
});
