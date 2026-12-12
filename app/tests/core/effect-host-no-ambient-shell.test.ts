/**
 * Ruling 652 — compound/interpreter shell refused when EffectHost is on
 * (=default/=1), not only under =require.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  EFFECT_HOST_KERNEL_NO_AMBIENT_SHELL_NOTICE,
  effectHostNoAmbientCompoundShellRefusal,
} from "../../src/core/effect-kernel-mutation-route";
import { effectHostDoctorPosture } from "../../src/core/effect-host-posture";
import { restoreEnv, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

describe("effectHostNoAmbientCompoundShellRefusal (ruling 652)", () => {
  let snap: EnvSnapshot;

  afterEach(() => {
    restoreEnv(snap);
  });

  test("refuses compound under =default and =1", () => {
    snap = snapshotEnv();
    for (const mode of ["default", "1"] as const) {
      setEnv({ HZ_EFFECT_HOST_KERNEL: mode });
      const refusal = effectHostNoAmbientCompoundShellRefusal(
        "shell",
        { command: "echo a && echo b" },
        false,
      );
      expect(refusal).toContain(EFFECT_HOST_KERNEL_NO_AMBIENT_SHELL_NOTICE);
      expect(refusal?.toLowerCase()).toContain("compound");
    }
  });

  test("refuses interpreter / metachar under =default", () => {
    snap = snapshotEnv();
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default" });
    expect(
      effectHostNoAmbientCompoundShellRefusal("shell", { command: "bash -c 'echo hi'" }, false),
    )?.toContain(EFFECT_HOST_KERNEL_NO_AMBIENT_SHELL_NOTICE);
    expect(
      effectHostNoAmbientCompoundShellRefusal("shell", { command: "echo $HOME" }, false),
    )?.toContain(EFFECT_HOST_KERNEL_NO_AMBIENT_SHELL_NOTICE);
  });

  test("inert when EffectHost off; defers to require path under =require", () => {
    snap = snapshotEnv();
    setEnv({ HZ_EFFECT_HOST_KERNEL: "0" });
    expect(
      effectHostNoAmbientCompoundShellRefusal("shell", { command: "echo a && echo b" }, false),
    ).toBeUndefined();
    setEnv({ HZ_EFFECT_HOST_KERNEL: undefined });
    expect(
      effectHostNoAmbientCompoundShellRefusal("shell", { command: "echo a && echo b" }, false),
    ).toBeUndefined();
    setEnv({ HZ_EFFECT_HOST_KERNEL: "require" });
    expect(
      effectHostNoAmbientCompoundShellRefusal("shell", { command: "echo a && echo b" }, false),
    ).toBeUndefined();
  });

  test("finite timeoutMs is OwnerLog-eligible; invalid timeoutMs still refuses ambient (997)", () => {
    snap = snapshotEnv();
    for (const mode of ["default", "1"] as const) {
      setEnv({ HZ_EFFECT_HOST_KERNEL: mode });
      // Valid deadline: not a compound miss — unrouted still fails closed as unavailable.
      const valid = effectHostNoAmbientCompoundShellRefusal(
        "shell",
        { command: "echo hi", timeoutMs: 1000 },
        false,
      );
      expect(valid).toContain(EFFECT_HOST_KERNEL_NO_AMBIENT_SHELL_NOTICE);
      expect(valid).toContain("kernel route unavailable");
      const invalid = effectHostNoAmbientCompoundShellRefusal(
        "shell",
        { command: "echo hi", timeoutMs: 50 },
        false,
      );
      expect(invalid).toContain(EFFECT_HOST_KERNEL_NO_AMBIENT_SHELL_NOTICE);
      expect(invalid).toMatch(/timeoutMs|1000|OwnerLog|deadline/i);
    }
  });

  test("refuses an unrouted simple shell under default/=1", () => {
    snap = snapshotEnv();
    for (const mode of ["default", "1"] as const) {
      setEnv({ HZ_EFFECT_HOST_KERNEL: mode });
      const refusal = effectHostNoAmbientCompoundShellRefusal("shell", { command: "echo hi" }, false);
      expect(refusal).toContain(EFFECT_HOST_KERNEL_NO_AMBIENT_SHELL_NOTICE);
      expect(refusal).toContain("kernel route unavailable");
    }
  });

  test("kernel-routed shell is not refused again", () => {
    snap = snapshotEnv();
    setEnv({ HZ_EFFECT_HOST_KERNEL: "default" });
    expect(
      effectHostNoAmbientCompoundShellRefusal("shell", { command: "echo hi" }, true),
    ).toBeUndefined();
  });

  test("doctor default posture names compound refuse when EffectHost on", () => {
    const def = effectHostDoctorPosture({ HZ_EFFECT_HOST_KERNEL: "default" });
    expect(def.detail.toLowerCase()).toContain("652");
    expect(def.detail.toLowerCase()).toContain("compound");
    expect(def.detail).toContain("957");
    expect(def.detail).toContain("958");
    expect(def.detail.toLowerCase()).not.toMatch(/compound.*fall back to ambient bun shell/i);
  });
});
