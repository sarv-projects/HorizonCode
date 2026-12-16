import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Provider, ProviderEvent } from "../../src/contracts";
import { runTurn, type LoopDeps } from "../../src/core/loop";
import { SessionStore } from "../../src/core/session";
import { KernelClient } from "../../src/core/kernel";
import { isLongReasoningModelFamily } from "../../src/core/providers/timeout";
import { fetchWithRetry } from "../../src/core/providers/retry";

function scriptedProvider(turns: ProviderEvent[][]): { provider: Provider; calls: () => number } {
  let index = 0;
  return {
    calls: () => index,
    provider: {
      name: "scripted",
      async *stream() {
        const events = turns[Math.min(index, turns.length - 1)] ?? [];
        index += 1;
        for (const ev of events) yield ev;
      },
    },
  };
}

function makeDeps(
  provider: Provider,
  events: Array<{ type: string; message?: string; code?: string }>,
  extra: Partial<LoopDeps> = {},
) {
  const workspace = mkdtempSync(join(tmpdir(), "hz-loop-retry-"));
  const store = new SessionStore(workspace);
  const kernel = new KernelClient({ workspace, stateDir: join(workspace, ".hzcode", "kernel") });
  const sessionId = store.createSession("retry-test").id;
  const deps: LoopDeps = {
    workspace,
    sessionId,
    provider,
    model: "minimaxai/minimax-m3.1-flash",
    store,
    kernel,
    signal: new AbortController().signal,
    callbacks: { onEvent: (ev) => events.push(ev as { type: string; message?: string; code?: string }) },
    sessionLeases: [],
    approve: async () => true,
    transientRetryDelaysMs: [1, 1, 1, 1],
    ...extra,
  };
  return {
    deps,
    cleanup: async () => {
      await kernel.close();
      store.close();
      rmSync(workspace, { recursive: true, force: true });
    },
  };
}

describe("in-loop transient LLM retry & reasoning timeouts", () => {
  test("recovers from mid-stream TRANSIENT and RATE_LIMIT errors without failing the turn", async () => {
    const events: Array<{ type: string; message?: string; code?: string }> = [];
    const { provider, calls } = scriptedProvider([
      [{ type: "text", text: "partial..." }, { type: "error", message: "no stream data for 60000ms", code: "TRANSIENT" }],
      [{ type: "error", message: "HTTP 429 rate limited", code: "RATE_LIMIT" }],
      [{ type: "text", text: "recovered cleanly" }, { type: "done", stopReason: "end" }],
    ]);
    const { deps, cleanup } = makeDeps(provider, events, { maxTransientRetries: 3 });
    try {
      const result = await runTurn(deps, "keep going");
      expect(result.exit.terminal).toBe("succeeded");
      expect(calls()).toBe(3);
      const retryNotices = events.filter((e) => e.type === "notice" && (e.message ?? "").includes("transient LLM error"));
      expect(retryNotices.length).toBe(2);
    } finally {
      await cleanup();
    }
  });

  test("fails with provider_error after exhausting maxTransientRetries", async () => {
    const events: Array<{ type: string; message?: string; code?: string }> = [];
    const { provider, calls } = scriptedProvider([
      [{ type: "error", message: "still overloaded", code: "OVERLOADED" }],
    ]);
    const { deps, cleanup } = makeDeps(provider, events, { maxTransientRetries: 2 });
    try {
      const result = await runTurn(deps, "try");
      expect(result.exit.terminal).toBe("failed");
      expect(result.exit.detail).toBe("provider_error");
      expect(calls()).toBe(3); // 1 initial + 2 retries
    } finally {
      await cleanup();
    }
  });

  test("never retries terminal AUTH or QUOTA errors", async () => {
    const events: Array<{ type: string; message?: string; code?: string }> = [];
    const { provider, calls } = scriptedProvider([
      [{ type: "error", message: "invalid api key", code: "AUTH" }],
      [{ type: "text", text: "should not reach" }, { type: "done", stopReason: "end" }],
    ]);
    const { deps, cleanup } = makeDeps(provider, events, { maxTransientRetries: 4 });
    try {
      const result = await runTurn(deps, "auth fail");
      expect(result.exit.terminal).toBe("failed");
      expect(result.exit.detail).toBe("provider_error");
      expect(calls()).toBe(1);
    } finally {
      await cleanup();
    }
  });

  test("recognizes minimax, kimi, qwen, and glm as long reasoning families", () => {
    expect(isLongReasoningModelFamily("minimaxai/minimax-m3.1-flash")).toBe(true);
    expect(isLongReasoningModelFamily("moonshotai/kimi-k2-instruct")).toBe(true);
    expect(isLongReasoningModelFamily("qwen/qwen3-coder")).toBe(true);
    expect(isLongReasoningModelFamily("zhipu/glm-4.5")).toBe(true);
    expect(isLongReasoningModelFamily("claude-sonnet-4-5")).toBe(false);
  });

  test("fetchWithRetry gives 429 rate limits up to 6 attempts by default", async () => {
    let seen = 0;
    const res = await fetchWithRetry(
      "https://example.invalid/v1/chat/completions",
      { method: "POST" },
      {
        baseDelayMs: 1,
        maxDelayMs: 2,
        fetch: async () => {
          seen += 1;
          if (seen < 6) return new Response("rate limit", { status: 429 });
          return new Response("ok", { status: 200 });
        },
      },
    );
    expect(res.status).toBe(200);
    expect(seen).toBe(6);
  });
});
