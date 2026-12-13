/**
 * model-fallback.test.ts — cross-model fallback chain (ruling **1284**,
 * aider/litellm fallbacks reduced): when a target fails BEFORE emitting any
 * text/tool/thinking event, the next model takes the same request. A failure
 * after meaningful output never falls back (would duplicate output).
 */
import { describe, expect, test } from "bun:test";
import type { Provider, ProviderEvent, ProviderRequest } from "../../src/contracts";
import {
  createModelFallbackProvider,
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

  test("parseModelFallbacks trims, drops empties, dedupes in order", () => {
    expect(parseModelFallbacks(undefined)).toEqual([]);
    expect(parseModelFallbacks("")).toEqual([]);
    expect(parseModelFallbacks(" a, b,,a, ")).toEqual(["a", "b"]);
    expect(parseModelFallbacks("only")).toEqual(["only"]);
  });
});
