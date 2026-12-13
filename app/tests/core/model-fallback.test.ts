/**
 * model-fallback.test.ts — cross-model fallback chain (ruling **1284**,
 * aider/litellm fallbacks reduced): when a target fails BEFORE emitting any
 * text/tool/thinking event, the next model takes the same request. A failure
 * after meaningful output never falls back (would duplicate output).
 */
import { describe, expect, test } from "bun:test";
import type { Provider, ProviderEvent, ProviderRequest } from "../../src/contracts";
import { loadConfig } from "../../src/core/config";
import { makeProvider } from "../../src/core/providers/index";
import {
  createModelFallbackProvider,
  parseModelFallbackEntries,
  parseModelFallbacks,
} from "../../src/core/providers/model-fallback";

function req(over: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: "m1",
    system: "SYS",
    messages: [{ role: "user", content: "hello" }],
    tools: [],
    signal: new AbortController().signal,
    ...over,
  };
}

function fakeProvider(name: string, script: Array<ProviderEvent[] | Error>, seenModels: string[]): Provider {
  let call = 0;
  return {
    name,
    async *stream(r: ProviderRequest): AsyncIterable<ProviderEvent> {
      seenModels.push(r.model);
      const step = script[Math.min(call, script.length - 1)];
      call += 1;
      if (step instanceof Error) throw step;
      for (const e of step ?? []) yield e;
    },
  };
}

async function drain(p: Provider, r: ProviderRequest): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const e of p.stream(r)) out.push(e);
  return out;
}

describe("model fallback provider (1284)", () => {
  test("pre-output error falls through to the next model with a notice", async () => {
    const seen: string[] = [];
    const p1 = fakeProvider("p1", [[{ type: "error", message: "overloaded", code: "OVERLOADED" }]], seen);
    const p2 = fakeProvider(
      "p2",
      [[{ type: "text", text: "from fallback" }, { type: "done", stopReason: "end" }]],
      seen,
    );
    const wrapped = createModelFallbackProvider([
      { provider: p1, model: "m1" },
      { provider: p2, model: "m2" },
    ]);
    const events = await drain(wrapped, req());
    expect(seen).toEqual(["m1", "m2"]);
    expect(events).toEqual([
      { type: "notice", message: expect.stringContaining("m1") },
      { type: "text", text: "from fallback" },
      { type: "done", stopReason: "end" },
    ]);
    expect(JSON.stringify(events[0])).toContain("m2");
    expect(JSON.stringify(events[0])).toContain("overloaded");
  });

  test("a thrown stream before output also falls back", async () => {
    const seen: string[] = [];
    const p1 = fakeProvider("p1", [new Error("connect reset")], seen);
    const p2 = fakeProvider("p2", [[{ type: "text", text: "ok" }, { type: "done", stopReason: "end" }]], seen);
    const wrapped = createModelFallbackProvider([
      { provider: p1, model: "m1" },
      { provider: p2, model: "m2" },
    ]);
    const events = await drain(wrapped, req());
    expect(events.some((e) => e.type === "text")).toBe(true);
  });

  test("mid-stream failure after text never falls back", async () => {
    const seen: string[] = [];
    const p1 = fakeProvider(
      "p1",
      [[{ type: "text", text: "partial" }, { type: "error", message: "mid-stream died" }]],
      seen,
    );
    const p2 = fakeProvider("p2", [[{ type: "text", text: "should not run" }]], seen);
    const wrapped = createModelFallbackProvider([
      { provider: p1, model: "m1" },
      { provider: p2, model: "m2" },
    ]);
    const events = await drain(wrapped, req());
    expect(seen).toEqual(["m1"]);
    expect(events).toEqual([
      { type: "text", text: "partial" },
      { type: "error", message: "mid-stream died" },
    ]);
  });

  test("when every target fails pre-output, the last error surfaces", async () => {
    const seen: string[] = [];
    const p1 = fakeProvider("p1", [[{ type: "error", message: "first down" }]], seen);
    const p2 = fakeProvider("p2", [[{ type: "error", message: "second down", code: "AUTH" }]], seen);
    const wrapped = createModelFallbackProvider([
      { provider: p1, model: "m1" },
      { provider: p2, model: "m2" },
    ]);
    const events = await drain(wrapped, req());
    expect(events).toEqual([
      { type: "notice", message: expect.stringContaining("m1") },
      { type: "error", message: "second down", code: "AUTH" },
    ]);
  });

  test("aborted signal consumes nothing and yields abort done", async () => {
    const seen: string[] = [];
    const p1 = fakeProvider("p1", [[{ type: "text", text: "x" }]], seen);
    const wrapped = createModelFallbackProvider([{ provider: p1, model: "m1" }]);
    const controller = new AbortController();
    controller.abort();
    const events = await drain(wrapped, req({ signal: controller.signal }));
    expect(events).toEqual([{ type: "done", stopReason: "abort" }]);
    expect(seen).toEqual([]);
  });

  test("single target passes events through unchanged", async () => {
    const seen: string[] = [];
    const p1 = fakeProvider(
      "p1",
      [[{ type: "notice", message: "n" }, { type: "text", text: "hi" }, { type: "done", stopReason: "end" }]],
      seen,
    );
    const wrapped = createModelFallbackProvider([{ provider: p1, model: "m1" }]);
    expect(wrapped.name).toBe("p1");
    const events = await drain(wrapped, req());
    expect(events).toEqual([
      { type: "notice", message: "n" },
      { type: "text", text: "hi" },
      { type: "done", stopReason: "end" },
    ]);
  });

  test("empty targets refused at construction", () => {
    expect(() => createModelFallbackProvider([])).toThrow(/at least one/);
  });

  test("cross-provider wiring: google missing key falls back to anthropic entry (1285)", async () => {
    const prev = process.env.HZ_FALLBACK_MODELS;
    process.env.HZ_FALLBACK_MODELS = "anthropic:claude-fallback-test";
    try {
      const missingPath = `${process.cwd()}/.hz-fallback-test-missing-config.json`;
      const cfg = loadConfig({ HZ_PROVIDER: "google", HZ_MODEL: "gemini-2.5-flash" }, missingPath);
      const provider = makeProvider(cfg);
      const events = await drain(provider, req({ model: "gemini-2.5-flash" }));
      expect(events[0]?.type).toBe("notice");
      expect(JSON.stringify(events[0])).toContain("gemini-2.5-flash");
      expect(JSON.stringify(events[0])).toContain("claude-fallback-test");
      const last = events[events.length - 1];
      expect(last?.type).toBe("error");
      expect(JSON.stringify(last)).toContain("No API key for anthropic");
    } finally {
      if (prev === undefined) delete process.env.HZ_FALLBACK_MODELS;
      else process.env.HZ_FALLBACK_MODELS = prev;
    }
  });

  test("parseModelFallbackEntries splits provider:model, bare entries stay same-provider", () => {
    expect(parseModelFallbackEntries("openai:gpt-x, m2, anthropic:claude-y")).toEqual([
      { provider: "openai", model: "gpt-x" },
      { model: "m2" },
      { provider: "anthropic", model: "claude-y" },
    ]);
    expect(parseModelFallbackEntries("a:b:c")).toEqual([{ provider: "a", model: "b:c" }]);
    expect(parseModelFallbackEntries("")).toEqual([]);
    expect(parseModelFallbackEntries(undefined)).toEqual([]);
    expect(parseModelFallbackEntries("Bad Provider:x, ok-model")).toEqual([{ model: "ok-model" }]);
  });

  test("entries may carry @baseUrl overrides (1287)", () => {
    expect(parseModelFallbackEntries("anthropic:claude-y@https://proxy.example/v1")).toEqual([
      { provider: "anthropic", model: "claude-y", baseUrl: "https://proxy.example/v1" },
    ]);
    expect(parseModelFallbackEntries("m2@http://127.0.0.1:8000/v1")).toEqual([
      { model: "m2", baseUrl: "http://127.0.0.1:8000/v1" },
    ]);
    // a non-URL @ suffix stays part of the model id
    expect(parseModelFallbackEntries("model@latest")).toEqual([{ model: "model@latest" }]);
  });

  test("parseModelFallbacks trims, drops empties, dedupes in order", () => {
    expect(parseModelFallbacks(undefined)).toEqual([]);
    expect(parseModelFallbacks("")).toEqual([]);
    expect(parseModelFallbacks(" a, b,,a, ")).toEqual(["a", "b"]);
    expect(parseModelFallbacks("only")).toEqual(["only"]);
  });
});
