import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { EventTypes, type ProviderRequest } from "../../src/contracts";
import {
  reconcileSessionKernel,
  sessionKernelReconcileNotice,
  receiptsPath,
  sessionEventsPath,
} from "../../src/core/session-kernel-reconcile";
import { EffectHost } from "../../src/core/effect-host";
import { kernelReconcileVerdictForRecord, sessionReconcileVerdict } from "../../src/core/effect-reconcile-probe";
import { fetchWithRetry } from "../../src/core/providers/retry";
import { runTurn, type LoopDeps } from "../../src/core/loop";
import { KernelClient } from "../../src/core/kernel-client";
import { SessionStore } from "../../src/core/session";
import type { EnvironmentInfo } from "../../src/core/system-prompt";

describe("Wave 7 live TUI fixes", () => {
  test("1. reconcileSessionKernel ignores internal effect.execute fs.write receipts", () => {
    const ws = mkdtempSync(path.join(tmpdir(), "hz-w7-rec-"));
    try {
      const sid = "sess-boot";
      const evFile = sessionEventsPath(ws, sid);
      mkdirSync(path.dirname(evFile), { recursive: true });
      writeFileSync(
        evFile,
        JSON.stringify({
          id: "e1",
          seq: 1,
          type: EventTypes.toolCall,
          payload: { id: "c1", name: "glob", effectId: "eff-glob-1" },
        }) + "\n",
      );
      const rFile = receiptsPath(ws);
      mkdirSync(path.dirname(rFile), { recursive: true });
      writeFileSync(
        rFile,
        [
          JSON.stringify({ id: "r1", seq: 1, tool: "fs.write", action: "effect.execute", effectId: "harness-gitignore-1" }),
          JSON.stringify({ id: "r2", seq: 2, tool: "fs.write", action: "effect.execute", effectId: "journal-write-2" }),
          JSON.stringify({ id: "r3", seq: 3, tool: "fs.write", action: "effect.execute", effectId: "spawn-ledger-3" }),
          JSON.stringify({ id: "r4", seq: 4, tool: "glob", action: "tool.execute", effectId: "eff-glob-1" }),
        ].join("\n") + "\n",
      );
      const report = reconcileSessionKernel(ws, sid);
      expect(report.toolCalls).toBe(1);
      expect(report.receipts).toBe(1);
      expect(report.paired).toBe(1);
      expect(report.unpairedCalls).toEqual([]);
      expect(report.unpairedReceipts).toEqual([]);
      expect(sessionKernelReconcileNotice(ws, sid)).toBeUndefined();
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("2. EffectHost settles pre-execution refusals when refusedBeforeExecution=true", () => {
    const host = new EffectHost();
    host.begin("eff-denied-1", "write", "call-1");
    host.recordObserve("eff-denied-1", {
      receiptId: "rcpt-1",
      receiptSeq: 1,
      refusedBeforeExecution: true,
    });
    expect(host.reconcileEffect("eff-denied-1")).toBe("settled");
    const recDenied = host.getRecord("eff-denied-1")!;
    expect(sessionReconcileVerdict(recDenied)).toBe("settled");
    expect(kernelReconcileVerdictForRecord(recDenied)).toBe("settled");

    // Safety guard: once allow was recorded, refusedBeforeExecution cannot bypass missing execute
    host.begin("eff-allowed-1", "write", "call-2");
    host.recordAllow("eff-allowed-1", { leaseId: "lease-1" });
    host.recordObserve("eff-allowed-1", {
      receiptId: "rcpt-2",
      receiptSeq: 2,
      refusedBeforeExecution: true,
    });
    expect(host.reconcileEffect("eff-allowed-1")).toBe("unknown");
  });

  test("3. multi-step turn keeps system prompt byte-stable across steps within one runTurn", async () => {
    const ws = mkdtempSync(path.join(tmpdir(), "hz-w7-cache-"));
    const systems: string[] = [];
    let callNum = 0;
    const fake = {
      name: "fake",
      async *stream(req: ProviderRequest) {
        callNum += 1;
        systems.push(req.system);
        if (callNum === 1) {
          yield {
            type: "tool_call" as const,
            call: { id: "c1", name: "glob", arguments: JSON.stringify({ pattern: "*" }) },
          };
          yield { type: "done" as const, stopReason: "tool_use" as const };
        } else {
          yield { type: "text" as const, text: "done" };
          yield { type: "done" as const, stopReason: "end" as const };
        }
      },
    };
    const kernel = new KernelClient({ workspace: ws, stateDir: path.join(ws, ".hzcode", "kernel") });
    const store = new SessionStore(ws);
    const sessionId = store.createSession("cache-stability").id;
    const slot: { current?: EnvironmentInfo; turns?: number } = {};
    const deps: LoopDeps = {
      workspace: ws,
      sessionId,
      model: "fake-1",
      provider: fake,
      kernel,
      store,
      signal: new AbortController().signal,
      callbacks: { onEvent: () => undefined },
      sessionLeases: [],
      maxProviderCalls: 10,
      promptEnvironmentSlot: slot,
    };
    try {
      await runTurn(deps, "inspect files");
      expect(systems.length).toBe(2);
      // Both steps within the same turn must keep the identical system prompt prefix!
      expect(systems[1]).toBe(systems[0]);
      // And slot.turns only incremented once for the turn (not twice for 2 steps).
      expect(slot.turns).toBe(1);
    } finally {
      await kernel.close();
      store.close();
      rmSync(ws, { recursive: true, force: true });
    }
  }, 60_000);

  test("4. HTTP 429 without Retry-After uses widened default backoff when baseDelayMs is omitted", async () => {
    const delays: number[] = [];
    let calls = 0;
    const res = await fetchWithRetry(
      "https://example.test/v1/chat",
      { method: "POST" },
      {
        attempts: 2,
        onRetry: (info) => delays.push(info.delayMs),
        fetch: async () => {
          calls += 1;
          if (calls === 1) return new Response("rate limited", { status: 429 });
          return new Response("ok", { status: 200 });
        },
      },
    );
    expect(res.status).toBe(200);
    expect(delays.length).toBe(1);
    // Widened 429 floor: jitter over [2000ms, 4000ms]
    expect(delays[0]!).toBeGreaterThanOrEqual(2000);
    expect(delays[0]!).toBeLessThanOrEqual(4000);
  }, 15_000);
});
