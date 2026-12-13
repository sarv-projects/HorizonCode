/**
 * skills-crystallize-route.test.ts — kernel-routed skill crystallize
 * (ruling **1294**): under EffectHost-on the verified-skill write goes
 * through the OwnerLog fs.write route instead of the refused ambient path.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { sha256Hex } from "../../src/contracts";
import type { KernelClient } from "../../src/core/kernel-client";
import { saveVerifiedSkillViaKernel } from "../../src/core/skills";
import { cleanupTemps, tempDir } from "./helpers";

afterAll(() => {
  cleanupTemps();
});

/** Fake trusted kernel whose fs.write really lands bytes (mirrors the route). */
function fakeKernel(verdict: "settled" | "unknown" = "settled"): KernelClient {
  return {
    executeEffect: async (params: {
      effectId: string;
      sandboxRoot: string;
      dispatch: { kind: string; spec?: Record<string, unknown> };
    }) => {
      const spec = params.dispatch.spec ?? {};
      const text = String(spec.text ?? "");
      if (verdict === "settled") {
        const abs = path.join(params.sandboxRoot, String(spec.path));
        mkdirSync(path.dirname(abs), { recursive: true });
        const { writeFileSync } = await import("node:fs");
        writeFileSync(abs, text, "utf8");
      }
      return {
        verdict,
        effectId: params.effectId,
        phases: ["allow", "execute", "observe"],
        ...(verdict === "settled" ? { contentDigest: sha256Hex(text) } : {}),
      };
    },
  } as unknown as KernelClient;
}

describe("saveVerifiedSkillViaKernel (1294)", () => {
  test("writes SKILL.md + scripts/run.ts through the kernel route under EffectHost-on", async () => {
    const prev = process.env.HZ_EFFECT_HOST_KERNEL;
    process.env.HZ_EFFECT_HOST_KERNEL = "1";
    try {
      const workspace = tempDir("hz-skill-crystallize-");
      const saved = await saveVerifiedSkillViaKernel(fakeKernel(), workspace, "s-skill", {
        name: "demo-skill",
        description: "Demo save",
        script: "export const x = 1;\n",
      });
      expect(readFileSync(saved.skillMdPath, "utf8")).toContain("name: demo-skill");
      expect(readFileSync(saved.skillMdPath, "utf8")).toContain("export const x = 1;");
      expect(readFileSync(saved.scriptPath, "utf8")).toBe("export const x = 1;\n");
      expect(existsSync(saved.skillDir)).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.HZ_EFFECT_HOST_KERNEL;
      else process.env.HZ_EFFECT_HOST_KERNEL = prev;
    }
  });

  test("invalid name refuses identically to the sync path", async () => {
    const workspace = tempDir("hz-skill-crystallize-bad-");
    await expect(
      saveVerifiedSkillViaKernel(fakeKernel(), workspace, "s-skill", {
        name: "Bad_Name!",
        description: "x",
        script: "y",
      }),
    ).rejects.toThrow("invalid skill name");
  });

  test("kernel unknown verdict fails the crystallize", async () => {
    const workspace = tempDir("hz-skill-crystallize-unknown-");
    await expect(
      saveVerifiedSkillViaKernel(fakeKernel("unknown"), workspace, "s-skill", {
        name: "demo-skill",
        description: "x",
        script: "y",
      }),
    ).rejects.toThrow();
  });
});
