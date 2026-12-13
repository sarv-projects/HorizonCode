/**
 * oauth-provider-kernel-refresh.test.ts — provider OAuth refresh threads the
 * kernel client (ruling **1305**): under EffectHost-on, a 401-triggered
 * refresh commits through the home route instead of the refused ambient
 * writer.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { writeOAuthTokenDbViaKernel } from "../../src/core/auth/credential-db";
import { readOAuthToken } from "../../src/core/auth/store";
import type { KernelClient } from "../../src/core/kernel-client";
import { userConfigDir } from "../../src/core/paths";
import { createOpenAiCompatibleProvider } from "../../src/core/providers/openai-compatible";
import { cleanupTemps, tempDir } from "../core/helpers";
import { sseFrame, sseResponse, startServer } from "./helpers";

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
        ownerReceiptId: "rcpt-prov-1",
      };
    },
  } as unknown as KernelClient;
}

describe("openai-compatible oauth refresh via kernel (1305)", () => {
  test("401 refresh commits through the home route under EffectHost-on", async () => {
    const prev = process.env.HZ_EFFECT_HOST_KERNEL;
    process.env.HZ_EFFECT_HOST_KERNEL = "1";
    const home = tempDir("hz-oauth-provider-kernel-");
    let chatCalls = 0;
    const server = startServer((req) => {
      if (req.path === "/token") {
        return new Response(JSON.stringify({ access_token: "fresh" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      chatCalls += 1;
      if (chatCalls === 1) return new Response("unauthorized", { status: 401 });
      expect(req.headers.authorization).toBe("Bearer fresh");
      const body = sseFrame({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }) + "data: [DONE]\n\n";
      return sseResponse(body);
    });
    try {
      await writeOAuthTokenDbViaKernel(
        fakeKernel(home),
        {
          provider: "oauthhost",
          accessToken: "stale",
          refreshToken: "rtok",
          obtainedAt: new Date().toISOString(),
        },
        home,
      );
      const provider = createOpenAiCompatibleProvider({
        name: "oauthhost",
        baseUrl: server.baseUrl,
        credential: { kind: "oauth", accessToken: "stale", refreshToken: "rtok" },
        oauth: {
          clientId: "cid",
          authorizeUrl: `${server.baseUrl}/authorize`,
          tokenUrl: `${server.baseUrl}/token`,
        },
        home,
        kernel: fakeKernel(home),
      });

      const events: string[] = [];
      const ac = new AbortController();
      for await (const e of provider.stream({
        model: "m1",
        system: "",
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        signal: ac.signal,
      })) {
        if (e.type === "text") events.push(e.text);
        if (e.type === "error") events.push(`err:${e.message}`);
      }
      expect(chatCalls).toBe(2);
      expect(events.join("")).toContain("ok");
      expect(readOAuthToken("oauthhost", home)?.accessToken).toBe("fresh");
    } finally {
      server.stop();
      if (prev === undefined) delete process.env.HZ_EFFECT_HOST_KERNEL;
      else process.env.HZ_EFFECT_HOST_KERNEL = prev;
    }
  });
});
