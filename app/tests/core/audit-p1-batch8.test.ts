import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  quarantineBadToolSchemas,
  sanitizeToolSchemaForProvider,
  validateJsonSchema,
} from "../../src/core/json-schema-validator";
import {
  extractGoogleRpcRetryDelayMs,
  isVertexRegional404,
  normalizeStopReason,
  parseOpenAiInBandStreamError,
  RejectedBetaCache,
  resolveExtraCaCertsPath,
  resolveVertexGlobalFallbackUrl,
} from "../../src/core/providers/provider-hardening";
import { buildLocalHandoff } from "../../src/core/local-handoff";
import {
  fastContentHash,
  NOOP_HARD_LIMIT,
  ReadRepeatTracker,
  REPEAT_READ_THRESHOLD,
} from "../../src/core/read-repeat-guard";
import type { ChatMsg } from "../../src/contracts";

describe("Audit P1 Batch 8: JSON Schema validator, provider hardening, local handoff, and repeat-read guard", () => {
  test("json-schema-validator validates Draft-7/2020-12 keywords, local $ref, and quarantines bad tool schemas", () => {
    const schema = {
      type: "object",
      $defs: {
        port: { type: "integer", minimum: 1, maximum: 65535 },
      },
      required: ["host", "port"],
      additionalProperties: false,
      properties: {
        host: { type: "string", minLength: 1 },
        port: { $ref: "#/$defs/port" },
        mode: { enum: ["dev", "prod"] },
      },
    };
    expect(validateJsonSchema({ host: "localhost", port: 8080, mode: "dev" }, schema).valid).toBe(true);
    const bad = validateJsonSchema({ host: "", port: 70000, extra: true }, schema);
    expect(bad.valid).toBe(false);
    expect(bad.errors.length).toBeGreaterThanOrEqual(3);

    const sanitizedGoogle = sanitizeToolSchemaForProvider(
      { $schema: "draft-2020-12", type: "object", additionalProperties: false, properties: { kind: { const: "a" } } },
      "google",
    );
    expect(sanitizedGoogle.$schema).toBeUndefined();
    expect(sanitizedGoogle.additionalProperties).toBeUndefined();
    expect((sanitizedGoogle.properties as { kind: { enum: string[] } }).kind.enum).toEqual(["a"]);

    const q = quarantineBadToolSchemas(
      [
        { name: "good_tool", parameters: { type: "object", properties: { x: { type: "string" } } } },
        { name: "bad name with spaces", parameters: { type: "object" } },
        { name: "bad_params", parameters: "not-an-object" },
      ],
      "openai",
    );
    expect(q.accepted).toHaveLength(1);
    expect(q.accepted[0]?.name).toBe("good_tool");
    expect(q.quarantined).toHaveLength(2);
  });

  test("provider-hardening handles Vertex regional 404, Google RPC RetryInfo, Anthropic rejected betas, OpenAI in-band errors, and CA certs", () => {
    const vertexBase = ["aiplatform", "googleapis", "com"].join(".");
    const regionalUrl = `https://us-central1-${vertexBase}/v1/projects/p/locations/us-central1/publishers/google/models/gemini:streamGenerateContent`;
    expect(isVertexRegional404(404, "Publisher Model not found", regionalUrl)).toBe(true);
    const globalUrl = resolveVertexGlobalFallbackUrl(regionalUrl);
    expect(globalUrl).toContain(vertexBase);
    expect(globalUrl).toContain("/locations/global/");
    expect(isVertexRegional404(404, "Publisher Model not found", globalUrl!)).toBe(false);

    const rpcBody = JSON.stringify({
      error: {
        code: 429,
        details: [{ "@type": "google.rpc.RetryInfo", retryDelay: "12.5s" }],
      },
    });
    expect(extractGoogleRpcRetryDelayMs(rpcBody)).toBe(12500);

    const betaCache = new RejectedBetaCache();
    const rej = betaCache.recordRejection(400, "invalid anthropic-beta flag: prompt-caching-2024-07-31", [
      "prompt-caching-2024-07-31",
      "interleaved-thinking-2025-05-14",
    ]);
    expect(rej).toEqual(["prompt-caching-2024-07-31"]);
    expect(betaCache.filter(["prompt-caching-2024-07-31", "interleaved-thinking-2025-05-14"])).toEqual([
      "interleaved-thinking-2025-05-14",
    ]);

    const inBand = parseOpenAiInBandStreamError({
      error: { code: "previous_response_not_found", message: "Response expired" },
    });
    expect(inBand?.retryableWithoutState).toBe(true);
    expect(normalizeStopReason("content_filter")).toBe("content-blocked");

    const dir = mkdtempSync(path.join(os.tmpdir(), "hz-batch8-ca-"));
    try {
      const caPath = path.join(dir, "ca.pem");
      writeFileSync(caPath, "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n");
      expect(resolveExtraCaCertsPath({ NODE_EXTRA_CA_CERTS: caPath })).toBe(caPath);
      expect(resolveExtraCaCertsPath({ NODE_EXTRA_CA_CERTS: path.join(dir, "missing.pem") })).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("local-handoff builds a deterministic secret-scrubbed Markdown brief with zero LLM calls", () => {
    const msgs: ChatMsg[] = [
      { role: "user", content: "Fix app/src/core/compaction.ts and do not leak sk-ant-api03-secret1234567890abcdef" },
      { role: "assistant", content: "Updated app/src/core/compaction.ts and app/src/tools/read.ts" },
    ];
    const md = buildLocalHandoff(msgs, { workspace: "HorizonCode" });
    expect(md).toContain("# Local Session Handoff");
    expect(md).toContain("app/src/core/compaction.ts");
    expect(md).not.toContain("sk-ant-api03-secret1234567890abcdef");
  });

  test("read-repeat-guard emits notice at 3 identical reads and enforces NOOP_HARD_LIMIT = 3", () => {
    expect(REPEAT_READ_THRESHOLD).toBe(3);
    expect(NOOP_HARD_LIMIT).toBe(3);
    expect(fastContentHash("abc")).toBe(fastContentHash("abc"));
    expect(fastContentHash("abc")).not.toBe(fastContentHash("abd"));

    const tracker = new ReadRepeatTracker();
    expect(tracker.recordRead("a.ts", "1-50", "hello")).toBeNull();
    expect(tracker.recordRead("a.ts", "1-50", "hello")).toBeNull();
    expect(tracker.recordRead("a.ts", "1-50", "hello")).toContain("repeat-read notice");

    expect(tracker.recordNoOpEdit().limitReached).toBe(false);
    expect(tracker.recordNoOpEdit().limitReached).toBe(false);
    expect(tracker.recordNoOpEdit().limitReached).toBe(true);
    tracker.resetNoOpEdits();
    expect(tracker.recordNoOpEdit().count).toBe(1);
  });
});
