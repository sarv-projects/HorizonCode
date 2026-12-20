import { describe, expect, test } from "bun:test";
import { AdaptiveRpmPacer } from "../../src/core/providers/rpm-pacer";

describe("AdaptiveRpmPacer", () => {
  test("learns RPM ceiling from response headers and paces requests", () => {
    const pacer = new AdaptiveRpmPacer();
    const h = new Headers({
      "x-ratelimit-limit-requests": "40",
      "x-ratelimit-remaining-requests": "39",
    });
    pacer.observeResponse("integrate.api.nvidia.com", 200, h, 1000);
    const snap = pacer.snapshot("integrate.api.nvidia.com", 1000);
    expect(snap.learnedRpm).toBe(40);
    expect(pacer.recommendedBatchCap("integrate.api.nvidia.com")).toBe(4);
  });

  test("reduces learned RPM via AIMD on 429 and sets cooldown", async () => {
    const pacer = new AdaptiveRpmPacer();
    for (let i = 0; i < 12; i += 1) {
      await pacer.acquire("api.example.com");
    }
    const now = Date.now();
    pacer.observeResponse("api.example.com", 429, new Headers({ "retry-after": "3" }), now);
    const snap = pacer.snapshot("api.example.com", now);
    expect(snap.learnedRpm).toBe(9);
    expect(snap.consecutive429s).toBe(1);
    expect(pacer.computeWaitMs("api.example.com", now)).toBeGreaterThanOrEqual(2900);
    expect(pacer.recommendedBatchCap("api.example.com")).toBe(1);
  });

  test("recovers learned RPM additively after 15 consecutive clean responses", () => {
    const pacer = new AdaptiveRpmPacer();
    pacer.observeResponse("api.example.com", 200, new Headers({ "x-ratelimit-limit-requests": "20" }), 1000);
    for (let i = 0; i < 15; i += 1) {
      pacer.observeResponse("api.example.com", 200, null, 2000 + i * 100);
    }
    expect(pacer.snapshot("api.example.com", 4000).learnedRpm).toBe(21);
  });
});
