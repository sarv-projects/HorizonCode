/**
 * oauth-login-kernel.test.ts — login/device/logout commit through the
 * kernel home route when handed a kernel client (ruling **1306**), against
 * the hermetic fake IdP.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { runDeviceCodeLogin } from "../../src/core/auth/device";
import { runOAuthLogoutViaKernel } from "../../src/core/auth/login";
import { readOAuthToken } from "../../src/core/auth/store";
import type { KernelClient } from "../../src/core/kernel-client";
import { userConfigDir } from "../../src/core/paths";
import { cleanupTemps, tempDir } from "./helpers";
import { startFakeOAuthIdp } from "../fixtures/fake-oauth-idp";

afterAll(() => {
  cleanupTemps();
});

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
        ownerReceiptId: "rcpt-login-1",
      };
    },
  } as unknown as KernelClient;
}

function withEffectHost<T>(fn: () => Promise<T>): Promise<T> {
  const prev = process.env.HZ_EFFECT_HOST_KERNEL;
  process.env.HZ_EFFECT_HOST_KERNEL = "1";
  return fn().finally(() => {
    if (prev === undefined) delete process.env.HZ_EFFECT_HOST_KERNEL;
    else process.env.HZ_EFFECT_HOST_KERNEL = prev;
  });
}

describe("oauth login/device via kernel (1306)", () => {
  test("device login with kernel stores the token under EffectHost-on", async () => {
    await withEffectHost(async () => {
      const idp = startFakeOAuthIdp();
      const home = tempDir("hz-oauth-login-kernel-");
      try {
        await runDeviceCodeLogin(
          {
            id: "devhost",
            baseUrl: "https://api.example/v1",
            oauth: {
              clientId: "hermetic-test-client",
              authorizeUrl: `${idp.baseUrl}/authorize`,
              tokenUrl: `${idp.baseUrl}/token`,
              deviceAuthorizationUrl: `${idp.baseUrl}/device`,
            },
          },
          { home, fetcher: idp.fetch, pollMs: 1, timeoutMs: 10_000, kernel: fakeKernel(home) },
        );
        expect(readOAuthToken("devhost", home)?.accessToken.startsWith("device-")).toBe(true);

        await runOAuthLogoutViaKernel(fakeKernel(home), "devhost", home);
        expect(readOAuthToken("devhost", home)).toBeUndefined();
        await expect(runOAuthLogoutViaKernel(fakeKernel(home), "devhost", home)).rejects.toThrow(
          "no oauth token",
        );
      } finally {
        idp.stop();
      }
    });
  });

  test("device login without kernel refuses under EffectHost-on", async () => {
    await withEffectHost(async () => {
      const idp = startFakeOAuthIdp();
      const home = tempDir("hz-oauth-login-nokernel-");
      try {
        await expect(
          runDeviceCodeLogin(
            {
              id: "devhost",
              baseUrl: "https://api.example/v1",
              oauth: {
                clientId: "hermetic-test-client",
                authorizeUrl: `${idp.baseUrl}/authorize`,
                tokenUrl: `${idp.baseUrl}/token`,
                deviceAuthorizationUrl: `${idp.baseUrl}/device`,
              },
            },
            { home, fetcher: idp.fetch, pollMs: 1, timeoutMs: 10_000 },
          ),
        ).rejects.toThrow("effect-host-kernel");
      } finally {
        idp.stop();
      }
    });
  });
});
