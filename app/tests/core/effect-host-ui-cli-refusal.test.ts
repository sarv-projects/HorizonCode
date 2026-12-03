import { afterEach, describe, expect, test } from "bun:test";
import { effectHostUiCliMutationRefusal } from "../../src/core/effect-host-posture";

const saved: Record<string, string | undefined> = {};

function snap(keys: string[]): void {
  for (const k of keys) saved[k] = process.env[k];
}

function restore(keys: string[]): void {
  for (const k of keys) {
    const v = saved[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

describe("effectHostUiCliMutationRefusal (release 971)", () => {
  const keys = [
    "HZ_EFFECT_HOST_KERNEL",
    "HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK",
    "HZ_CODEMODE_EFFECT_HOST",
  ];

  afterEach(() => restore(keys));

  test("under =default refuses never-routable code_mode (loop parity)", () => {
    snap(keys);
    process.env.HZ_EFFECT_HOST_KERNEL = "default";
    delete process.env.HZ_CODEMODE_EFFECT_HOST;
    const refusal = effectHostUiCliMutationRefusal("code_mode", { code: "1" });
    expect(refusal).toBeDefined();
    expect(refusal).toContain("code_mode");
  });

  test("under =default + NO_AMBIENT refuses unrouted write", () => {
    snap(keys);
    process.env.HZ_EFFECT_HOST_KERNEL = "default";
    process.env.HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK = "1";
    const refusal = effectHostUiCliMutationRefusal("write", {
      path: "a.txt",
      content: "x",
    });
    expect(refusal).toBeDefined();
    expect(refusal).toMatch(/ambient|refused/i);
  });

  test("under =require refuses shell that cannot kernel-route", () => {
    snap(keys);
    process.env.HZ_EFFECT_HOST_KERNEL = "require";
    const refusal = effectHostUiCliMutationRefusal("shell", {
      command: "echo hi && rm -rf /",
    });
    expect(refusal).toBeDefined();
    expect(refusal).toMatch(/require|refused|compound|metachar|shell/i);
  });
});
