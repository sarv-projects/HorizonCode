/**
 * Ruling 1216 — hermetic TLS intercept CA material refuses ambient Bun write
 * under EffectHost-on.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { writeHermeticInterceptCaMaterial } from "../../src/core/egress-tls-intercept-ca";

describe("hermetic TLS CA EffectHost gate (ruling 1216)", () => {
  test("EffectHost-on refuses ambient CA material write", () => {
    const prev = process.env.HZ_EFFECT_HOST_KERNEL;
    const dir = mkdtempSync(path.join(tmpdir(), "hz-tls-ca-eh-"));
    try {
      process.env.HZ_EFFECT_HOST_KERNEL = "default";
      expect(() => writeHermeticInterceptCaMaterial(dir)).toThrow(/ambient Bun CA write blocked under EffectHost/);
    } finally {
      if (prev === undefined) delete process.env.HZ_EFFECT_HOST_KERNEL;
      else process.env.HZ_EFFECT_HOST_KERNEL = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("EffectHost-off still writes hermetic CA material", () => {
    const prev = process.env.HZ_EFFECT_HOST_KERNEL;
    const dir = mkdtempSync(path.join(tmpdir(), "hz-tls-ca-off-"));
    try {
      delete process.env.HZ_EFFECT_HOST_KERNEL;
      const paths = writeHermeticInterceptCaMaterial(dir);
      expect(paths.caCertPath).toContain("hz-intercept-ca.pem");
      expect(paths.caKeyPath).toContain("hz-intercept-ca.key.pem");
    } finally {
      if (prev === undefined) delete process.env.HZ_EFFECT_HOST_KERNEL;
      else process.env.HZ_EFFECT_HOST_KERNEL = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
