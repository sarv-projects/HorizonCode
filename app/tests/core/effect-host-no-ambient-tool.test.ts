/**
 * Ruling 653 — never-routable ambient tools refused under =default/=1.
 */

import { describe, expect, test } from "bun:test";
import {
  EFFECT_HOST_KERNEL_NO_AMBIENT_TOOL_NOTICE,
  effectHostDoctorPosture,
  effectHostNoAmbientToolPreflight,
} from "../../src/core/effect-host-posture";
import { restoreEnv, setEnv, snapshotEnv } from "./helpers";

describe("effectHostNoAmbientToolPreflight (ruling 653)", () => {
  test("refuses preview/agent/code_mode/MCP under =default and =1", () => {
    const snap = snapshotEnv();
    try {
      for (const mode of ["default", "1"] as const) {
        setEnv({ HZ_EFFECT_HOST_KERNEL: mode });
        for (const tool of ["preview", "code_mode", "shell_session"]) {
          const refusal = effectHostNoAmbientToolPreflight(tool);
          expect(refusal).toContain(EFFECT_HOST_KERNEL_NO_AMBIENT_TOOL_NOTICE);
          expect(refusal).toContain(tool);
        }
        // Ruling 1107: agent nested loop inherits EffectHost — not ambient refuse.
        expect(effectHostNoAmbientToolPreflight("agent")).toBeUndefined();
        // Ruling 1114: best_of_n race orchestration admits (worktree via shell tool).
        expect(effectHostNoAmbientToolPreflight("best_of_n")).toBeUndefined();
        // Ruling 1108: code_mode admits only under HZ_CODEMODE_EFFECT_HOST=1.
        expect(effectHostNoAmbientToolPreflight("code_mode")).toContain("code_mode");
        setEnv({ HZ_CODEMODE_EFFECT_HOST: "1" });
        expect(effectHostNoAmbientToolPreflight("code_mode")).toBeUndefined();
        setEnv({ HZ_CODEMODE_EFFECT_HOST: undefined });
        // Ruling 1106: preview status/stop are registry-only (no spawn).
        expect(effectHostNoAmbientToolPreflight("preview", process.env, { action: "status" })).toBeUndefined();
        expect(effectHostNoAmbientToolPreflight("preview", process.env, { action: "stop" })).toBeUndefined();
        expect(
          effectHostNoAmbientToolPreflight("preview", process.env, { action: "start", command: "npm run dev" }),
        ).toContain("preview");
        // Ruling 1109: shell_session close is registry-only; start/write still refuse.
        expect(effectHostNoAmbientToolPreflight("shell_session", process.env, { mode: "close" })).toBeUndefined();
        expect(
          effectHostNoAmbientToolPreflight("shell_session", process.env, { mode: "start", command: "bash" }),
        ).toContain("shell_session");
        expect(
          effectHostNoAmbientToolPreflight("shell_session", process.env, { mode: "write", sessionId: "s1", data: "x\n" }),
        ).toContain("shell_session");
        // Unregistered mcp__ is conservative-mutating → ruling **721**, not generic **653**.
        expect(effectHostNoAmbientToolPreflight("mcp__x__y")).toContain("OwnerLog-admitted");
        expect(effectHostNoAmbientToolPreflight("write")).toBeUndefined();
        expect(effectHostNoAmbientToolPreflight("read")).toBeUndefined();
        expect(effectHostNoAmbientToolPreflight("undo")).toBeUndefined();
      }
    } finally {
      restoreEnv(snap);
    }
  });

  test("inert when EffectHost off or require (require uses 649)", () => {
    const snap = snapshotEnv();
    try {
      setEnv({ HZ_EFFECT_HOST_KERNEL: undefined });
      expect(effectHostNoAmbientToolPreflight("preview")).toBeUndefined();
      setEnv({ HZ_EFFECT_HOST_KERNEL: "require" });
      expect(effectHostNoAmbientToolPreflight("preview")).toBeUndefined();
    } finally {
      restoreEnv(snap);
    }
  });

  test("doctor default names never-routable refuse", () => {
    const def = effectHostDoctorPosture({ HZ_EFFECT_HOST_KERNEL: "default" });
    expect(def.detail).toContain("653");
    expect(def.detail.toLowerCase()).toContain("never-routable");
  });
});
