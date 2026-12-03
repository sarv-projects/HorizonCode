/**
 * Product-runtime EffectHost kernel posture (rulings **340**, **540**).
 *
 * `HZ_EFFECT_HOST_KERNEL` unset still means `off` for `hzcode doctor` and raw
 * env diagnosis. `createRuntime` may apply `=require` on Linux when the Rust
 * kernel is trusted (fail-closed honesty spine), else `=default` when sandbox
 * wrap is active, or honor user-config `effectHostKernel` when the env is unset —
 * prototype spine only, not full EffectHost. Explicit env/config always win.
 */

import type { EnvLike } from "./config";
import { effectHostKernelMode, type EffectHostKernelMode } from "./effect-kernel-mutation-route";

export type EffectHostKernelConfigMode = "default" | "require";

export function parseEffectHostKernelConfig(raw: unknown): EffectHostKernelConfigMode | undefined {
  if (typeof raw !== "string") return undefined;
  const t = raw.trim().toLowerCase();
  if (t === "default" || t === "1" || t === "true" || t === "yes" || t === "opt-in") return "default";
  if (t === "require") return "require";
  return undefined;
}

export function effectHostKernelEnvUnset(env: Record<string, string | undefined>): boolean {
  const raw = env.HZ_EFFECT_HOST_KERNEL?.trim();
  return raw === undefined || raw === "";
}

/**
 * True when Linux and product sandbox wrap is likely active for shell children.
 * `kernelSandboxEnforced` is from `kernelEnforcesProcessSandbox` after start.
 */
export function sandboxWrapActiveForEffectHost(
  env: Record<string, string | undefined>,
  kernelSandboxEnforced?: boolean,
): boolean {
  if (process.platform !== "linux") return false;
  if (env.HZ_SANDBOX_EXEC === "0") return false;
  if (env.HZ_SANDBOX_REQUIRE === "1") return true;
  if (env.HZ_SANDBOX_EXEC === "1") return true;
  return kernelSandboxEnforced === true;
}

export type ApplyEffectHostKernelResult = {
  applied?: "config" | "sandbox-default" | "trusted-require" | "trusted-default";
  mode?: EffectHostKernelMode;
  notice?: string;
};

/** Apply user-config `effectHostKernel` when `HZ_EFFECT_HOST_KERNEL` is unset. */
export function applyEffectHostKernelFromUserConfig(
  configFile: { effectHostKernel?: unknown },
  env: EnvLike,
): ApplyEffectHostKernelResult {
  if (!effectHostKernelEnvUnset(env as Record<string, string | undefined>)) return {};
  const parsed = parseEffectHostKernelConfig(configFile.effectHostKernel);
  if (parsed === undefined) return {};
  env.HZ_EFFECT_HOST_KERNEL = parsed;
  return {
    applied: "config",
    mode: effectHostKernelMode(env as Record<string, string | undefined>),
    notice:
      `[effect-host-kernel] config effectHostKernel=${parsed} → HZ_EFFECT_HOST_KERNEL=${parsed} (env was unset; prototype spine — not full EffectHost)`,
  };
}

/**
 * Prefer fail-closed `=require` when the trusted Rust kernel is active and env
 * is still unset (ruling **540**, release extend **971**: every platform with a
 * trusted kernel — not Linux-only). Explicit env/config preserved.
 * Not full EffectHost — eligible mutations still must kernel-route.
 */
export function applyEffectHostKernelTrustedRequire(
  env: EnvLike,
  kernelTrusted: boolean,
): ApplyEffectHostKernelResult {
  const rec = env as Record<string, string | undefined>;
  if (!effectHostKernelEnvUnset(rec)) return {};
  if (!kernelTrusted) return {};
  env.HZ_EFFECT_HOST_KERNEL = "require";
  return {
    applied: "trusted-require",
    mode: "require",
    notice:
      `[effect-host-kernel] HZ_EFFECT_HOST_KERNEL=require (runtime: ${process.platform} + trusted Rust kernel; env was unset — fail-closed honesty spine; not full EffectHost)`,
  };
}

/**
 * When EffectHost `=require` is in force and `HZ_R170_SQLITE_BARRIER` is unset,
 * default the SQLite mutator barrier on (ruling **973**). Explicit `=0` still
 * opts out; this is not a full cross-process R170 barrier. (Do not widen to
 * `=default`/`=1` without proving createRuntime env leakage + suite-load
 * reconcile.gate timeouts stay green — **979** attempted and rolled back.)
 */
export function applyR170SqliteBarrierFromEffectHostRequire(env: EnvLike): {
  applied?: true;
  notice?: string;
} {
  const rec = env as Record<string, string | undefined>;
  if (effectHostKernelMode(rec) !== "require") return {};
  const raw = rec.HZ_R170_SQLITE_BARRIER?.trim();
  if (raw !== undefined && raw !== "") return {};
  env.HZ_R170_SQLITE_BARRIER = "1";
  return {
    applied: true,
    notice:
      "[r170] HZ_R170_SQLITE_BARRIER=1 (default under EffectHost=require; set =0 to opt out — partial SQLite mutator latch, not full R170)",
  };
}

/**
 * When EffectHost is on (`=require` / `=default` / `=1`) and
 * `HZ_R172_REQUIRE_KEYED` is unset, default strict keyed receipt verify on
 * (rulings **974** + **981**). Explicit `=0` still opts out; this is not a
 * complete human-issuer R172 attestation.
 */
export function applyR172KeyedFromEffectHostRequire(env: EnvLike): {
  applied?: true;
  notice?: string;
} {
  const rec = env as Record<string, string | undefined>;
  const mode = effectHostKernelMode(rec);
  if (mode !== "require" && mode !== "default" && mode !== "opt-in") return {};
  const raw = rec.HZ_R172_REQUIRE_KEYED?.trim();
  if (raw !== undefined && raw !== "") return {};
  env.HZ_R172_REQUIRE_KEYED = "1";
  return {
    applied: true,
    notice:
      "[r172] HZ_R172_REQUIRE_KEYED=1 (default under EffectHost-on; set =0 to opt out — keyed v2 issuer stamps, not full human attestation)",
  };
}

/**
 * When EffectHost is on (`=require` / `=default` / `=1`) and
 * `HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK` is unset, default refuse-unrouted on
 * (rulings **975** + **978**). Explicit `=0` still opts out; this is not
 * universal OwnerLog for hooks/MCP.
 */
export function applyNoAmbientFallbackFromEffectHostRequire(env: EnvLike): {
  applied?: true;
  notice?: string;
} {
  const rec = env as Record<string, string | undefined>;
  const mode = effectHostKernelMode(rec);
  if (mode !== "require" && mode !== "default" && mode !== "opt-in") return {};
  const raw = rec.HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK?.trim();
  if (raw !== undefined && raw !== "") return {};
  env.HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK = "1";
  return {
    applied: true,
    notice:
      "[effect-host-kernel] HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK=1 (default under EffectHost-on; set =0 to opt out — refuse unrouted Bun fallback, not full OwnerLog)",
  };
}

/** Apply `=default` on Linux when sandbox wrap is active and env still unset. */
export function applyEffectHostKernelSandboxDefault(
  env: EnvLike,
  kernelSandboxEnforced: boolean,
): ApplyEffectHostKernelResult {
  const rec = env as Record<string, string | undefined>;
  if (!effectHostKernelEnvUnset(rec)) return {};
  if (!sandboxWrapActiveForEffectHost(rec, kernelSandboxEnforced)) return {};
  env.HZ_EFFECT_HOST_KERNEL = "default";
  return {
    applied: "sandbox-default",
    mode: "default",
    notice:
      "[effect-host-kernel] HZ_EFFECT_HOST_KERNEL=default (runtime: Linux + sandbox wrap active; env was unset — prototype spine; `hzcode doctor` still reports off without export)",
  };
}

/** Apply `=default` on any platform when trusted Rust kernel is active and env still unset (P0-1 cross-platform). */
export function applyEffectHostKernelTrustedDefault(
  env: EnvLike,
  kernelTrusted: boolean,
): ApplyEffectHostKernelResult {
  const rec = env as Record<string, string | undefined>;
  if (!effectHostKernelEnvUnset(rec)) return {};
  if (!kernelTrusted) return {};
  env.HZ_EFFECT_HOST_KERNEL = "default";
  return {
    // D-13(d): report what was actually applied. This path sets `default`;
    // `trusted-require` is the separate require composition above.
    applied: "trusted-default",
    mode: "default",
    notice:
      "[effect-host-kernel] HZ_EFFECT_HOST_KERNEL=default (runtime: trusted Rust kernel active; env was unset — prototype spine; not full EffectHost)",
  };
}

/**
 * Regulated envelope alias composes EffectHost `=require` when env is still
 * unset (ruling **630**). Explicit env/config still win. Not full EffectHost —
 * ambient Bun/MCP/codemode residuals remain until kernel-routed.
 */
export function applyEffectHostKernelRegulatedRequire(
  env: EnvLike,
  autonomyId: string | undefined,
): ApplyEffectHostKernelResult {
  const rec = env as Record<string, string | undefined>;
  if (!effectHostKernelEnvUnset(rec)) return {};
  if (autonomyId !== "regulated") return {};
  env.HZ_EFFECT_HOST_KERNEL = "require";
  return {
    applied: "config",
    mode: "require",
    notice:
      "[effect-host-kernel] HZ_EFFECT_HOST_KERNEL=require (runtime: autonomy=regulated; env was unset — fail-closed honesty spine; not full EffectHost)",
  };
}
