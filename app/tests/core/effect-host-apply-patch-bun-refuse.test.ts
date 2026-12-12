/**
 * Ruling 1208 — apply_patch Bun execute path refuses under EffectHost-on
 * (direct tool.execute reopen closed; loop kernel route remains).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { applyPatchTool } from "../../src/tools/apply-patch";
import { mockToolContext } from "../tools/helpers";
import { restoreEnv, setEnv, snapshotEnv, tempDir } from "./helpers";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("apply_patch Bun EffectHost refuse (ruling 1208)", () => {
  test("tool.execute refuses ambient Bun under EffectHost-on", async () => {
    const snap = snapshotEnv();
    const workspace = tempDir("hz-ap-eh-");
    dirs.push(workspace);
    const target = path.join(workspace, "a.txt");
    writeFileSync(target, "hello\n", "utf8");
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default", HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0" });
    try {
      const ctx = mockToolContext({ cwd: workspace, workspace });
      const r = await applyPatchTool.execute(
        {
          input: "*** Begin Patch\n*** Update File: a.txt\n@@\n-hello\n+world\n*** End Patch\n",
        },
        ctx,
      );
      expect(r.ok).toBe(false);
      expect(r.error ?? r.output).toMatch(/effect-host|ambient/i);
      expect(existsSync(target)).toBe(true);
    } finally {
      restoreEnv(snap);
    }
  });
});
