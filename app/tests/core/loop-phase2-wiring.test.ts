import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { Provider, ProviderEvent, ProviderRequest, RuntimeEvent } from "../../src/contracts";
import { CLEARED_TOOL_RESULT_MARKER } from "../../src/core/compaction-micro";
import { KernelClient } from "../../src/core/kernel";
import { runTurn, type LoopDeps } from "../../src/core/loop";
import { workspaceStateDir } from "../../src/core/paths";
import { SessionStore } from "../../src/core/session";

let workspace: string;
let store: SessionStore | undefined;
const savedEnv: Record<string, string | undefined> = {};

function setEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), "hz-loop-phase2-wiring-"));
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete savedEnv[k];
  }
  if (store) {
    try {
      store.close();
    } catch {
      /* ignore */
    }
    store = undefined;
  }
  try {
    rmSync(workspace, { recursive: true, force: true });
  } catch {
    /* ignore on Windows */
  }
});

function makeDeps(
  provider: Provider,
  notices: string[],
  overrides: Partial<LoopDeps> = {},
): LoopDeps {
  const kernel = new KernelClient({
    workspace,
    stateDir: path.join(workspaceStateDir(workspace), "kernel"),
  });
  store = new SessionStore(workspace);
  const session = store.createSession();
  return {
    workspace,
    sessionId: session.id,
    store,
    kernel,
    provider,
    model: "test-model",
    sessionLeases: [],
    callbacks: {
      onEvent(e: RuntimeEvent) {
        if (e.type === "notice") {
          notices.push(e.message);
        }
      },
    },
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe("Phase 2B Superset Engine Wiring in loop.ts", () => {
  test("1. PromptCacheForensics detects a cache-read drop across steps and emits diagnostic notice", async () => {
    const sampleFile = path.join(workspace, "notes.txt");
    writeFileSync(sampleFile, "hello cache forensics\n", "utf8");

    let step = 0;
    const provider: Provider = {
      name: "scripted-cache-forensics",
      async *stream(): AsyncIterable<ProviderEvent> {
        step += 1;
        if (step === 1) {
          yield {
            type: "tool_call",
            id: "call_read_1",
            name: "read",
            arguments: JSON.stringify({ path: "notes.txt" }),
          };
          yield {
            type: "done",
            stopReason: "tool_use",
            usage: {
              inputTokens: 1_000,
              outputTokens: 80,
              cacheReadInputTokens: 10_000,
            },
          };
        } else {
          yield { type: "text", text: "Read complete." };
          yield {
            type: "done",
            stopReason: "end",
            usage: {
              inputTokens: 9_500,
              outputTokens: 60,
              cacheReadInputTokens: 1_000,
            },
          };
        }
      },
    };

    const notices: string[] = [];
    const deps = makeDeps(provider, notices);
    const res = await runTurn(deps, "Read notes.txt");

    expect(res.aborted).toBe(false);
    expect(res.text).toContain("Read complete.");
    const cacheBreakNotices = notices.filter((n) => n.includes("prompt cache break detected"));
    expect(cacheBreakNotices.length).toBe(1);
    expect(cacheBreakNotices[0]).toContain("9000 tokens");
    expect(cacheBreakNotices[0]).toContain("signals:");
  });

  test("2a. Cold-path microCompactColdPath clears older stale tool results when idle gap >= threshold", async () => {
    const capturedRequests: ProviderRequest[] = [];
    const provider: Provider = {
      name: "scripted-micro-compact",
      async *stream(req: ProviderRequest): AsyncIterable<ProviderEvent> {
        capturedRequests.push(req);
        yield { type: "text", text: "Micro-compact verified." };
        yield { type: "done", stopReason: "end" };
      },
    };

    const notices: string[] = [];
    const deps = makeDeps(provider, notices, {
      lastAssistantTsMs: Date.now() - 10 * 60_000,
      microCompactGapThresholdMinutes: 5,
    });

    // Seed 5 prior read tool results (keepRecent default = 3 => oldest 2 should be cleared).
    for (let i = 1; i <= 5; i += 1) {
      const callId = `hist_read_${i}`;
      deps.store.appendMessage(deps.sessionId, {
        role: "assistant",
        content: "",
        toolCalls: [{ id: callId, name: "read", arguments: JSON.stringify({ path: `f${i}.txt` }) }],
      });
      deps.store.appendMessage(deps.sessionId, {
        role: "tool",
        toolCallId: callId,
        toolName: "read",
        content: `PAYLOAD_${i}_` + "x".repeat(400),
      });
    }

    const res = await runTurn(deps, "Continue after idle break");

    expect(res.aborted).toBe(false);
    expect(capturedRequests.length).toBe(1);
    const sentTools = capturedRequests[0]!.messages.filter((m) => m.role === "tool");
    expect(sentTools.length).toBe(5);
    expect(sentTools[0]!.content).toBe(CLEARED_TOOL_RESULT_MARKER);
    expect(sentTools[1]!.content).toBe(CLEARED_TOOL_RESULT_MARKER);
    expect(String(sentTools[2]!.content)).toContain("PAYLOAD_3_");
    expect(String(sentTools[3]!.content)).toContain("PAYLOAD_4_");
    expect(String(sentTools[4]!.content)).toContain("PAYLOAD_5_");
    expect(notices.some((n) => n.includes("micro-compact (cold path): cleared 2 stale tool results"))).toBe(true);
  });

  test("2b. AutoCompactCircuitBreaker trips cleanly after 3 consecutive compaction failures", async () => {
    let providerCalls = 0;
    const provider: Provider = {
      name: "scripted-persistent-overflow",
      async *stream(): AsyncIterable<ProviderEvent> {
        providerCalls += 1;
        yield {
          type: "error",
          message: "Context window still exceeded",
          code: "CONTEXT_WINDOW_EXCEEDED",
        };
      },
    };

    const notices: string[] = [];
    const deps = makeDeps(provider, notices);
    for (let i = 0; i < 12; i += 1) {
      deps.store.appendMessage(deps.sessionId, { role: "user", content: `Turn ${i}` });
      deps.store.appendMessage(deps.sessionId, { role: "assistant", content: `Reply ${i}` });
    }

    const res = await runTurn(deps, "Trigger persistent overflow");

    expect(res.exit.terminal).toBe("failed");
    // Initial call + 3 emergency compaction retries = 4 total calls; 4th failure trips breaker
    // instead of attempting the 4th ladder rung.
    expect(providerCalls).toBe(4);
    expect(
      notices.some((n) => n.includes("auto-compact circuit breaker tripped after 3 consecutive failures")),
    ).toBe(true);
  });

  test("3. Provider-anchored fitOutputTokensToContextWindow clamps maxTokens after large parallel tool results", async () => {
    // Write two ~6KB files (~1,500 tokens each => ~3,300+ tail tokens with +10% margin)
    writeFileSync(path.join(workspace, "big1.txt"), "A".repeat(6_000), "utf8");
    writeFileSync(path.join(workspace, "big2.txt"), "B".repeat(6_000), "utf8");

    const observedMaxTokens: number[] = [];
    let step = 0;
    const provider: Provider = {
      name: "scripted-output-fit",
      async *stream(req: ProviderRequest): AsyncIterable<ProviderEvent> {
        observedMaxTokens.push(req.maxTokens);
        step += 1;
        if (step === 1) {
          yield {
            type: "tool_call",
            id: "read_big_1",
            name: "read",
            arguments: JSON.stringify({ path: "big1.txt" }),
          };
          yield {
            type: "tool_call",
            id: "read_big_2",
            name: "read",
            arguments: JSON.stringify({ path: "big2.txt" }),
          };
          yield {
            type: "done",
            stopReason: "tool_use",
            usage: {
              inputTokens: 19_000,
              outputTokens: 120,
              cacheReadInputTokens: 1_000,
            },
          };
        } else {
          yield { type: "text", text: "Clamped safely." };
          yield { type: "done", stopReason: "end" };
        }
      },
    };

    const notices: string[] = [];
    const deps = makeDeps(provider, notices, {
      contextWindowTokens: 25_000,
      systemOverride: "You are a concise assistant.",
      toolFilter: (name) => name === "read",
    });

    const res = await runTurn(deps, "Read big1.txt and big2.txt in parallel");

    expect(res.aborted).toBe(false);
    expect(res.text).toContain("Clamped safely.");
    expect(observedMaxTokens.length).toBe(2);
    // Step 1 fits easily within 25,000; step 2 anchors on 20,000 + ~3,300 tail + 64 headway => clamped < 2,500.
    expect(observedMaxTokens[0]!).toBeGreaterThanOrEqual(4_096);
    expect(observedMaxTokens[1]!).toBeLessThan(observedMaxTokens[0]!);
    expect(observedMaxTokens[1]!).toBeLessThanOrEqual(2_500);
    expect(observedMaxTokens[1]!).toBeGreaterThanOrEqual(256);
  });

  test("4. StreamingToolExecutor aborts sibling shell calls on shell error while non-shell calls succeed", async () => {
    setEnv("HZ_STREAMING_TOOL_EXEC", "1");
    writeFileSync(path.join(workspace, "keep.txt"), "NON_SHELL_OK", "utf8");
    const markerPath = path.join(workspace, "should-not-exist.txt");

    let step = 0;
    const provider: Provider = {
      name: "scripted-streaming-tools",
      async *stream(): AsyncIterable<ProviderEvent> {
        step += 1;
        if (step === 1) {
          yield {
            type: "tool_call",
            id: "sh_fail_1",
            name: "shell",
            arguments: JSON.stringify({ command: "bun -e \"process.exit(1)\"" }),
          };
          yield {
            type: "tool_call",
            id: "sh_sib_2",
            name: "shell",
            arguments: JSON.stringify({ command: `echo ran > "${markerPath}"` }),
          };
          yield {
            type: "tool_call",
            id: "read_ok_3",
            name: "read",
            arguments: JSON.stringify({ path: "keep.txt" }),
          };
          yield { type: "done", stopReason: "tool_use" };
        } else {
          yield { type: "text", text: "Batch handled cleanly." };
          yield { type: "done", stopReason: "end" };
        }
      },
    };

    const notices: string[] = [];
    const deps = makeDeps(provider, notices, {
      approve: async () => true,
    });

    const res = await runTurn(deps, "Run shell commands and read keep.txt");

    expect(res.aborted).toBe(false);
    expect(res.text).toContain("Batch handled cleanly.");
    // Sibling shell command must never have executed.
    expect(existsSync(markerPath)).toBe(false);
    // Verify transcript has paired tool results for all 3 calls:
    // sh_sib_2 aborted due to sibling shell error, read_ok_3 succeeded with file contents.
    const history = deps.store.history(deps.sessionId);
    const toolResults = history.filter((m) => m.role === "tool");
    const sibResult = toolResults.find((m) => m.toolCallId === "sh_sib_2");
    const readResult = toolResults.find((m) => m.toolCallId === "read_ok_3");
    expect(sibResult).toBeDefined();
    expect(String(sibResult?.content)).toContain("aborted due to sibling shell tool error");
    expect(readResult).toBeDefined();
    expect(String(readResult?.content)).toContain("NON_SHELL_OK");
    expect(notices.some((n) => n.includes("sibling shell tool aborted: shell (sh_sib_2)"))).toBe(true);
  }, 15_000);
});
