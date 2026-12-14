/**
 * Ruling 1116/1118 — EXTENDED shell_session.start|write|close OwnerLog
 * (piped + script PTY when available).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import {
  tryKernelShellSessionCloseRoute,
  tryKernelShellSessionResizeRoute,
  tryKernelShellSessionStartRoute,
  tryKernelShellSessionWriteRoute,
} from "../../src/core/effect-kernel-mutation-route";
import {
  interactiveExecTool,
  kernelShellSessionPtyInfo,
  registerKernelShellSession,
  resetSessionsForTest,
  updateKernelShellSessionWinsize,
} from "../../src/tools/interactive-exec";
import type { ToolContext } from "../../src/contracts";
import { hasRustKernel, restoreEnv, setEnv, snapshotEnv } from "./helpers";

const debugKernelPath = path.resolve(import.meta.dir, "../../../kernel/target/debug/hz-kernel" + (process.platform === "win32" ? ".exe" : ""));
const hasDebugKernel = existsSync(debugKernelPath);
const daemonBinName = process.platform === "win32" ? "hz-pty-daemon.exe" : "hz-pty-daemon";
const debugDaemonPath = path.resolve(import.meta.dir, `../../../kernel/target/debug/${daemonBinName}`);
const hasDebugDaemon = existsSync(debugDaemonPath);
const dirs: string[] = [];

afterEach(() => {
  resetSessionsForTest();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("shell_session OwnerLog route (ruling 1116/1118/1119)", () => {
  test.skipIf(!hasDebugKernel && !hasRustKernel)(
    "EXTENDED shell_session start/write/close via kernel (piped)",
    async () => {
      const snap = snapshotEnv();
      const workspace = mkdtempSync(path.join(tmpdir(), "hz-shell-session-route-"));
      dirs.push(workspace);
      const bin = hasDebugKernel ? debugKernelPath : undefined;
      setEnv({
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "1",
        HZ_NO_PTY: "1",
        ...(bin ? { HZ_KERNEL_BIN: bin, HZ_KERNEL_PIN: "off" } : {}),
      });
      const kernel = new KernelClient({
        workspace,
        stateDir: path.join(workspace, ".hzcode", "kernel"),
        ...(bin ? { pinEnv: { HZ_KERNEL_BIN: bin, HZ_KERNEL_PIN: "off" } } : {}),
      });
      try {
        expect(await kernel.start()).toBe("trusted");
        const started = await tryKernelShellSessionStartRoute(
          kernel,
          workspace,
          `eff-ss-${Date.now().toString(36)}`,
          { command: "cat" },
          { sessionId: "s-ss", admittedByLoop: true },
        );
        expect(started).toBeDefined();
        expect(started!.result.ok).toBe(true);
        expect(started!.pid).toBeGreaterThan(0);
        expect(started!.sessionId.length).toBeGreaterThan(0);
        expect(started!.pty).toBe(false);
        expect(existsSync(started!.logPath)).toBe(true);

        const wrote = await tryKernelShellSessionWriteRoute(
          kernel,
          workspace,
          `eff-ss-write-${Date.now().toString(36)}`,
          { sessionId: started!.sessionId, input: "hello-ss-route\n" },
          { sessionId: "s-ss", admittedByLoop: true },
        );
        expect(wrote).toBeDefined();
        expect(wrote!.result.ok).toBe(true);
        expect(wrote!.result.output).toContain("hello-ss-route");

        // Ruling 1145: tool-path mode:write routes kernel sessions (not loop-only).
        registerKernelShellSession({
          id: started!.sessionId,
          pid: started!.pid,
          command: started!.command,
          ownerSessionId: "s-ss",
          workspace,
          logPath: started!.logPath,
          kernel,
          pty: started!.pty,
          ptyBackend: started!.ptyBackend,
          cols: started!.cols,
          rows: started!.rows,
          winsizeApplied: started!.winsizeApplied,
          sigwinchSent: started!.sigwinchSent,
        });
        const ctx = {
          sessionId: "s-ss",
          workspace,
          cwd: workspace,
          kernel,
          signal: new AbortController().signal,
          guard: async () => ({ decision: "allow" as const }),
          approve: async () => true,
        } as unknown as ToolContext;
        const toolWrote = await interactiveExecTool.execute(
          { mode: "write", sessionId: started!.sessionId, input: "hello-ss-tool\n" },
          ctx,
        );
        expect(toolWrote.ok).toBe(true);
        expect(toolWrote.output).toContain("hello-ss-tool");

        const closed = await tryKernelShellSessionCloseRoute(
          kernel,
          workspace,
          `eff-ss-close-${Date.now().toString(36)}`,
          started!.sessionId,
          { sessionId: "s-ss", admittedByLoop: true },
        );
        expect(closed).toBeDefined();
        expect(closed!.result.ok).toBe(true);

        // Ruling 1146: tool-path mode:start routes via kernel OwnerLog + registry.
        const toolStarted = await interactiveExecTool.execute(
          { mode: "start", command: "cat" },
          ctx,
        );
        expect(toolStarted.ok).toBe(true);
        expect(toolStarted.output).toMatch(/Session:\s+\S+/);
        const toolSessionMatch = /Session:\s+(\S+)/.exec(toolStarted.output);
        expect(toolSessionMatch).not.toBeNull();
        const toolSessionId = toolSessionMatch![1]!;
        expect(kernelShellSessionPtyInfo(toolSessionId)).toBeDefined();
        const toolClosed = await interactiveExecTool.execute(
          { mode: "close", sessionId: toolSessionId },
          ctx,
        );
        expect(toolClosed.ok).toBe(true);

        // Ruling 1149: EffectHost-on + EXTENDED + KernelClient refuses ambient Bun start.
        const refusingKernel = {
          mode: "trusted",
          makeLease: async () => ({ leaseId: "lease-refuse", expiry: Date.now() + 60_000 }),
          executeEffect: async () => {
            throw new Error("forced kernel shell_session.start miss");
          },
          sandboxReport: async () => ({ dimensions: {}, applied: false }),
        };
        const refuseCtx = {
          ...ctx,
          kernel: refusingKernel,
        } as unknown as ToolContext;
        const refused = await interactiveExecTool.execute({ mode: "start", command: "cat" }, refuseCtx);
        expect(refused.ok).toBe(false);
        expect(refused.error ?? refused.output ?? "").toMatch(/no ambient Bun fallback|refused|forced kernel/i);

        // Ruling 1155: EffectHost-on without KernelClient refuses ambient Bun start.
        const noKernelCtx = {
          sessionId: "s-ss",
          workspace,
          cwd: workspace,
          signal: new AbortController().signal,
          guard: async () => ({ decision: "allow" as const }),
          approve: async () => true,
        } as unknown as ToolContext;
        const noKernel = await interactiveExecTool.execute({ mode: "start", command: "cat" }, noKernelCtx);
        expect(noKernel.ok).toBe(false);
        expect(noKernel.error ?? noKernel.output ?? "").toMatch(/KernelClient|no ambient Bun fallback/i);

        // Ruling 1155: EffectHost-on without EXTENDED refuses ambient Bun start.
        const prevExt = process.env.HZ_EFFECT_HOST_KERNEL_EXTENDED;
        process.env.HZ_EFFECT_HOST_KERNEL_EXTENDED = "0";
        try {
          const noExt = await interactiveExecTool.execute({ mode: "start", command: "cat" }, ctx);
          expect(noExt.ok).toBe(false);
          expect(noExt.error ?? noExt.output ?? "").toMatch(/EXTENDED|no ambient Bun fallback/i);
        } finally {
          if (prevExt === undefined) delete process.env.HZ_EFFECT_HOST_KERNEL_EXTENDED;
          else process.env.HZ_EFFECT_HOST_KERNEL_EXTENDED = prevExt;
        }
      } finally {
        await kernel.close();
        restoreEnv(snap);
      }
    },
  );

  // Ruling 1319: daemon-backed sessions stamp ptyDaemon through route + registry.
  test.skipIf(process.platform === "win32" || !hasDebugKernel || !hasDebugDaemon)(
    "HZ_PTY_DAEMON=1 stamps ptyDaemon on start outcome and registry",
    async () => {
      const snap = snapshotEnv();
      const workspace = mkdtempSync(path.join(tmpdir(), "hz-shell-session-daemon-"));
      dirs.push(workspace);
      setEnv({
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "1",
        HZ_PTY_DAEMON: "1",
        HZ_PTY_DAEMON_BIN: debugDaemonPath,
        HZ_KERNEL_BIN: debugKernelPath,
        HZ_KERNEL_PIN: "off",
      });
      const kernel = new KernelClient({
        workspace,
        stateDir: path.join(workspace, ".hzcode", "kernel"),
        pinEnv: { HZ_KERNEL_BIN: debugKernelPath, HZ_KERNEL_PIN: "off" },
      });
      try {
        expect(await kernel.start()).toBe("trusted");
        const started = await tryKernelShellSessionStartRoute(
          kernel,
          workspace,
          `eff-ss-daemon-${Date.now().toString(36)}`,
          { command: "cat" },
          { sessionId: "s-ss", admittedByLoop: true },
        );
        expect(started).toBeDefined();
        expect(started!.result.ok).toBe(true);
        expect(started!.ptyDaemon).toBe(true);
        registerKernelShellSession({
          id: started!.sessionId,
          pid: started!.pid,
          command: started!.command,
          ownerSessionId: "s-ss",
          workspace,
          logPath: started!.logPath,
          kernel,
          pty: started!.pty,
          ptyBackend: started!.ptyBackend,
          cols: started!.cols,
          rows: started!.rows,
          winsizeApplied: started!.winsizeApplied,
          sigwinchSent: started!.sigwinchSent,
          ptyDaemon: started!.ptyDaemon,
        });
        expect(kernelShellSessionPtyInfo(started!.sessionId)?.ptyDaemon).toBe(true);
        const closed = await tryKernelShellSessionCloseRoute(
          kernel,
          workspace,
          `eff-ss-daemon-close-${Date.now().toString(36)}`,
          started!.sessionId,
          { sessionId: "s-ss", admittedByLoop: true },
        );
        expect(closed?.result.ok).toBe(true);
      } finally {
        await kernel.close();
        restoreEnv(snap);
      }
    },
  );

  test.skipIf(!hasDebugKernel && !hasRustKernel)(
    "EXTENDED shell_session start prefers native posix_openpt PTY",
    async () => {
      const snap = snapshotEnv();
      const workspace = mkdtempSync(path.join(tmpdir(), "hz-shell-session-pty-"));
      dirs.push(workspace);
      const bin = hasDebugKernel ? debugKernelPath : undefined;
      setEnv({
        HZ_EFFECT_HOST_KERNEL: "default",
        HZ_EFFECT_HOST_KERNEL_EXTENDED: "1",
        HZ_NO_PTY: undefined,
        HZ_PTY_BACKEND: undefined,
        ...(bin ? { HZ_KERNEL_BIN: bin, HZ_KERNEL_PIN: "off" } : {}),
      });
      delete process.env.HZ_NO_PTY;
      delete process.env.HZ_PTY_BACKEND;
      const kernel = new KernelClient({
        workspace,
        stateDir: path.join(workspace, ".hzcode", "kernel"),
        ...(bin ? { pinEnv: { HZ_KERNEL_BIN: bin, HZ_KERNEL_PIN: "off" } } : {}),
      });
      try {
        expect(await kernel.start()).toBe("trusted");
        const started = await tryKernelShellSessionStartRoute(
          kernel,
          workspace,
          `eff-ss-pty-${Date.now().toString(36)}`,
          { command: "cat", cols: 120, rows: 36 },
          { sessionId: "s-ss-pty", admittedByLoop: true },
        );
        expect(started).toBeDefined();
        expect(started!.result.ok).toBe(true);
        expect(started!.cols).toBe(120);
        expect(started!.rows).toBe(36);
        if (!started!.pty) {
          // neither native nor script available — piped fallback still OK
          return;
        }
        expect(["posix_openpt", "script"]).toContain(started!.ptyBackend);
        if (started!.ptyBackend === "posix_openpt") {
          expect(started!.winsizeApplied).toBe(true);
          // Ruling 1138: Bun surfaces start-time SIGWINCH after TIOCSWINSZ.
          expect(started!.sigwinchSent).toBe(true);
          expect(started!.result.output).toContain("SIGWINCH");
          // Ruling 1142: registry retains PTY/SIGWINCH stamps after start.
          registerKernelShellSession({
            id: started!.sessionId,
            pid: started!.pid,
            command: started!.command,
            ownerSessionId: "s-ss-pty",
            workspace,
            logPath: started!.logPath,
            kernel,
            pty: started!.pty,
            ptyBackend: started!.ptyBackend,
            cols: started!.cols,
            rows: started!.rows,
            winsizeApplied: started!.winsizeApplied,
            sigwinchSent: started!.sigwinchSent,
          });
          expect(kernelShellSessionPtyInfo(started!.sessionId)?.sigwinchSent).toBe(true);
          const resized = await tryKernelShellSessionResizeRoute(
            kernel,
            workspace,
            `eff-ss-pty-resize-${Date.now().toString(36)}`,
            { sessionId: started!.sessionId, cols: 132, rows: 48 },
            { sessionId: "s-ss-pty", admittedByLoop: true },
          );
          expect(resized).toBeDefined();
          expect(resized!.result.ok).toBe(true);
          expect(resized!.result.output).toContain("132x48");
          // Ruling 1139: Bun surfaces typed resize winsize/SIGWINCH stamps.
          expect(resized!.winsizeApplied).toBe(true);
          expect(resized!.sigwinchSent).toBe(true);
          expect(resized!.cols).toBe(132);
          expect(resized!.rows).toBe(48);
          expect(resized!.result.output).toContain("SIGWINCH");
          updateKernelShellSessionWinsize(started!.sessionId, {
            cols: resized!.cols,
            rows: resized!.rows,
            winsizeApplied: resized!.winsizeApplied,
            sigwinchSent: resized!.sigwinchSent,
          });
          expect(kernelShellSessionPtyInfo(started!.sessionId)?.cols).toBe(132);
          expect(kernelShellSessionPtyInfo(started!.sessionId)?.rows).toBe(48);
          expect(kernelShellSessionPtyInfo(started!.sessionId)?.sigwinchSent).toBe(true);
          // Ruling 1144: tool-path mode:resize routes kernel sessions (not loop-only).
          const ctx = {
            sessionId: "s-ss-pty",
            workspace,
            kernel,
            signal: new AbortController().signal,
            guard: async () => ({ decision: "allow" as const }),
            approve: async () => true,
          } as unknown as ToolContext;
          const toolResized = await interactiveExecTool.execute(
            { mode: "resize", sessionId: started!.sessionId, cols: 100, rows: 30 },
            ctx,
          );
          expect(toolResized.ok).toBe(true);
          expect(toolResized.output).toContain("100x30");
          expect(kernelShellSessionPtyInfo(started!.sessionId)?.cols).toBe(100);
          expect(kernelShellSessionPtyInfo(started!.sessionId)?.rows).toBe(30);
        }
        const wrote = await tryKernelShellSessionWriteRoute(
          kernel,
          workspace,
          `eff-ss-pty-write-${Date.now().toString(36)}`,
          { sessionId: started!.sessionId, input: "hello-ss-pty\n" },
          { sessionId: "s-ss-pty", admittedByLoop: true },
        );
        expect(wrote).toBeDefined();
        expect(wrote!.result.ok).toBe(true);
        expect(wrote!.result.output).toContain("hello-ss-pty");

        const closed = await tryKernelShellSessionCloseRoute(
          kernel,
          workspace,
          `eff-ss-pty-close-${Date.now().toString(36)}`,
          started!.sessionId,
          { sessionId: "s-ss-pty", admittedByLoop: true },
        );
        expect(closed).toBeDefined();
        expect(closed!.result.ok).toBe(true);
      } finally {
        await kernel.close();
        restoreEnv(snap);
      }
    },
  );
});
