/**
 * oauth-store-route.test.ts — kernel-routed OAuth store commits
 * (ruling **1302**): write/delete land through the home route (db bytes +
 * refresh.gen text), and refresh persists via kernel when handed one.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { writeOAuthTokenDbViaKernel } from "../../src/core/auth/credential-db";
import { refreshOAuthAccessToken } from "../../src/core/auth/refresh";
import { readOAuthRefreshGeneration } from "../../src/core/auth/oauth-refresh-notify";
import {
  deleteOAuthTokenViaKernel,
  oauthTokenPath,
  readOAuthToken,
  writeOAuthTokenViaKernel,
} from "../../src/core/auth/store";
import type { KernelClient } from "../../src/core/kernel-client";
import { userConfigDir } from "../../src/core/paths";
import { cleanupTemps, tempDir } from "./helpers";

afterAll(() => {
  cleanupTemps();
});

/** Fake trusted kernel that really lands home.write payloads under `home`. */
function fakeKernel(home: string): KernelClient {
  return {
    checkGuard: async () => ({ decision: "allow" }),
    makeLease: async () => ({ leaseId: "lease-1", kind: "fs.write", pattern: "x", expiry: "2099-01-01T00:00:00.000Z" }),
    executeEffect: async (params: {
      effectId: string;
      dispatch: { kind: string; spec?: Record<string, unknown> };
    }) => {
      const spec = params.dispatch.spec ?? {};
      const abs = path.join(userConfigDir(home), String(spec.path));
      mkdirSync(path.dirname(abs), { recursive: true });
      const bytes =
        spec.bytes !== undefined
          ? Uint8Array.from(spec.bytes as number[])
          : new TextEncoder().encode(String(spec.text ?? ""));
      writeFileSync(abs, bytes);
      return {
        verdict: "settled",
        effectId: params.effectId,
        phases: ["allow", "execute", "observe"],
        contentDigest: createHash("sha256").update(bytes).digest("hex"),
        ownerReceiptId: "rcpt-route-1",
      };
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

function withEffectHost<T>(fn: () => Promise<T>): Promise<T> {
  const prev = process.env.HZ_EFFECT_HOST_KERNEL;
  process.env.HZ_EFFECT_HOST_KERNEL = "1";
  return fn().finally(() => {
    if (prev === undefined) delete process.env.HZ_EFFECT_HOST_KERNEL;
    else process.env.HZ_EFFECT_HOST_KERNEL = prev;
  });
}

describe("oauth store via kernel (1302)", () => {
  test("write lands db + bumps generation + clears legacy json", async () => {
    await withEffectHost(async () => {
      const home = tempDir("hz-oauth-store-route-");
      const legacy = oauthTokenPath("openai", home);
      mkdirSync(path.dirname(legacy), { recursive: true });
      writeFileSync(legacy, "{\"stale\":true}", "utf8");
      const refused = await writeOAuthTokenViaKernel(fakeKernel(home), TOKEN, home);
      expect(refused).toBeUndefined();
      expect(readOAuthToken("openai", home)?.accessToken).toBe("access-123");
      expect(readOAuthRefreshGeneration("openai", home)).toBe(1);
      expect(existsSync(legacy)).toBe(false);
      expect(readFileSync(path.join(userConfigDir(home), "oauth", "openai.refresh.gen"), "utf8").trim()).toBe("1");
    });
  });

  test("delete removes row + legacy json; missing provider is false", async () => {
    await withEffectHost(async () => {
      const home = tempDir("hz-oauth-store-delete-");
      await writeOAuthTokenViaKernel(fakeKernel(home), TOKEN, home);
      expect(await deleteOAuthTokenViaKernel(fakeKernel(home), "openai", home)).toBe(true);
      expect(readOAuthToken("openai", home)).toBeUndefined();
      expect(await deleteOAuthTokenViaKernel(fakeKernel(home), "openai", home)).toBe(false);
    });
  });

  test("refresh with kernel persists the new access token", async () => {
    await withEffectHost(async () => {
      const home = tempDir("hz-oauth-refresh-route-");
      await writeOAuthTokenDbViaKernel(fakeKernel(home), { ...TOKEN, expiresAt: "2020-01-01T00:00:00.000Z" }, home);
      const fetcher = (async () =>
        new Response(JSON.stringify({ access_token: "access-new", expires_in: 3600 }), {
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch;
      const cred = await refreshOAuthAccessToken(
        "openai",
        { tokenUrl: "https://idp.test/token", clientId: "cid" },
        home,
        fetcher,
        fakeKernel(home),
      );
      expect(cred?.accessToken).toBe("access-new");
      expect(readOAuthToken("openai", home)?.accessToken).toBe("access-new");
    });
  });

  test("refresh without kernel under EffectHost-on refuses", async () => {
    await withEffectHost(async () => {
      const home = tempDir("hz-oauth-refresh-nokernel-");
      await writeOAuthTokenDbViaKernel(fakeKernel(home), { ...TOKEN, expiresAt: "2020-01-01T00:00:00.000Z" }, home);
      const fetcher = (async () =>
        new Response(JSON.stringify({ access_token: "access-new", expires_in: 3600 }), {
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch;
      await expect(
        refreshOAuthAccessToken("openai", { tokenUrl: "https://idp.test/token", clientId: "cid" }, home, fetcher),
      ).rejects.toThrow("effect-host-kernel");
    });
  });
});
