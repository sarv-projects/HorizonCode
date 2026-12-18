/**
 * track-b-providers-vertex-mantle.test.ts — Track B provider tests:
 *  - vertex.ts RS256 JWT construction + signature verification + token exchange
 *  - vertex.ts URL routing (Google Gemini vs Anthropic-on-Vertex vs global)
 *  - vertex.ts streaming for both Gemini and Claude-on-Vertex
 *  - byteplus and volcengine presets in provider-presets.ts
 *  - Amazon Bedrock Mantle (HZ_BEDROCK_MANTLE=1 & bedrock-mantle endpoint prefix)
 *  - google-vertex wiring in config.ts & providers/index.ts without breaking PROVIDER_NAMES
 */

import { describe, expect, test } from "bun:test";
import { createVerify, generateKeyPairSync } from "node:crypto";
import type { ProviderEvent, ProviderRequest } from "../../src/contracts";
import { loadConfig, missingKey, PROVIDER_NAMES } from "../../src/core/config";
import { findProviderPreset, resolveProviderPresetKey } from "../../src/core/provider-presets";
import {
  bedrockConverseUrl,
  bedrockEndpointForRegion,
  createBedrockProvider,
  isBedrockMantleEnabled,
} from "../../src/core/providers/bedrock";
import { makeProvider } from "../../src/core/providers/index";
import {
  DEFAULT_VERTEX_TOKEN_URI,
  VERTEX_ANTHROPIC_VERSION,
  VERTEX_OAUTH_SCOPE,
  buildVertexJwtAssertion,
  createVertexProvider,
  exchangeVertexServiceAccountToken,
  isVertexAnthropicModel,
  resolveVertexUrl,
  type VertexServiceAccount,
} from "../../src/core/providers/vertex";

const encoder = new TextEncoder();

function sseResponse(lines: string[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(line));
      controller.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}

function makeReq(model: string): ProviderRequest {
  return {
    model,
    system: "Be brief.",
    messages: [{ role: "user", content: "Hi" }],
    tools: [],
    signal: new AbortController().signal,
  };
}

async function collect(iter: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

describe("vertex.ts JWT auth, URL routing, and streaming", () => {
  test("builds a valid RS256-signed JWT assertion verifiable with the public key", () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    const sa: VertexServiceAccount = {
      client_email: "horizon-bot@demo-project.local",
      private_key: privateKey,
    };

    const jwt = buildVertexJwtAssertion(sa, 1_700_000_000);
    const parts = jwt.split(".");
    expect(parts).toHaveLength(3);

    const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    expect(header).toEqual({ alg: "RS256", typ: "JWT" });
    expect(payload).toEqual({
      iss: sa.client_email,
      scope: VERTEX_OAUTH_SCOPE,
      aud: DEFAULT_VERTEX_TOKEN_URI,
      iat: 1_700_000_000,
      exp: 1_700_003_600,
    });

    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${parts[0]}.${parts[1]}`);
    verifier.end();
    expect(verifier.verify(publicKey, Buffer.from(parts[2]!, "base64url"))).toBe(true);
  });

  test("resolves Vertex URLs for regional Google, global Google, and Anthropic-on-Vertex publishers", () => {
    expect(isVertexAnthropicModel("claude-3-7-sonnet@20250219")).toBe(true);
    expect(isVertexAnthropicModel("gemini-2.5-pro")).toBe(false);

    const regionalGoogle = new URL(
      resolveVertexUrl({ project: "my-proj", location: "us-central1", model: "gemini-2.5-pro" }),
    );
    expect(regionalGoogle.protocol).toBe("https:");
    expect(regionalGoogle.hostname).toBe(`${"us-central1"}-aiplatform.googleapis.com`);
    expect(regionalGoogle.pathname).toBe(
      "/v1/projects/my-proj/locations/us-central1/publishers/google/models/gemini-2.5-pro:streamGenerateContent",
    );
    expect(regionalGoogle.search).toBe("?alt=sse");

    const globalGoogle = new URL(
      resolveVertexUrl({ project: "my-proj", location: "global", model: "gemini-2.5-flash" }),
    );
    expect(globalGoogle.hostname).toBe("aiplatform.googleapis.com");
    expect(globalGoogle.pathname).toBe(
      "/v1/projects/my-proj/locations/global/publishers/google/models/gemini-2.5-flash:streamGenerateContent",
    );

    const regionalAnthropic = new URL(
      resolveVertexUrl({ project: "my-proj", location: "us-east5", model: "claude-sonnet-4-5@20250929" }),
    );
    expect(regionalAnthropic.hostname).toBe(`${"us-east5"}-aiplatform.googleapis.com`);
    expect(regionalAnthropic.pathname).toBe(
      "/v1/projects/my-proj/locations/us-east5/publishers/anthropic/models/claude-sonnet-4-5%4020250929:streamRawPredict",
    );
  });

  test("exchanges service-account JWT for bearer token and streams Gemini + Claude-on-Vertex responses", async () => {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const sa: VertexServiceAccount = {
      client_email: "svc@my-proj.local",
      private_key: privateKey,
    };

    const tokenCalls: string[] = [];
    const exchanged = await exchangeVertexServiceAccountToken(sa, {
      nowSec: 1_700_000_000,
      fetch: async (url, init) => {
        tokenCalls.push(url);
        expect(String(init?.body)).toContain("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer");
        return new Response(JSON.stringify({ access_token: "ya29.test-token", expires_in: 3600 }), {
          headers: { "content-type": "application/json" },
        });
      },
    });
    expect(tokenCalls).toEqual([DEFAULT_VERTEX_TOKEN_URI]);
    expect(exchanged.accessToken).toBe("ya29.test-token");

    // 1. Gemini streaming on Vertex with explicit accessToken
    const seenUrls: string[] = [];
    const seenAuth: string[] = [];
    const geminiProvider = createVertexProvider({
      project: "proj-1",
      location: "us-central1",
      accessToken: "ya29.explicit",
      fetch: async (url, init) => {
        seenUrls.push(url);
        seenAuth.push(String((init?.headers as Record<string, string>)["authorization"]));
        return sseResponse([
          `data: ${JSON.stringify({
            candidates: [{ content: { parts: [{ text: "Hello Vertex" }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3 },
          })}\n\n`,
        ]);
      },
    });
    const geminiEvents = await collect(geminiProvider.stream(makeReq("gemini-2.5-flash")));
    expect(seenUrls[0]).toContain("/publishers/google/models/gemini-2.5-flash:streamGenerateContent?alt=sse");
    expect(seenAuth[0]).toBe("Bearer ya29.explicit");
    expect(geminiEvents).toEqual([
      { type: "text", text: "Hello Vertex" },
      { type: "done", stopReason: "end", usage: { inputTokens: 5, outputTokens: 3 } },
    ]);

    // 2. Claude-on-Vertex streaming with anthropic_version payload
    let claudeBody: Record<string, unknown> = {};
    const claudeProvider = createVertexProvider({
      project: "proj-1",
      location: "us-east5",
      accessToken: "ya29.claude",
      fetch: async (url, init) => {
        expect(url).toContain("/publishers/anthropic/models/claude-sonnet-4-5:streamRawPredict");
        claudeBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return sseResponse([
          `data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 7 } } })}\n\n`,
          `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Claude on Vertex" } })}\n\n`,
          `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } })}\n\n`,
        ]);
      },
    });
    const claudeEvents = await collect(claudeProvider.stream(makeReq("claude-sonnet-4-5")));
    expect(claudeBody.anthropic_version).toBe(VERTEX_ANTHROPIC_VERSION);
    expect(claudeEvents).toEqual([
      { type: "text", text: "Claude on Vertex" },
      { type: "done", stopReason: "end", usage: { inputTokens: 7, outputTokens: 4 } },
    ]);
  });
});

describe("byteplus & volcengine presets + Bedrock Mantle + google-vertex wiring", () => {
  test("byteplus and volcengine presets resolve cleanly by id and alias", () => {
    const bp = findProviderPreset("byteplus");
    expect(bp).toBeDefined();
    expect(bp?.id).toBe("byteplus");
    expect(bp?.envVar).toBe("BYTEPLUS_API_KEY");
    expect(bp?.baseUrl).toContain("byteplus");
    expect(findProviderPreset("byteplus-ark")?.id).toBe("byteplus");
    expect(resolveProviderPresetKey(bp!, { BYTEPLUS_API_KEY: "bp-123" })).toBe("bp-123");

    const ve = findProviderPreset("volcengine");
    expect(ve).toBeDefined();
    expect(ve?.id).toBe("volcengine");
    expect(ve?.envVar).toBe("ARK_API_KEY");
    expect(ve?.baseUrl).toContain("volces");
    expect(findProviderPreset("doubao")?.id).toBe("volcengine");
    expect(resolveProviderPresetKey(ve!, { VOLCENGINE_API_KEY: "ve-456" })).toBe("ve-456");
  });

  test("Amazon Bedrock Mantle supports HZ_BEDROCK_MANTLE=1 and bedrock-mantle endpoint prefix", () => {
    expect(isBedrockMantleEnabled({ env: { HZ_BEDROCK_MANTLE: "1" } })).toBe(true);
    expect(isBedrockMantleEnabled({ env: {} })).toBe(false);

    const mantlePrefix = ["bedrock-mantle", "us-west-2", "api", "aws"].join(".");
    expect(isBedrockMantleEnabled({ endpoint: mantlePrefix, env: {} })).toBe(true);

    const mantleUrl = new URL(bedrockEndpointForRegion("us-west-2", { env: { HZ_BEDROCK_MANTLE: "1" } }));
    expect(mantleUrl.protocol).toBe("https:");
    expect(mantleUrl.hostname).toBe(mantlePrefix);

    const stdUrl = new URL(bedrockEndpointForRegion("us-west-2", { env: {} }));
    expect(stdUrl.hostname).toStartWith("bedrock-runtime.us-west-2.");

    const converse = new URL(bedrockConverseUrl(mantlePrefix, "anthropic.claude-3"));
    expect(converse.hostname).toBe(mantlePrefix);
    expect(converse.pathname).toBe("/model/anthropic.claude-3/converse-stream");

    const cfg = loadConfig(
      { HZ_PROVIDER: "bedrock", AWS_REGION: "eu-west-1", HZ_BEDROCK_MANTLE: "1" },
      "/nonexistent/config.json",
    );
    expect(new URL(cfg.baseUrl!).hostname).toStartWith("bedrock-mantle.eu-west-1.");

    const p = createBedrockProvider({
      credentials: { accessKeyId: "AKIA", secretAccessKey: "SECRET" },
      region: "us-west-2",
      mantle: true,
    });
    expect(p.name).toBe("bedrock");
  });

  test("google-vertex wires cleanly in config.ts and providers/index.ts without mutating PROVIDER_NAMES", () => {
    expect(PROVIDER_NAMES).toEqual(["anthropic", "openai", "google", "nvidia", "ollama", "azure", "bedrock", "mock"]);

    const cfg = loadConfig(
      {
        HZ_PROVIDER: "google-vertex",
        GOOGLE_VERTEX_PROJECT: "demo-proj",
        GOOGLE_VERTEX_LOCATION: "us-central1",
        GOOGLE_VERTEX_ACCESS_TOKEN: "ya29.tok",
      },
      "/nonexistent/config.json",
    );
    expect(cfg.provider).toBe("google-vertex");
    expect(cfg.model).toBeTruthy();
    expect(missingKey(cfg)).toBeNull();

    const prevProj = process.env.GOOGLE_VERTEX_PROJECT;
    const prevTok = process.env.GOOGLE_VERTEX_ACCESS_TOKEN;
    try {
      process.env.GOOGLE_VERTEX_PROJECT = "demo-proj";
      process.env.GOOGLE_VERTEX_ACCESS_TOKEN = "ya29.tok";
      const provider = makeProvider(cfg);
      expect(provider.name).toBe("google-vertex");
    } finally {
      if (prevProj === undefined) delete process.env.GOOGLE_VERTEX_PROJECT;
      else process.env.GOOGLE_VERTEX_PROJECT = prevProj;
      if (prevTok === undefined) delete process.env.GOOGLE_VERTEX_ACCESS_TOKEN;
      else process.env.GOOGLE_VERTEX_ACCESS_TOKEN = prevTok;
    }
  });
});
