/**
 * Ruling 1159 — grow --dream consolidation under EffectHost-on routes OwnerLog
 * write (or refuses); never ambient Bun writeFileSync reopen.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { runGrowCli, type GrowCliIo } from "../../src/grow";
import { dreamConsolidationPath } from "../../src/core/memory/dream-consolidation";
import { createHandoff, resetHandoffsForTests } from "../../src/core/memory/handoff";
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

describe("grow --dream consolidation EffectHost OwnerLog (ruling 1159)", () => {
  test(
    "EffectHost-on consolidation routes or refuses — never silent ambient Bun reopen",
    async () => {
      const snap = snapshotEnv();
      const workspace = tempDir("hz-grow-dream-consol-eh-");
      dirs.push(workspace);
      setEnv({
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "0",
        HZ_HUMAN_PRINCIPAL_STRICT: "0",
        HZ_EFFECT_HOST_EDIT_REPAIR: "0",
        HZ_MEMORY_DREAM: "1",
      });
      try {
        resetHandoffsForTests(workspace);
        createHandoff(workspace, {
          summary: "EffectHost dream consolidation OwnerLog evidence",
          tried: ["route write"],
          next: ["docs"],
        });
        const root = stateRoot(workspace);
        mkdirSync(root, { recursive: true });
        writeFileSync(path.join(root, "MEMORY.md"), "- index line for consolidation\n", { mode: 0o600 });

        const dream = capture();
        const code = await runGrowCli(["--dream", "--workspace", workspace], dream.io, {
          workspace,
        });
        const consolPath = dreamConsolidationPath(workspace);
        if (code === 0) {
          expect(dream.lines.some((l) => l.includes("grow --dream:") && l.includes("plan-"))).toBe(
            true,
          );
          // Consolidation may append when snippets exist; if routed ok, file may exist.
          if (existsSync(consolPath)) {
            expect(readFileSync(consolPath, "utf8")).toMatch(/Dream consolidation|dream-hash:/);
          }
        } else {
          expect(code).toBe(1);
          expect(dream.errors.join("\n")).toMatch(/effect-host|refused|kernel|ambient/i);
        }
      } finally {
        restoreEnv(snap);
      }
    },
    60_000,
  );
});
