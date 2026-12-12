/**
 * Ruling 1207 / **1213**–**1215** — doctor/posture names remaining ambient
 * infrastructure under EffectHost-on (SessionStore Bun R170 fence ≠ OwnerLog;
 * jsonl/kernel/effect-ledger spine ≠ OwnerLog; apply-patch).
 */

import { describe, expect, test } from "bun:test";
import { effectHostDoctorPosture } from "../../src/core/effect-host-posture";

describe("EffectHost posture infra residual (ruling 1207/1213–1215/1223)", () => {
  test("default posture detail names remaining ambient infrastructure", () => {
    const posture = effectHostDoctorPosture({ HZ_EFFECT_HOST_KERNEL: "default" });
    expect(posture.detail).toMatch(/SessionStore SQLite/i);
    expect(posture.detail).toMatch(/Bun R170 fence|\*\*1007\*\*/);
    expect(posture.detail).toMatch(/OwnerLog still OPEN/i);
    expect(posture.detail).toMatch(/jsonl-append|jsonl primitives/i);
    expect(posture.detail).toMatch(/spine Bun JSONL|not product OwnerLog/i);
    expect(posture.detail).toMatch(/kernel control/i);
    expect(posture.detail).toMatch(/effect-ledger|reconcile-latch/i);
    expect(posture.detail).toMatch(/spine Bun — not OwnerLog|\*\*1215\*\*/);
    expect(posture.detail).toMatch(/apply-patch Bun (fence|execute)/i);
    expect(posture.detail).toMatch(/\*\*1207\*\*|1207/);
    expect(posture.detail).toMatch(/\*\*1208\*\*|1208/);
    expect(posture.detail).toMatch(/\*\*1213\*\*|1213/);
    expect(posture.detail).toMatch(/\*\*1214\*\*|1214/);
    expect(posture.detail).toMatch(/\*\*1215\*\*|1215/);
    expect(posture.detail).toMatch(/code_mode OwnerLog detach|\*\*1223\*\*|1223/);
    expect(posture.detail).toMatch(/write-chain|\*\*1225\*\*|1225/);
    expect(posture.detail).toMatch(/Landlock stdin|\*\*1229\*\*|1229/);
    expect(posture.detail).toMatch(/catalog retention|\*\*1230\*\*|1230/);
    expect(posture.detail).toMatch(/first-hit|EDIT_REPAIR|\*\*1231\*\*|1231/);
  });
});
