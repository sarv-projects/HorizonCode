/**
 * transcript-append-kernel-route.test.ts — kernel-routed per-event
 * transcript append under EffectHost-on (ruling 1388; closes the 1362
 * streaming-append residual / 1188 append OPEN).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import {
  appendMarkdownTranscriptEvent,
  appendMarkdownTranscriptEventGuarded,
  appendMarkdownTranscriptEventRouted,
  clearMarkdownTranscriptCursors,
  clearTranscriptRouteForTests,
  flushTranscriptWrites,
  markdownTranscriptPath,
  setTranscriptRoute,
  syncMarkdownTranscriptGuarded,
} from "../../src/core/markdown-transcript";
import type { ChatMsg } from "../../src/contracts";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeAppend = hasRustKernel ? describe : describe.skip;

const USER: ChatMsg = { role: "user", content: "hello route" };
const ASSISTANT: ChatMsg = { role: "assistant", content: "hi there" };

describeAppend("transcript append kernel route (ruling 1388)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-txapp-kr-"));
    clearMarkdownTranscriptCursors();
    setEnv({
      HZ_KERNEL_BIN: rustKernelPath,
      HZ_EFFECT_HOST_KERNEL: "require",
      HZ_SUPERVISOR_LEASE: "0",
    });
  });

  afterEach(async () => {
    clearTranscriptRouteForTests();
    await flushTranscriptWrites().catch(() => undefined);
    clearMarkdownTranscriptCursors();
    await kernel?.close().catch(() => undefined);
    kernel = undefined;
    restoreEnv(envSnap);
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

  test("guarded append creates then appends; sync mirror sees cursor (no dup)", async () => {
    expect(await startKernel()).toBe("trusted");
    const opts = { workspace, sessionId: "s-tx-kr" };
    const first = await appendMarkdownTranscriptEventGuarded(kernel!, { ...opts, message: USER });
    expect(first.written).toBe(true);
    expect(first.created).toBe(true);
    const second = await appendMarkdownTranscriptEventGuarded(kernel!, { ...opts, message: ASSISTANT });
    expect(second.appended).toBe(1);
    expect(second.created).toBe(false);
    const text = readFileSync(first.path, "utf8");
    expect(text).toContain("hello route");
    expect(text).toContain("hi there");
    const synced = await syncMarkdownTranscriptGuarded(kernel!, { ...opts, history: [USER, ASSISTANT] });
    expect(synced.appended).toBe(0);
    // Unrouted sync append still skips under EffectHost-on (1188 contract).
    clearMarkdownTranscriptCursors();
    const skipped = appendMarkdownTranscriptEvent({ ...opts, message: USER });
    expect(skipped.written).toBe(false);
  }, 60_000);

  test("registered routed append lands via chain + flush", async () => {
    expect(await startKernel()).toBe("trusted");
    setTranscriptRoute(kernel!, workspace);
    const pending = appendMarkdownTranscriptEventRouted({ workspace, sessionId: "s-tx-route", message: USER });
    expect(pending).toBeDefined();
    await flushTranscriptWrites();
    const result = await pending!;
    expect(result.written).toBe(true);
    expect(readFileSync(markdownTranscriptPath(workspace, "s-tx-route"), "utf8")).toContain("hello route");
  }, 60_000);

  test("unrouted routed-helper returns undefined", async () => {
    expect(appendMarkdownTranscriptEventRouted({ workspace, sessionId: "s-tx-none", message: USER })).toBeUndefined();
  }, 60_000);

  test("fs.write deny policy: guarded append reports error, no file", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    expect(await startKernel(stateDir)).toBe("trusted");
    const result = await appendMarkdownTranscriptEventGuarded(kernel!, { workspace, sessionId: "s-tx-deny", message: USER });
    expect(result.written).toBe(false);
    expect(result.error).toBeDefined();
    expect(existsSync(markdownTranscriptPath(workspace, "s-tx-deny"))).toBe(false);
  }, 60_000);
});
