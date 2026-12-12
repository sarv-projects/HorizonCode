/**
 * Ruling 1241 / 1250 — posture names reduced tee + MCP subscribe honesty residuals.
 */

import { describe, expect, test } from "bun:test";
import { effectHostDoctorPosture } from "../../src/core/effect-host-posture";
import { mcpLivePushSubscribeIsSupported } from "../../src/core/mcp";

describe("EffectHost tee + MCP subscribe honesty (ruling 1241)", () => {
  test("doctor posture names tee reduced shapes and MCP subscribe honesty", () => {
    const posture = effectHostDoctorPosture({ HZ_EFFECT_HOST_KERNEL: "default" });
    expect(posture.detail).toMatch(/tee/);
    expect(posture.detail).toMatch(/1232|1235|1236|1247/);
    expect(posture.detail).toMatch(/1230/);
    expect(posture.detail).toMatch(/1239/);
    expect(posture.detail).toMatch(/1250/);
    expect(posture.detail).toMatch(/resources\/subscribe|subscribe honesty|catalog retention|mcpLivePushSubscribeIsSupported/i);
  });

  test("live MCP push subscribe is unsupported (ruling 1250)", () => {
    expect(mcpLivePushSubscribeIsSupported()).toBe(false);
  });
});
