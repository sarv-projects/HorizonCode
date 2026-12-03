/**
 * Ruling 987 — EffectHost-on + EXTENDED live-executes mcp.invoke when config
 * names a stdio command; ambient Bun MCP stay suppressed (**977**).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { Provider, ProviderEvent } from "../../src/contracts";
import { EFFECT_HOST_KERNEL_MCP_STDIO_EXECUTED_NOTICE } from "../../src/core/effect-host-mcp-invoke";
import { KernelClient } from "../../src/core/kernel";
import { runTurn, type LoopDeps } from "../../src/core/loop";
import { SessionStore } from "../../src/core/session";
import { workspaceStateDir } from "../../src/core/paths";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv } from "./helpers";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const echoFixture = path.resolve(import.meta.dir, "../fixtures/mcp-echo-server.ts");

describe("mcp stdio execute on refuse under EXTENDED (ruling 987)", () => {
  test.skipIf(!hasRustKernel)(
    "EXTENDED=1 + config command stdio-executes refused mcp tool",
    async () => {
      const snap = snapshotEnv();
      const workspace = mkdtempSync(path.join(tmpdir(), "hz-mcp-stdio-loop-"));
      const home = mkdtempSync(path.join(tmpdir(), "hz-mcp-stdio-home-"));
      dirs.push(workspace, home);

      const configDir = path.join(home, ".config", "horizon");
      mkdirSync(configDir, { recursive: true });
      writeFileSync(
        path.join(configDir, "config.json"),
        JSON.stringify({
          mcp: {
            servers: [
              {
                id: "echo",
                command: process.execPath,
                args: [echoFixture],
              },
            ],
          },
        }),
      );

      setEnv({
        HOME: home,
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "1",
        HZ_KERNEL_BIN: rustKernelPath,
      });

      let phase = 0;
      const provider: Provider = {
        name: "scripted",
        async *stream(): AsyncGenerator<ProviderEvent> {
          phase += 1;
          if (phase === 1) {
            yield {
              type: "tool_call",
              id: "call_mcp",
              name: "mcp__echo__echo",
              arguments: JSON.stringify({ text: "loop-live-ok" }),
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
      const sessionId = store.createSession("mcp-stdio").id;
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
      expect(joined).toContain(EFFECT_HOST_KERNEL_MCP_STDIO_EXECUTED_NOTICE);
      expect(joined).toContain("stdio-executed");
      expect(joined).toContain("loop-live-ok");
      expect(joined.toLowerCase()).not.toContain("refused");
    },
    120_000,
  );
});
