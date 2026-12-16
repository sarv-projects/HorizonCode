/**
 * Wave 5 runtime wiring tests (ruling 1402):
 *  - `AgentLoopMonitor` wired into `runTurn` (emits `[loop-monitor]` notice with
 *    step/tool/TTFT/decode telemetry before `turn.done`).
 *  - `repairToolInput` + `prependToolRepairNote` wired into `runToolCall`
 *    (aliases `read_file` -> `read`, coerces schema types before guard/receipt,
 *    and prepends `<tool-repair>` note to the tool transcript row).
 *  - `eraseTypeScriptForCodemode` + `CODEMODE_REPL_EMPTY_NOTICE` wired into
 *    `app/src/tools/codemode.ts`.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { Provider, ProviderEvent, RuntimeEvent } from "../../src/contracts";
import { KernelClient } from "../../src/core/kernel";
import { runTurn, type LoopDeps } from "../../src/core/loop";
import { workspaceStateDir } from "../../src/core/paths";
import { SessionStore } from "../../src/core/session";
import { CODEMODE_REPL_EMPTY_NOTICE, eraseTypeScriptForCodemode } from "../../src/tools/codemode-stubs";

let workspace: string;

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), "hz-wave5-"));
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

function scriptedProvider(turns: ProviderEvent[][]): Provider {
  let i = 0;
  return {
    name: "scripted",
    async *stream() {
      const events = turns[Math.min(i, turns.length - 1)] ?? [];
      i += 1;
      for (const e of events) yield e;
    },
  };
}

describe("Wave 5 runtime wiring (ruling 1402)", () => {
  test("runTurn wires repairToolInput alias/coercion + prependToolRepairNote + AgentLoopMonitor notice", async () => {
    const samplePath = path.join(workspace, "hello.txt");
    writeFileSync(samplePath, "line-1\nline-2\nline-3\n", "utf8");

    const events: RuntimeEvent[] = [];
    const kernel = new KernelClient({
      workspace,
      stateDir: path.join(workspaceStateDir(workspace), "kernel"),
    });
    const store = new SessionStore(workspace);
    const sessionId = store.createSession("wave5").id;

    const provider = scriptedProvider([
      [
        {
          type: "tool_call",
          id: "c_alias_1",
          name: "read_file",
          arguments: JSON.stringify({ path: "hello.txt", offset: "1", limit: "2", extraNull: null }),
        },
        { type: "done", stopReason: "tool_use", usage: { inputTokens: 100, outputTokens: 25 } },
      ],
      [
        { type: "text", text: "Read complete." },
        { type: "done", stopReason: "end", usage: { inputTokens: 140, outputTokens: 12 } },
      ],
    ]);

    const deps: LoopDeps = {
      workspace,
      sessionId,
      model: "scripted-wave5",
      provider,
      kernel,
      store,
      signal: new AbortController().signal,
      callbacks: { onEvent: (ev) => events.push(ev) },
      sessionLeases: [],
      approve: async () => true,
    };

    try {
      const res = await runTurn(deps, "Read hello.txt");
      expect(res.text).toContain("Read complete.");

      // Verify cross-harness alias `read_file` -> `read` executed and emitted canonical tool.card
      const runningCard = events.find(
        (e) => e.type === "tool.card" && e.callId === "c_alias_1" && e.status === "running",
      );
      expect(runningCard).toBeDefined();
      if (runningCard && runningCard.type === "tool.card") {
        expect(runningCard.name).toBe("read");
        expect(runningCard.args.offset).toBe(1);
        expect(runningCard.args.limit).toBe(2);
      }

      // Verify `<tool-repair>` note was prepended into the stored tool transcript message
      const history = store.history(sessionId);
      const toolMsg = history.find((m) => m.role === "tool" && m.toolCallId === "c_alias_1");
      expect(toolMsg).toBeDefined();
      expect(typeof toolMsg?.content === "string" ? toolMsg.content : "").toContain("<tool-repair>");
      expect(typeof toolMsg?.content === "string" ? toolMsg.content : "").toContain('ran as "read"');
      expect(typeof toolMsg?.content === "string" ? toolMsg.content : "").toContain("line-1");

      // Verify `[loop-monitor]` telemetry notice emitted before `turn.done`
      const monitorIdx = events.findIndex(
        (e) => e.type === "notice" && e.message.startsWith("[loop-monitor] "),
      );
      const doneIdx = events.findIndex((e) => e.type === "turn.done");
      expect(monitorIdx).toBeGreaterThan(-1);
      expect(doneIdx).toBeGreaterThan(monitorIdx);
      const monitorEvent = events[monitorIdx];
      if (monitorEvent && monitorEvent.type === "notice") {
        expect(monitorEvent.message).toContain("turns=1");
        expect(monitorEvent.message).toContain("steps=2");
        expect(monitorEvent.message).toContain("tools=1(err=0)");
      }
    } finally {
      await kernel.close();
      store.close();
    }
  });

  test("codemode.ts wires eraseTypeScriptForCodemode and CODEMODE_REPL_EMPTY_NOTICE", () => {
    const src = readFileSync(path.resolve(import.meta.dir, "../../src/tools/codemode.ts"), "utf8");
    expect(src).toContain("eraseTypeScriptForCodemode");
    expect(src).toContain("CODEMODE_REPL_EMPTY_NOTICE");
    const erased = eraseTypeScriptForCodemode("const total: number = (1 as number) + 2;\nreturn total;");
    expect(erased).not.toContain(": number");
    expect(erased).not.toContain("as number");
    expect(CODEMODE_REPL_EMPTY_NOTICE).toContain("console.log");
  });
});
