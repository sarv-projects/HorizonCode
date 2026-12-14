/**
 * transcript-kernel-route.test.ts — kernel-routed markdown transcript
 * sync under EffectHost-on (ruling 1362; closes the 1188 OPEN).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { ChatMsg } from "../../src/contracts";
import { KernelClient } from "../../src/core/kernel";
import {
  clearMarkdownTranscriptCursors,
  markdownTranscriptPath,
  syncMarkdownTranscriptGuarded,
} from "../../src/core/markdown-transcript";
import { workspaceStateDir } from "../../src/core/paths";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeTranscript = hasRustKernel ? describe : describe.skip;

const HISTORY: ChatMsg[] = [
  { role: "user", content: "hello kr" },
  { role: "assistant", content: "hi there" },
];

describeTranscript("markdown transcript kernel route (ruling 1362)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    clearMarkdownTranscriptCursors();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-tkr-"));
    setEnv({
      HZ_KERNEL_BIN: rustKernelPath,
      HZ_EFFECT_HOST_KERNEL: "require",
      HZ_SUPERVISOR_LEASE: "0",
    });
  });

  afterEach(async () => {
    await kernel?.close().catch(() => undefined);
    kernel = undefined;
    restoreEnv(envSnap);
    clearMarkdownTranscriptCursors();
    try {
      rmSync(workspace, { recursive: true, force: true });
    } catch {
      /* Windows handles still open; OS reclaims */
    }
  });

  function startKernel(stateDir?: string): Promise<string> {
    kernel = new KernelClient({
      workspace,
      stateDir: stateDir ?? path.join(workspaceStateDir(workspace), "kernel"),
    });
    return kernel.start();
  }

  test("guarded sync lands header+history via kernel under EffectHost-on", async () => {
    expect(await startKernel()).toBe("trusted");
    const result = await syncMarkdownTranscriptGuarded(kernel!, {
      workspace,
      sessionId: "s-tkr",
      history: HISTORY,
      meta: { title: "T" },
    });
    expect(result.error).toBeUndefined();
    expect(result.written).toBe(true);
    expect(result.created).toBe(true);
    const file = markdownTranscriptPath(workspace, "s-tkr");
    expect(existsSync(file)).toBe(true);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("hello kr");
    expect(text).toContain("hi there");
    // Second sync appends only the unseen tail.
    const again = await syncMarkdownTranscriptGuarded(kernel!, {
      workspace,
      sessionId: "s-tkr",
      history: [...HISTORY, { role: "user", content: "third" }],
    });
    expect(again.appended).toBe(1);
    expect(readFileSync(file, "utf8")).toContain("third");
  }, 60_000);

  test("guarded sync refuses on fs.write deny policy (no file)", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    const result = await syncMarkdownTranscriptGuarded(kernel!, {
      workspace,
      sessionId: "s-tkr-deny",
      history: HISTORY,
    });
    expect(result.written).toBe(false);
    expect(result.error).toBeDefined();
    expect(existsSync(markdownTranscriptPath(workspace, "s-tkr-deny"))).toBe(false);
  }, 60_000);
});
