/**
 * credential-db-route.test.ts — kernel-routed OAuth credential writes
 * (ruling **1300**): mutate a temp copy under the credentials lock, land the
 * whole db through `home.write` bytes. Sync ambient write stays the
 * EffectHost-off path (ruling 1180 refusal unchanged there).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { readOAuthTokenDb, writeOAuthTokenDbViaKernel, deleteOAuthTokenDbViaKernel, oauthCredentialsDbPath } from "../../src/core/auth/credential-db";
import type { KernelClient } from "../../src/core/kernel-client";
import { userConfigDir } from "../../src/core/paths";
import { cleanupTemps, tempDir } from "./helpers";

afterAll(() => {
  cleanupTemps();
});

function fakeKernel(home: string, verdict: "settled" | "unknown" = "settled"): KernelClient {
  return {
    checkGuard: async () => ({ decision: "allow" }),
    makeLease: async () => ({ leaseId: "lease-1", kind: "fs.write", pattern: "x", expiry: "2099-01-01T00:00:00.000Z" }),
    executeEffect: async (params: {
      effectId: string;
      dispatch: { kind: string; spec?: Record<string, unknown> };
    }) => {
      const spec = params.dispatch.spec ?? {};
      if (verdict === "settled") {
        const bytes = Uint8Array.from((spec.bytes as number[]) ?? []);
        const abs = path.join(userConfigDir(home), String(spec.path));
        mkdirSync(path.dirname(abs), { recursive: true });
        writeFileSync(abs, bytes);
        return {
          verdict,
          effectId: params.effectId,
          phases: ["allow", "execute", "observe"],
          contentDigest: createHash("sha256").update(bytes).digest("hex"),
          ownerReceiptId: "rcpt-cred-1",
        };
      }
      return { verdict, effectId: params.effectId, phases: ["allow", "execute", "observe"] };
    },
  } as unknown as KernelClient;
}

const TOKEN = {
  provider: "openai",
  accessToken: "access-123",
  refreshToken: "refresh-456",
  expiresAt: "2099-01-01T00:00:00.000Z",
  obtainedAt: "2026-01-01T00:00:00.000Z",
};

describe("writeOAuthTokenDbViaKernel (1300)", () => {
  test("writes under EffectHost-on through the kernel route and reads back", async () => {
    const prev = process.env.HZ_EFFECT_HOST_KERNEL;
    process.env.HZ_EFFECT_HOST_KERNEL = "1";
    try {
      const home = tempDir("hz-cred-route-");
      await writeOAuthTokenDbViaKernel(fakeKernel(home), TOKEN, home);
      const read = readOAuthTokenDb("openai", home);
      expect(read?.accessToken).toBe("access-123");
      expect(read?.refreshToken).toBe("refresh-456");
      expect(readFileSync(oauthCredentialsDbPath(home)).length).toBeGreaterThan(0);

      // Overwrite updates in place.
      await writeOAuthTokenDbViaKernel(fakeKernel(home), { ...TOKEN, accessToken: "access-789" }, home);
      expect(readOAuthTokenDb("openai", home)?.accessToken).toBe("access-789");
    } finally {
      if (prev === undefined) delete process.env.HZ_EFFECT_HOST_KERNEL;
      else process.env.HZ_EFFECT_HOST_KERNEL = prev;
    }
  });

  test("delete via kernel removes the row; missing provider is a no-op false", async () => {
    const prev = process.env.HZ_EFFECT_HOST_KERNEL;
    process.env.HZ_EFFECT_HOST_KERNEL = "1";
    try {
      const home = tempDir("hz-cred-route-delete-");
      await writeOAuthTokenDbViaKernel(fakeKernel(home), TOKEN, home);
      expect(deleteOAuthTokenDbViaKernel).toBeDefined();
      const removed = await deleteOAuthTokenDbViaKernel(fakeKernel(home), "openai", home);
      expect(removed).toBe(true);
      expect(readOAuthTokenDb("openai", home)).toBeUndefined();
      const again = await deleteOAuthTokenDbViaKernel(fakeKernel(home), "openai", home);
      expect(again).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.HZ_EFFECT_HOST_KERNEL;
      else process.env.HZ_EFFECT_HOST_KERNEL = prev;
    }
  });

  test("unknown verdict throws and leaves the previous db intact", async () => {
    const home = tempDir("hz-cred-route-unknown-");
    await writeOAuthTokenDbViaKernel(fakeKernel(home), TOKEN, home);
    await expect(
      writeOAuthTokenDbViaKernel(fakeKernel(home, "unknown"), { ...TOKEN, accessToken: "nope" }, home),
    ).rejects.toThrow();
    expect(readOAuthTokenDb("openai", home)?.accessToken).toBe("access-123");
  });
});
