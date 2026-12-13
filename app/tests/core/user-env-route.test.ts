/**
 * user-env-route.test.ts — kernel-routed user env persistence
 * (ruling **1299**): `saveUserEnvVarViaKernel` merges into `<config>/env`
 * and lands through the home.write OwnerLog route (ruling 1293), replacing
 * the ambient refusal (ruling 1175) when a kernel client is available.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { sha256Hex } from "../../src/contracts";
import { mergeUserEnvContent, saveUserEnvVarViaKernel } from "../../src/core/config";
import type { KernelClient } from "../../src/core/kernel-client";
import { userConfigDir } from "../../src/core/paths";
import { cleanupTemps, tempDir } from "./helpers";

afterAll(() => {
  cleanupTemps();
});

function fakeKernel(verdict: "settled" | "unknown" = "settled") {
  const effects: Array<Record<string, unknown>> = [];
  const kernel = {
    checkGuard: async () => ({ decision: "allow" }),
    makeLease: async () => ({ leaseId: "lease-1", kind: "fs.write", pattern: "x", expiry: "2099-01-01T00:00:00.000Z" }),
    executeEffect: async (params: Record<string, unknown>) => {
      effects.push(params);
      const spec = (params.dispatch as { spec?: Record<string, unknown> }).spec ?? {};
      const text = String(spec.text ?? "");
      return {
        verdict,
        effectId: params.effectId,
        phases: ["allow", "execute", "observe"],
        ...(verdict === "settled" ? { contentDigest: sha256Hex(text) } : {}),
      };
    },
  } as unknown as KernelClient;
  return { kernel, effects };
}

describe("mergeUserEnvContent (1299)", () => {
  test("creates, replaces in place, and appends like the sync path", () => {
    expect(mergeUserEnvContent(null, "A_B", "v1")).toBe('A_B="v1"\n');
    expect(mergeUserEnvContent('A_B="old"\nOTHER="keep"\n', "A_B", "new")).toBe('A_B="new"\nOTHER="keep"\n');
    expect(mergeUserEnvContent('OTHER="keep"\n', "A_B", "v")).toBe('OTHER="keep"\nA_B="v"\n');
    expect(mergeUserEnvContent('export A_B="old"\n', "A_B", 'a"b')).toBe('A_B="a\\"b"\n');
  });
});

describe("saveUserEnvVarViaKernel (1299)", () => {
  test("merges into the existing env file and lands via home.write", async () => {
    const home = tempDir("hz-user-env-");
    const configDir = userConfigDir(home);
    mkdirSync(configDir, { recursive: true });
    writeFileSync(path.join(configDir, "env"), 'EXISTING="1"\n', "utf8");
    const { kernel, effects } = fakeKernel();
    const target: Record<string, string | undefined> = {};
    const out = await saveUserEnvVarViaKernel(kernel, "NEW_KEY", "hello", {
      home,
      target: target as never,
    });
    expect(out.saved).toBe(true);
    expect(target["NEW_KEY"]).toBe("hello");
    expect(effects).toHaveLength(1);
    const spec = (effects[0]?.dispatch as { spec: Record<string, unknown> }).spec;
    expect(spec.path).toBe("env");
    expect(String(spec.text)).toContain('EXISTING="1"');
    expect(String(spec.text)).toContain('NEW_KEY="hello"');
    expect(String(readFileSync(path.join(configDir, "env"), "utf8"))).toContain('EXISTING="1"');
  });

  test("invalid key refuses without dispatching", async () => {
    const { kernel, effects } = fakeKernel();
    const out = await saveUserEnvVarViaKernel(kernel, "9BAD", "v", { home: tempDir("hz-user-env-bad-") });
    expect(out.saved).toBe(false);
    expect(out.error).toContain("invalid environment variable name");
    expect(effects).toEqual([]);
  });

  test("unknown verdict reports saved:false with the route error", async () => {
    const { kernel } = fakeKernel("unknown");
    const out = await saveUserEnvVarViaKernel(kernel, "SOME_KEY", "v", { home: tempDir("hz-user-env-unk-") });
    expect(out.saved).toBe(false);
    expect(out.error).toContain("unknown");
  });
});
