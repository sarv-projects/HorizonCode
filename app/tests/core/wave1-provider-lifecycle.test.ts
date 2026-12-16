import { describe, expect, test } from "bun:test";
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_TOTAL_TIMEOUT_MS,
  LONG_HEADER_TIMEOUT_MS,
  LONG_IDLE_TIMEOUT_MS,
  LONG_TOTAL_TIMEOUT_MS,
  isLongReasoningModelFamily,
  resolveIdleTimeoutMs,
  resolveProviderTimeouts,
} from "../../src/core/providers/timeout";
import {
  classifyProviderFailure,
  isMediaLimitMessage,
  isPayloadTooLargeMessage,
} from "../../src/core/providers/failure-codes";
import {
  prependToolRepairNote,
  repairToolInput,
  type RepairJsonSchema,
} from "../../src/core/tool-input-repair";
import { createSessionRunCoordinator } from "../../src/core/session-run-coordinator";

describe("Wave 1A: model-family-aware provider timeouts (opencode provider.ts)", () => {
  test("preserves exact legacy defaults when modelFamily is omitted", () => {
    expect(resolveProviderTimeouts({}, {})).toEqual({
      requestMs: DEFAULT_REQUEST_TIMEOUT_MS,
      totalMs: DEFAULT_TOTAL_TIMEOUT_MS,
      idleMs: DEFAULT_IDLE_TIMEOUT_MS,
    });
  });

  test("extends header/idle/total budgets for reasoning model families", () => {
    expect(isLongReasoningModelFamily("deepseek-ai/deepseek-r1")).toBe(true);
    expect(isLongReasoningModelFamily("google/gemini-2.5-pro")).toBe(true);
    expect(isLongReasoningModelFamily("o3-mini")).toBe(true);
    expect(isLongReasoningModelFamily("claude-sonnet-4-5")).toBe(false);
    expect(resolveProviderTimeouts({ modelFamily: "deepseek-reasoner" }, {})).toEqual({
      requestMs: LONG_HEADER_TIMEOUT_MS,
      totalMs: LONG_TOTAL_TIMEOUT_MS,
      idleMs: LONG_IDLE_TIMEOUT_MS,
    });
    expect(resolveIdleTimeoutMs(undefined, {}, "gemini-2.5-flash")).toBe(LONG_IDLE_TIMEOUT_MS);
  });

  test("explicit options and env overrides still take precedence", () => {
    expect(
      resolveProviderTimeouts(
        { modelFamily: "deepseek-r1", requestMs: 5_000 },
        { HZ_PROVIDER_IDLE_TIMEOUT_MS: "12000" },
      ),
    ).toEqual({
      requestMs: 5_000,
      totalMs: LONG_TOTAL_TIMEOUT_MS,
      idleMs: 12_000,
    });
  });
});

describe("Wave 1B: provider failure taxonomy (opencode provider-error.ts)", () => {
  test("recognizes Z.ai, Cloudflare, DeepInfra, and Novita context overflows", () => {
    expect(classifyProviderFailure(400, "Prompt 超长")).toBe("CONTEXT_WINDOW_EXCEEDED");
    expect(classifyProviderFailure(413, "exceeded this model context window limit")).toBe("CONTEXT_WINDOW_EXCEEDED");
    expect(classifyProviderFailure(400, "requested input length 150000 exceeds maximum input length")).toBe("CONTEXT_WINDOW_EXCEEDED");
  });

  test("excludes byte-size payload caps and Bedrock throttles from context overflow", () => {
    expect(isPayloadTooLargeMessage("request bodies must be at most 64 mb")).toBe(true);
    expect(classifyProviderFailure(400, "request bodies must be at most 64 mb")).toBe("UNKNOWN");
    expect(classifyProviderFailure(429, "Too many tokens per day, please wait")).toBe("RATE_LIMIT");
  });

  test("classifies media limits, auth errors, and billing quota codes accurately", () => {
    expect(isMediaLimitMessage("too_many_images: max 20")).toBe(true);
    expect(classifyProviderFailure(400, "too_many_images: max 20")).toBe("IMAGE_OFFLOAD_REQUIRED");
    expect(classifyProviderFailure(400, "INVALID_ARGUMENT: api_key_invalid")).toBe("AUTH");
    expect(classifyProviderFailure(429, "creditlimitexceeded")).toBe("QUOTA");
  });
});

describe("Wave 1C: schema-driven tool input repair (opencode tool-input-repair.ts)", () => {
  const schema: RepairJsonSchema = {
    type: "object",
    additionalProperties: false,
    required: ["command"],
    properties: {
      command: { type: "string" },
      cwd: { type: "string" },
      timeout: { type: "integer" },
      dryRun: { type: "boolean" },
      tags: { type: "array", items: { type: "string" } },
    },
  };

  test("repairs stringified JSON, numeric/boolean strings, workdir->cwd, optional null, closed extras, and aliases", () => {
    const res = repairToolInput({
      tool: "Bash",
      input: '{"command":"bun test","workdir":"app","timeout":"30","dryRun":"false","tags":"alpha","extra":1,"cwd":null}',
      schema,
      availableTools: new Set(["shell", "read"]),
    });
    expect(res.tool).toBe("shell");
    expect(res.aliased).toBe(true);
    expect(res.repaired).toBe(true);
    expect(res.input).toEqual({
      command: "bun test",
      timeout: 30,
      dryRun: false,
      tags: ["alpha"],
    });
    expect(res.note).toContain('There is no "Bash" tool');
    expect(prependToolRepairNote("ok", res.note)).toContain("<tool-repair>");
  });
});

describe("Wave 1D: per-session doorbell run coordinator (opencode run-coordinator.ts)", () => {
  test("serializes per-session drains and rings doorbell for mid-drain wakes", async () => {
    const scopes: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let calls = 0;

    const coord = createSessionRunCoordinator<string>({
      async drain(_key, ctx) {
        calls += 1;
        scopes.push(ctx.scope);
        if (calls === 1) await firstGate;
      },
    });

    const p1 = coord.run("s1", { scope: "turn" });
    await Promise.resolve();
    expect(coord.isActive("s1")).toBe(true);
    coord.wake("s1", "steer");
    releaseFirst();
    await p1;
    await coord.awaitIdle("s1");

    expect(scopes).toEqual(["turn", "steer"]);
    expect(coord.isActive("s1")).toBe(false);
  });

  test("interrupts active drain with AbortSignal and reason", async () => {
    let seenReason: unknown;
    let settledReason: string | undefined;
    const coord = createSessionRunCoordinator<string, string>({
      async drain(_key, ctx) {
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener("abort", () => {
            seenReason = ctx.signal.reason;
            resolve();
          });
        });
      },
      settled(_key, out) {
        settledReason = out.reason;
      },
    });

    const p = coord.run("s2");
    await Promise.resolve();
    expect(coord.interrupt("s2", "user-cancel")).toBe(true);
    await p;
    expect(seenReason).toBe("user-cancel");
    expect(settledReason).toBe("user-cancel");
  });
});
