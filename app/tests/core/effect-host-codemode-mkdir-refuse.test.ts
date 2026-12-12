/**
 * Ruling 1209 — code_mode ambient kv/MCP materialize mkdir gated under EffectHost-on.
 */

import { describe, expect, test } from "bun:test";
import { codemodeAmbientStateMkdirEnabled } from "../../src/tools/codemode";

describe("code_mode ambient mkdir EffectHost gate (ruling 1209)", () => {
  test("disabled under EffectHost-on; enabled when off", () => {
    expect(codemodeAmbientStateMkdirEnabled({ HZ_EFFECT_HOST_KERNEL: "default" })).toBe(false);
    expect(codemodeAmbientStateMkdirEnabled({ HZ_EFFECT_HOST_KERNEL: "1" })).toBe(false);
    expect(codemodeAmbientStateMkdirEnabled({ HZ_EFFECT_HOST_KERNEL: "require" })).toBe(false);
    expect(codemodeAmbientStateMkdirEnabled({ HZ_EFFECT_HOST_KERNEL: "off" })).toBe(true);
    expect(codemodeAmbientStateMkdirEnabled({})).toBe(true);
  });
});
