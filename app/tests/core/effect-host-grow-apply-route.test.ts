/**
 * Ruling 1157 — grow --apply under EffectHost-on routes OwnerLog write
 * (or refuses); never ambient Bun writeAtomic reopen.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import * as path from "node:path";
import { libraryEntryPath, runGrowCli, type GrowCliIo } from "../../src/grow";
import { recordPostmortem } from "../../src/core/postmortem";
import { proposalsFilePath, type StoredProposalRow } from "../../src/core/curator";
import { readLines, restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function capture(): { lines: string[]; errors: string[]; io: GrowCliIo } {
  const lines: string[] = [];
  const errors: string[] = [];
  return { lines, errors, io: { out: (l) => lines.push(l), err: (l) => errors.push(l) } };
}

describe("grow --apply EffectHost OwnerLog (ruling 1157)", () => {
  test(
    "EffectHost-on apply routes or refuses — never silent ambient Bun write reopen",
    async () => {
      const snap = snapshotEnv();
      const workspace = tempDir("hz-grow-eh-");
      dirs.push(workspace);
      const stateDir = path.join(workspace, ".hz", "state");
      // Fixture writes (postmortem + curator) stay EffectHost-off — ambient refuse
      // for those helpers is **1201**/**1202**. EffectHost-on applies only to --apply.
      setEnv({
        HZ_EFFECT_HOST_KERNEL: "off",
        HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "0",
        HZ_HUMAN_PRINCIPAL_STRICT: "0",
        HZ_EFFECT_HOST_EDIT_REPAIR: "0",
      });
      try {
        await recordPostmortem({
          stateDir,
          sessionId: "sess-grow-eh",
          terminal: "failed",
          detail: "provider_error",
          transcript: [
            { seq: 1, role: "user", text: "Fix the parser" },
            { seq: 2, role: "assistant", text: "on it" },
          ],
          toolCalls: ["read", "edit"],
          failureClass: "provider_error",
          now: 1_760_000_000_000,
        });
        const curate = capture();
        expect(await runGrowCli(["--from-postmortems"], curate.io, { workspace, stateDir })).toBe(0);
        const lines = readLines(proposalsFilePath(stateDir));
        expect(lines.length).toBe(1);
        const row = JSON.parse(lines[0] as string) as StoredProposalRow;
        const target = libraryEntryPath(stateDir, row);

        setEnv({
          HZ_EFFECT_HOST_KERNEL: "default",
          HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0",
          HZ_EFFECT_HOST_KERNEL_EXTENDED: "0",
          HZ_HUMAN_PRINCIPAL_STRICT: "0",
          HZ_EFFECT_HOST_EDIT_REPAIR: "0",
        });
        const apply = capture();
        const code = await runGrowCli(["--apply", row.digest, "--yes"], apply.io, { workspace, stateDir });
        if (code === 0) {
          expect(existsSync(target)).toBe(true);
          expect(readFileSync(target, "utf8")).toContain(row.title);
        } else {
          expect(code).toBe(1);
          expect(apply.errors.join("\n")).toMatch(/effect-host|refused|kernel|ambient/i);
          expect(existsSync(target)).toBe(false);
        }
      } finally {
        restoreEnv(snap);
      }
    },
    60_000,
  );
});
