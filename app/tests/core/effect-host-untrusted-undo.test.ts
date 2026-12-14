import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { Provider } from "../../src/contracts";
import { sha256Hex } from "../../src/core/canon";
import { KernelClient } from "../../src/core/kernel";
import { runTurn, type LoopDeps } from "../../src/core/loop";
import { wrapXmlToolProvider } from "../../src/core/providers/toolconv/wrap-xml";
import { SessionStore } from "../../src/core/session";
import { recordChangeGuarded } from "../../src/tools/change-journal";
import { restoreEnv, setEnv, snapshotEnv } from "./helpers";

const workspaces: string[] = [];
afterEach(() => {
  for (const workspace of workspaces.splice(0)) rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function toolProvider(name: string, args: Record<string, unknown>): Provider {
  const inner: Provider = {
    name: "scripted",
    async *stream() {
      const call = "<forge_tool_call><tool_name>" + name + "</tool_name><arguments>" + JSON.stringify(args) + "</arguments></forge_tool_call>";
      yield { type: "text", text: call };
      yield { type: "done", stopReason: "end" };
    },
  };
  return wrapXmlToolProvider(inner);
}

function sequenceProvider(...providers: Provider[]): Provider {
  let index = 0;
  return {
    name: "scripted",
    async *stream(req) {
      const provider = providers[Math.min(index++, providers.length - 1)]!;
      for await (const event of provider.stream(req)) yield event;
    },
  };
}

test("EffectHost refuses undo when the Rust kernel is not trusted", async () => {
  const env = snapshotEnv();
  try {
    for (const mode of ["default", "1"] as const) {
      setEnv({ HZ_EFFECT_HOST_KERNEL: mode, HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK: undefined });
      const workspace = mkdtempSync(path.join(tmpdir(), "hz-untrusted-undo-"));
      workspaces.push(workspace);
      const target = path.join(workspace, "note.txt");
      const after = "new\n";
      writeFileSync(target, after, "utf8");
      const store = new SessionStore(workspace);
      const sessionId = store.createSession("untrusted-undo").id;
      // Seed the journal with EffectHost off (ambient append refused
      // under EffectHost-on, ruling 1193; same pattern as ruling 1346).
      setEnv({ HZ_EFFECT_HOST_KERNEL: "off" });
      await recordChangeGuarded(sessionId, {
        at: Date.now(),
        path: target,
        workspace,
        rel: "note.txt",
        before: "old\n",
        afterSha256: sha256Hex(after),
        tool: "write",
      });
      setEnv({ HZ_EFFECT_HOST_KERNEL: mode });
      const kernel = new KernelClient({
        workspace,
        stateDir: path.join(workspace, ".hzcode", "kernel"),
        pinEnv: { HZ_KERNEL_BIN: path.join(workspace, "missing-kernel"), HZ_KERNEL_PIN: "require" },
      });
      const deps: LoopDeps = {
        workspace,
        sessionId,
        model: "scripted-1",
        provider: sequenceProvider(
          toolProvider("undo", {}),
          { name: "scripted", async *stream() { yield { type: "text", text: "done" }; yield { type: "done", stopReason: "end" }; } },
        ),
        kernel,
        store,
        signal: new AbortController().signal,
        callbacks: { onEvent: () => {} },
        sessionLeases: [],
        approve: async () => true,
      };
      try {
        await runTurn(deps, "do not restore through the local kernel");
        expect(readFileSync(target, "utf8")).toBe(after);
      } finally {
        await kernel.close();
        store.close();
      }
    }
  } finally {
    restoreEnv(env);
  }
}, { timeout: 30_000 });
