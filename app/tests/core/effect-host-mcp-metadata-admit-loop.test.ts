/**
 * Ruling 985 — EffectHost-on + EXTENDED metadata-admits mcp.invoke on the
 * refuse path; ambient Bun MCP stay suppressed (**977**); live execute OPEN.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { Provider, ProviderEvent } from "../../src/contracts";
import { EFFECT_HOST_KERNEL_MCP_METADATA_ADMITTED_LIVE_EXECUTE_OPEN_NOTICE } from "../../src/core/effect-host-mcp-invoke";
import { KernelClient } from "../../src/core/kernel";
import { runTurn, type LoopDeps } from "../../src/core/loop";
import { SessionStore } from "../../src/core/session";
import { workspaceStateDir } from "../../src/core/paths";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv } from "./helpers";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("mcp metadata-admit on refuse under EXTENDED (ruling 985)", () => {
  test.skipIf(!hasRustKernel)(
    "EXTENDED=1 + EffectHost default metadata-admits refused mcp tool",
    async () => {
      const snap = snapshotEnv();
      const workspace = mkdtempSync(path.join(tmpdir(), "hz-mcp-meta-loop-"));
      dirs.push(workspace);

      setEnv({
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "1",
        HZ_KERNEL_BIN: rustKernelPath,
      });

      writeFileSync(path.join(workspace, "a.txt"), "hello\n");

      let phase = 0;
      const provider: Provider = {
        name: "scripted",
        async *stream(): AsyncGenerator<ProviderEvent> {
          phase += 1;
          if (phase === 1) {
            yield {
              type: "tool_call",
              id: "call_mcp",
              name: "mcp__echo__ping",
              arguments: JSON.stringify({ n: 1 }),
            } satisfies ProviderEvent;
            yield { type: "done", stopReason: "tool_use" } satisfies ProviderEvent;
            return;
          }
          yield { type: "done", stopReason: "end" } satisfies ProviderEvent;
        },
      };

      const stateDir = path.join(workspaceStateDir(workspace), "kernel");
      mkdirSync(stateDir, { recursive: true });
      const kernel = new KernelClient({
        workspace,
        stateDir,
        pinEnv: { HZ_KERNEL_BIN: rustKernelPath },
      });
      const store = new SessionStore(workspace);
      const sessionId = store.createSession("mcp-meta").id;
      const deps: LoopDeps = {
        workspace,
        sessionId,
        model: "scripted-1",
        provider,
        kernel,
        store,
        signal: new AbortController().signal,
        callbacks: {},
        sessionLeases: [],
        approve: async () => true,
      };

      try {
        expect(await kernel.start()).toBe("trusted");
        await runTurn(deps);
      } finally {
        await kernel.close().catch(() => undefined);
        restoreEnv(snap);
      }

      const toolMsgs = store
        .history(sessionId)
        .filter((m) => m.role === "tool")
        .map((m) => String(m.content ?? ""));
      store.close();
      const joined = toolMsgs.join("\n");
      expect(joined).toContain(EFFECT_HOST_KERNEL_MCP_METADATA_ADMITTED_LIVE_EXECUTE_OPEN_NOTICE);
      expect(joined.toLowerCase()).toContain("refused");
      expect(joined.toLowerCase()).not.toContain("unknown tool");
    },
    120_000,
  );
});
