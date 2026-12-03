import { afterEach, describe, expect, test } from "bun:test";
import {
  applyEffectHostKernelFromUserConfig,
  applyEffectHostKernelRegulatedRequire,
  applyEffectHostKernelSandboxDefault,
  applyEffectHostKernelTrustedDefault,
  applyEffectHostKernelTrustedRequire,
  applyR170SqliteBarrierFromEffectHostRequire,
  applyR172KeyedFromEffectHostRequire,
  applyNoAmbientFallbackFromEffectHostRequire,
  parseEffectHostKernelConfig,
  sandboxWrapActiveForEffectHost,
} from "../../src/core/effect-host-runtime";
import { effectHostKernelMode } from "../../src/core/effect-kernel-mutation-route";
import { restoreEnv, setEnv, snapshotEnv } from "./helpers";

describe("effect-host-runtime (ruling 340)", () => {
  test("parseEffectHostKernelConfig", () => {
    expect(parseEffectHostKernelConfig("default")).toBe("default");
    expect(parseEffectHostKernelConfig("require")).toBe("require");
    expect(parseEffectHostKernelConfig("1")).toBe("default");
    expect(parseEffectHostKernelConfig("nope")).toBeUndefined();
  });

  test("applyEffectHostKernelFromUserConfig only when env unset", () => {
    const env: Record<string, string | undefined> = {};
    const applied = applyEffectHostKernelFromUserConfig({ effectHostKernel: "require" }, env);
    expect(applied.applied).toBe("config");
    expect(env.HZ_EFFECT_HOST_KERNEL).toBe("require");
    expect(effectHostKernelMode(env)).toBe("require");

    env.HZ_EFFECT_HOST_KERNEL = "1";
    const skip = applyEffectHostKernelFromUserConfig({ effectHostKernel: "default" }, env);
    expect(skip.applied).toBeUndefined();
    expect(env.HZ_EFFECT_HOST_KERNEL).toBe("1");
  });

  test("sandboxWrapActiveForEffectHost on Linux when require or exec", () => {
    const snap = snapshotEnv();
    try {
      setEnv({ HZ_SANDBOX_REQUIRE: "1" });
      if (process.platform === "linux") {
        expect(sandboxWrapActiveForEffectHost(process.env)).toBe(true);
      }
      setEnv({ HZ_SANDBOX_REQUIRE: undefined, HZ_SANDBOX_EXEC: "1" });
      if (process.platform === "linux") {
        expect(sandboxWrapActiveForEffectHost(process.env)).toBe(true);
      }
      setEnv({ HZ_SANDBOX_EXEC: "0" });
      expect(sandboxWrapActiveForEffectHost(process.env, true)).toBe(false);
    } finally {
      restoreEnv(snap);
    }
  });

  test("applyEffectHostKernelSandboxDefault sets default when wrap active", () => {
  const snap = snapshotEnv();
  try {
      setEnv({ HZ_SANDBOX_EXEC: "1" });
      const env: Record<string, string | undefined> = { ...process.env };
      delete env.HZ_EFFECT_HOST_KERNEL;
      const res =
        process.platform === "linux"
          ? applyEffectHostKernelSandboxDefault(env, false)
          : applyEffectHostKernelSandboxDefault(env, false);
      if (process.platform === "linux") {
        expect(res.applied).toBe("sandbox-default");
        expect(env.HZ_EFFECT_HOST_KERNEL).toBe("default");
        expect(res.notice).toContain("hzcode doctor");
      } else {
        expect(res.applied).toBeUndefined();
      }
    } finally {
      restoreEnv(snap);
    }
  });
});

describe("effect-host-runtime trusted require (ruling 540 / 971)", () => {
  test("applyEffectHostKernelTrustedRequire sets require when trusted + env unset on every platform", () => {
    const env: Record<string, string | undefined> = {};
    const res = applyEffectHostKernelTrustedRequire(env, true);
    expect(res.applied).toBe("trusted-require");
    expect(env.HZ_EFFECT_HOST_KERNEL).toBe("require");
    expect(res.mode).toBe("require");
    expect(res.notice).toContain("trusted");
    expect(res.notice).toContain("not full EffectHost");
  });

  test("trusted require preserves explicit env and skips when untrusted", () => {
    const untrusted: Record<string, string | undefined> = {};
    expect(applyEffectHostKernelTrustedRequire(untrusted, false).applied).toBeUndefined();

    const explicit: Record<string, string | undefined> = { HZ_EFFECT_HOST_KERNEL: "default" };
    expect(applyEffectHostKernelTrustedRequire(explicit, true).applied).toBeUndefined();
    expect(explicit.HZ_EFFECT_HOST_KERNEL).toBe("default");

    const off: Record<string, string | undefined> = { HZ_EFFECT_HOST_KERNEL: "0" };
    expect(applyEffectHostKernelTrustedRequire(off, true).applied).toBeUndefined();
  });

  test("require defaults HZ_R170_SQLITE_BARRIER=1 when unset; preserves =0", () => {
    const env: Record<string, string | undefined> = { HZ_EFFECT_HOST_KERNEL: "require" };
    const res = applyR170SqliteBarrierFromEffectHostRequire(env);
    expect(res.applied).toBe(true);
    expect(env.HZ_R170_SQLITE_BARRIER).toBe("1");
    expect(res.notice).toContain("HZ_R170_SQLITE_BARRIER=1");

    const off: Record<string, string | undefined> = {
      HZ_EFFECT_HOST_KERNEL: "require",
      HZ_R170_SQLITE_BARRIER: "0",
    };
    expect(applyR170SqliteBarrierFromEffectHostRequire(off).applied).toBeUndefined();
    expect(off.HZ_R170_SQLITE_BARRIER).toBe("0");

    const notRequire: Record<string, string | undefined> = { HZ_EFFECT_HOST_KERNEL: "default" };
    expect(applyR170SqliteBarrierFromEffectHostRequire(notRequire).applied).toBeUndefined();
  });

  test("EffectHost-on defaults HZ_R172_REQUIRE_KEYED=1 when unset; preserves =0 (974/981)", () => {
    for (const mode of ["require", "default", "1"] as const) {
      const env: Record<string, string | undefined> = { HZ_EFFECT_HOST_KERNEL: mode };
      const res = applyR172KeyedFromEffectHostRequire(env);
      expect(res.applied).toBe(true);
      expect(env.HZ_R172_REQUIRE_KEYED).toBe("1");
      expect(res.notice).toContain("HZ_R172_REQUIRE_KEYED=1");
      expect(res.notice).toContain("EffectHost-on");
    }

    const off: Record<string, string | undefined> = {
      HZ_EFFECT_HOST_KERNEL: "default",
      HZ_R172_REQUIRE_KEYED: "0",
    };
    expect(applyR172KeyedFromEffectHostRequire(off).applied).toBeUndefined();
    expect(off.HZ_R172_REQUIRE_KEYED).toBe("0");

    const hostOff: Record<string, string | undefined> = {};
    expect(applyR172KeyedFromEffectHostRequire(hostOff).applied).toBeUndefined();
  });


  test("EffectHost-on defaults HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK=1 when unset; preserves =0 (975/978)", () => {
    for (const mode of ["require", "default", "1"] as const) {
      const env: Record<string, string | undefined> = { HZ_EFFECT_HOST_KERNEL: mode };
      const res = applyNoAmbientFallbackFromEffectHostRequire(env);
      expect(res.applied).toBe(true);
      expect(env.HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK).toBe("1");
      expect(res.notice).toContain("HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK=1");
      expect(res.notice).toContain("EffectHost-on");
    }

    const off: Record<string, string | undefined> = {
      HZ_EFFECT_HOST_KERNEL: "default",
      HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: "0",
    };
    expect(applyNoAmbientFallbackFromEffectHostRequire(off).applied).toBeUndefined();
    expect(off.HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK).toBe("0");

    const hostOff: Record<string, string | undefined> = {};
    expect(applyNoAmbientFallbackFromEffectHostRequire(hostOff).applied).toBeUndefined();
  });

  test("trusted require wins over sandbox-default when both would apply", () => {
    const snap = snapshotEnv();
    try {
      setEnv({ HZ_SANDBOX_EXEC: "1" });
      const env: Record<string, string | undefined> = { ...process.env };
      delete env.HZ_EFFECT_HOST_KERNEL;
      const trusted = applyEffectHostKernelTrustedRequire(env, true);
      const sandbox = applyEffectHostKernelSandboxDefault(env, false);
      expect(trusted.applied).toBe("trusted-require");
      expect(env.HZ_EFFECT_HOST_KERNEL).toBe("require");
      expect(sandbox.applied).toBeUndefined();
    } finally {
      restoreEnv(snap);
    }
  });

  // D-13(d): this path sets `default` and must report that, not `trusted-require`.
  // The old assertion pinned the mislabel; the require path is the next test.
  test("trusted default applies on any platform when trusted and env unset", () => {
    const env: Record<string, string | undefined> = {};
    const res = applyEffectHostKernelTrustedDefault(env, true);
    // D-13(d): this path sets `default` and must report that, not the require label.
    expect(res.applied).toBe("trusted-default");
    expect(env.HZ_EFFECT_HOST_KERNEL).toBe("default");
    expect(res.mode).toBe("default");
    expect(res.notice).toContain("trusted Rust kernel active");

    // Skips when untrusted or explicit env already present
    const env2: Record<string, string | undefined> = {};
    expect(applyEffectHostKernelTrustedDefault(env2, false).applied).toBeUndefined();

    const env3: Record<string, string | undefined> = { HZ_EFFECT_HOST_KERNEL: "require" };
    expect(applyEffectHostKernelTrustedDefault(env3, true).applied).toBeUndefined();
    expect(env3.HZ_EFFECT_HOST_KERNEL).toBe("require");
  });
});

describe("effect-host-runtime regulated require (ruling 630)", () => {
  test("applyEffectHostKernelRegulatedRequire sets require when autonomy=regulated and env unset", () => {
    const env: Record<string, string | undefined> = {};
    const res = applyEffectHostKernelRegulatedRequire(env, "regulated");
    expect(res.applied).toBe("config");
    expect(env.HZ_EFFECT_HOST_KERNEL).toBe("require");
    expect(res.notice).toContain("autonomy=regulated");
    expect(res.notice).toContain("not full EffectHost");
  });

  test("regulated require preserves explicit env and skips other autonomy ids", () => {
    expect(applyEffectHostKernelRegulatedRequire({}, "autonomous").applied).toBeUndefined();
    expect(applyEffectHostKernelRegulatedRequire({}, undefined).applied).toBeUndefined();
    const explicit: Record<string, string | undefined> = { HZ_EFFECT_HOST_KERNEL: "default" };
    expect(applyEffectHostKernelRegulatedRequire(explicit, "regulated").applied).toBeUndefined();
    expect(explicit.HZ_EFFECT_HOST_KERNEL).toBe("default");
  });
});

describe("classifyShellKernelRouteMiss (ruling 340)", () => {
  test("named require reasons for compound and unparsed shell", async () => {
    const { classifyShellKernelRouteMiss, shellKernelRouteMissRequireDetail } = await import(
      "../../src/core/effect-kernel-mutation-route"
    );
    expect(classifyShellKernelRouteMiss("echo a && echo b")?.reason).toBe("compound");
    expect(classifyShellKernelRouteMiss("VAR=1 echo hi")?.reason).toBe("inline_env");
    const subst = classifyShellKernelRouteMiss("echo $(pwd)");
    expect(subst?.reason).toBe("unparsed");
    expect(shellKernelRouteMissRequireDetail(subst!)).toContain("command substitution");
    expect(classifyShellKernelRouteMiss("echo hi", { timeoutMs: 1000 })?.reason).toBe("timeout_arg");
  });
});
