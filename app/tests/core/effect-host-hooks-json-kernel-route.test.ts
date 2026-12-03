/**
 * Ruling 984 — EffectHost-on + EXTENDED=1 runs hooks.json via kernel hook.exec
 * (stdin JSON-line). Ambient Bun hook spawns stay suppressed (**976**).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { Provider, ProviderEvent } from "../../src/contracts";
import { EFFECT_HOST_KERNEL_EXTENDED_HOOKS_ROUTED_NOTICE } from "../../src/core/effect-host-posture";
import { KernelClient } from "../../src/core/kernel";
import { loadHooks } from "../../src/core/hooks";
import { runTurn, type LoopDeps } from "../../src/core/loop";
import { SessionStore } from "../../src/core/session";
import { workspaceStateDir } from "../../src/core/paths";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv } from "./helpers";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("hooks.json kernel route under EXTENDED (ruling 984)", () => {
  test.skipIf(!hasRustKernel)(
    "EXTENDED=1 + EffectHost default runs preTool via kernel hook.exec",
    async () => {
      const snap = snapshotEnv();
      const home = mkdtempSync(path.join(tmpdir(), "hz-hook-home-"));
      const workspace = mkdtempSync(path.join(tmpdir(), "hz-hook-ws-"));
      dirs.push(home, workspace);

      setEnv({
        HOME: home,
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "1",
        HZ_KERNEL_BIN: rustKernelPath,
      });

      const marker = path.join(workspace, "hook-ran.txt");
      const hooksDir = path.join(workspace, ".hzcode");
      mkdirSync(hooksDir, { recursive: true });
      const hookScript = path.join(hooksDir, "pre-read.sh");
      writeFileSync(
        hookScript,
        `#!/bin/sh\necho ran > "${marker}"\necho '{"decision":"allow"}'\n`,
        { mode: 0o755 },
      );
      chmodSync(hookScript, 0o755);
      writeFileSync(
        path.join(hooksDir, "hooks.json"),
        JSON.stringify({
          hooks: {
            preTool: [{ command: hookScript, args: [], match: { tool: "read" } }],
          },
        }),
      );
      writeFileSync(path.join(workspace, "a.txt"), "hello\n");

      let phase = 0;
      const provider: Provider = {
        name: "scripted",
        async *stream(): AsyncGenerator<ProviderEvent> {
          phase += 1;
          if (phase === 1) {
            yield {
              type: "tool_call",
              id: "call_read",
              name: "read",
              arguments: JSON.stringify({ path: "a.txt" }),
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
      const notices: string[] = [];
      const deps: LoopDeps = {
        workspace,
        sessionId: store.createSession("hooks-ext").id,
        model: "scripted-1",
        provider,
        kernel,
        store,
        signal: new AbortController().signal,
        callbacks: {
          onEvent: (ev) => {
            if (ev.type === "notice" && typeof (ev as { message?: string }).message === "string") {
              notices.push((ev as { message: string }).message);
            }
          },
        },
        sessionLeases: [],
        approve: async () => true,
        hooks: loadHooks(workspace, { home, trustWorkspaceHooks: true }),
        trustedWorkspaceHooks: [path.resolve(workspace)],
      };

      try {
        expect(await kernel.start()).toBe("trusted");
        await runTurn(deps);
      } finally {
        await kernel.close().catch(() => undefined);
        store.close();
        restoreEnv(snap);
      }

      expect(notices.some((n) => n.includes(EFFECT_HOST_KERNEL_EXTENDED_HOOKS_ROUTED_NOTICE))).toBe(true);
      expect(existsSync(marker)).toBe(true);
      expect(readFileSync(marker, "utf8")).toContain("ran");
    },
    120_000,
  );
});
