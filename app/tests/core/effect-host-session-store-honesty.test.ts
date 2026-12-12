/**
 * Ruling 1228 / 1252 — SessionStore Bun R170 fence ≠ OwnerLog honesty under EffectHost.
 */

import { describe, expect, test } from "bun:test";
import { effectHostDoctorPosture } from "../../src/core/effect-host-posture";
import { sessionStoreMutationIsOwnerLog } from "../../src/core/session";

describe("SessionStore EffectHost honesty (ruling 1228/1252)", () => {
  test("SessionStore mutators are not product OwnerLog", () => {
    expect(sessionStoreMutationIsOwnerLog()).toBe(false);
  });

  test("doctor posture still names SessionStore OwnerLog OPEN + pin", () => {
    const posture = effectHostDoctorPosture({ HZ_EFFECT_HOST_KERNEL: "default" });
    expect(posture.detail).toMatch(/SessionStore SQLite/i);
    expect(posture.detail).toMatch(/OwnerLog still OPEN/i);
    expect(posture.detail).toMatch(/\*\*1213\*\*|1213/);
    expect(posture.detail).toMatch(/sessionStoreMutationIsOwnerLog/);
    expect(posture.detail).toMatch(/1228|1252/);
  });
});
