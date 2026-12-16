import { describe, expect, test } from "bun:test";
import {
  cdpClickRef,
  cdpEvalJs,
  compactAccessibilityNodes,
  diffAccessibilityTrees,
  readAccessibilityTree,
} from "../../src/core/browser-cdp";
import { createAgentLoopMonitor } from "../../src/core/loop-monitor";

function makeMockCdp(handlers: Record<string, (params: Record<string, unknown>) => unknown>) {
  const fetchImpl = (async () =>
    new Response(
      JSON.stringify([
        { id: "page-1", type: "page", title: "App", url: "http://localhost:3000", webSocketDebuggerUrl: "ws://mock" },
      ]),
      { status: 200 },
    )) as unknown as typeof fetch;

  const openWebSocket = () => {
    const listeners: Record<string, Array<(ev: { data?: unknown }) => void>> = {};
    const emit = (type: string, ev: { data?: unknown }) => {
      for (const fn of listeners[type] ?? []) fn(ev);
    };
    const ws = {
      readyState: 1,
      addEventListener(type: string, fn: (ev: { data?: unknown }) => void) {
        (listeners[type] ??= []).push(fn);
      },
      send(raw: string) {
        const req = JSON.parse(raw) as { id: number; method: string; params?: Record<string, unknown> };
        const handler = handlers[req.method];
        queueMicrotask(() => {
          const result = handler ? handler(req.params ?? {}) : {};
          emit("message", { data: JSON.stringify({ id: req.id, result }) });
        });
      },
      close() {},
    };
    return ws;
  };
  return { fetchImpl, openWebSocket };
}

describe("Wave 4A: Accessibility-Tree + Diff-Only Browser CDP", () => {
  test("reads compact AX tree with stable ref_N handles and computes diffs", async () => {
    let clickCount = 0;
    const { fetchImpl, openWebSocket } = makeMockCdp({
      "Accessibility.enable": () => ({}),
      "Accessibility.getFullAXTree": () => ({
        nodes: [
          { nodeId: "1", ignored: true, role: { value: "none" } },
          { nodeId: "2", backendDOMNodeId: 10, role: { value: "heading" }, name: { value: "Dashboard" } },
          { nodeId: "3", backendDOMNodeId: 11, role: { value: "button" }, name: { value: "Submit" } },
        ],
      }),
      "DOM.resolveNode": () => ({ object: { objectId: "obj-11" } }),
      "Runtime.callFunctionOn": () => {
        clickCount += 1;
        return { result: { value: true } };
      },
      "Runtime.evaluate": (p) => ({ result: { value: `eval:${String(p.expression)}` } }),
    });

    const tree = await readAccessibilityTree({ endpoint: "http://mock", fetchImpl, openWebSocket });
    expect(tree.ok).toBe(true);
    if (!tree.ok) return;
    expect(tree.snapshot.nodes).toHaveLength(2);
    expect(tree.snapshot.byRef.ref_2?.role).toBe("button");
    expect(tree.snapshot.byRef.ref_2?.interactive).toBe(true);

    const clickRes = await cdpClickRef(tree.snapshot, "ref_2", { endpoint: "http://mock", fetchImpl, openWebSocket });
    expect(clickRes.ok).toBe(true);
    expect(clickCount).toBe(1);

    const evalRes = await cdpEvalJs("document.title", { endpoint: "http://mock", fetchImpl, openWebSocket });
    expect(evalRes).toEqual({ ok: true, value: "eval:document.title" });

    const nextNodes = compactAccessibilityNodes([
      { nodeId: "2", backendDOMNodeId: 10, role: { value: "heading" }, name: { value: "Dashboard" } },
      { nodeId: "3", backendDOMNodeId: 11, role: { value: "button" }, name: { value: "Submitted" } },
      { nodeId: "4", backendDOMNodeId: 12, role: { value: "link" }, name: { value: "View Receipt" } },
    ]);
    const diff = diffAccessibilityTrees(tree.snapshot, {
      ...tree.snapshot,
      nodes: nextNodes,
      byRef: Object.fromEntries(nextNodes.map((n) => [n.ref, n])),
    });
    expect(diff.added).toHaveLength(1);
    expect(diff.changed).toHaveLength(1);
    expect(diff.removed).toHaveLength(0);
    expect(diff.unchangedCount).toBe(1);
    expect(diff.summary).toContain("+1 added, ~1 changed");
  });
});

describe("Wave 4B: DeepSeek-inspired AgentLoopMonitor (session-stats + repeat-tool guard)", () => {
  test("tracks TTFT, decode tok/s, tool latency, prototype-safe callIds, and escalating repeat reminders", () => {
    const mon = createAgentLoopMonitor({
      repeatThresholds: [3, 5],
      restartCountAfter: ["wait_*"],
    });

    mon.onStepStart(1, 1, 1000);
    mon.onFirstToken(1, 1, 1200);
    mon.onAssistantMessage(1, 1, 100, 2200); // llm=1200ms, ttft=200ms, decode=1000ms -> 100 tok/s

    // Prototype-key unmatched callId must not poison toolMs
    expect(mon.onToolResult("constructor", true, 2300)).toBeNull();

    // 3 identical calls (different key order) -> gentle reminder on 3rd
    mon.onToolCall("c1", "grep", { a: 1, b: 2 }, 2200);
    expect(mon.onToolResult("c1", true, 2250)).toBeNull();
    mon.onToolCall("c2", "grep", { b: 2, a: 1 }, 2250);
    expect(mon.onToolResult("c2", true, 2300)).toBeNull();
    mon.onToolCall("c3", "grep", { a: 1, b: 2 }, 2300);
    const r3 = mon.onToolResult("c3", true, 2350);
    expect(r3?.level).toBe("gentle");
    expect(r3?.consecutiveCalls).toBe(3);

    // 4th no reminder, 5th detailed reminder
    mon.onToolCall("c4", "grep", { a: 1, b: 2 }, 2350);
    expect(mon.onToolResult("c4", true, 2400)).toBeNull();
    mon.onToolCall("c5", "grep", { a: 1, b: 2 }, 2400);
    const r5 = mon.onToolResult("c5", false, 2450);
    expect(r5?.level).toBe("detailed");
    expect(r5?.message).toContain("consecutive_calls: 5");

    // Polling tool resets chain
    mon.onToolCall("c6", "wait_job", { id: "j1" }, 2450);
    expect(mon.onToolResult("c6", true, 2500)).toBeNull();

    mon.onStepEnd(1, 1);

    const snap = mon.snapshot();
    expect(snap.turns).toBe(1);
    expect(snap.steps).toBe(1);
    expect(snap.llmMs).toBe(1200);
    expect(snap.avgTtftMs).toBe(200);
    expect(snap.decodeTokPerSec).toBe(100);
    expect(snap.toolCalls).toBe(6);
    expect(snap.toolErrors).toBe(1);
    expect(snap.toolMs).toBe(300);
    expect(mon.formatStatusLine()).toContain("decode=100tok/s");
  });
});
