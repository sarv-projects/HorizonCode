/**
 * cassette.test.ts — HTTP-cassette-style record/replay at the Provider seam
 * (ruling **1276**, OpenCode http-recorder reduced): record a scripted run's
 * requests+events to a JSON cassette, replay it later with no provider.
 */
import { describe, expect, test } from "bun:test";
import type { ProviderRequest } from "../../src/contracts";
import { createScriptedProvider, textTurn, toolCallTurn } from "../../src/core/providers/scripted";
import {
  createCassettePlayer,
  createCassetteRecorder,
  parseCassette,
  serializeCassette,
  type Cassette,
} from "../../src/core/providers/cassette";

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

async function drain(p: { stream(r: ProviderRequest): AsyncIterable<unknown> }, r: ProviderRequest) {
  const out: unknown[] = [];
  for await (const e of p.stream(r)) out.push(e);
  return out;
}

describe("cassette recorder (1276)", () => {
  test("records requests (signal dropped) and events verbatim", async () => {
    const inner = createScriptedProvider([
      textTurn("hi there"),
      toolCallTurn({ name: "read", args: { path: "a.txt" } }),
    ]);
    const rec = createCassetteRecorder(inner);
    const e1 = await drain(rec, req());
    const e2 = await drain(rec, req({ messages: [{ role: "user", content: "again" }] }));
    expect(e1).toEqual([
      { type: "text", text: "hi there" },
      { type: "done", stopReason: "end" },
    ]);
    expect(e2[1]).toEqual({ type: "done", stopReason: "tool_use" });
    const cassette = rec.cassette();
    expect(cassette.version).toBe(1);
    expect(cassette.entries).toHaveLength(2);
    expect(cassette.entries[0]?.request).toEqual({
      model: "m1",
      system: "SYS",
      messages: [{ role: "user", content: "hello" }],
      tools: [],
    });
    expect(cassette.entries[0]?.request).not.toHaveProperty("signal");
    expect(cassette.entries[1]?.events[0]).toEqual({
      type: "tool_call",
      id: "scripted-2.1",
      name: "read",
      arguments: JSON.stringify({ path: "a.txt" }),
    });
  });

  test("serialize/parse round-trips; bad version and malformed JSON refuse", async () => {
    const rec = createCassetteRecorder(createScriptedProvider([textTurn("x")]));
    await drain(rec, req());
    const json = serializeCassette(rec.cassette());
    expect(parseCassette(json)).toEqual(rec.cassette());
    expect(() => parseCassette("{not json")).toThrow();
    expect(() => parseCassette(JSON.stringify({ version: 99, entries: [] }))).toThrow(/version/);
    expect(() => parseCassette(JSON.stringify({ version: 1 }))).toThrow();
  });
});

describe("cassette player (1276)", () => {
  async function recordedCassette(): Promise<Cassette> {
    const rec = createCassetteRecorder(
      createScriptedProvider([textTurn("first"), toolCallTurn({ name: "read", args: {} })]),
    );
    await drain(rec, req());
    await drain(rec, req({ messages: [{ role: "tool", content: "result" }] }));
    return parseCassette(serializeCassette(rec.cassette()));
  }

  test("replays recorded events in order", async () => {
    const player = createCassettePlayer(await recordedCassette());
    expect(await drain(player, req())).toEqual([
      { type: "text", text: "first" },
      { type: "done", stopReason: "end" },
    ]);
    const second = await drain(player, req());
    expect(second[0]).toMatchObject({ type: "tool_call", name: "read" });
  });

  test("verifyRequests refuses a mismatched request without playing events", async () => {
    const player = createCassettePlayer(await recordedCassette(), { verifyRequests: true });
    const ok = await drain(player, req());
    expect(ok[0]).toEqual({ type: "text", text: "first" });
    const bad = await drain(player, req({ messages: [{ role: "user", content: "different" }] }));
    expect(bad).toHaveLength(1);
    expect(bad[0]).toMatchObject({ type: "error" });
    expect(JSON.stringify(bad[0])).toContain("mismatch");
  });

  test("exhausted cassette errors instead of inventing a turn", async () => {
    const player = createCassettePlayer(await recordedCassette());
    await drain(player, req());
    await drain(player, req());
    const extra = await drain(player, req());
    expect(extra).toHaveLength(1);
    expect(extra[0]).toMatchObject({ type: "error" });
    expect(JSON.stringify(extra[0])).toContain("exhausted");
  });

  test("aborted signal consumes nothing", async () => {
    const player = createCassettePlayer(await recordedCassette());
    const controller = new AbortController();
    controller.abort();
    expect(await drain(player, req({ signal: controller.signal }))).toEqual([
      { type: "done", stopReason: "abort" },
    ]);
    expect((await drain(player, req()))[0]).toEqual({ type: "text", text: "first" });
  });
});
