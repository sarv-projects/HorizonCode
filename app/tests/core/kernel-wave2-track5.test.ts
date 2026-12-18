import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { acquireLockSync } from "../../src/core/file-lock";
import {
  assertBinarySealMatches,
  assertSupervisorBinarySeal,
} from "../../src/core/kernel-binary-seal";
import { KernelClient, KernelRefusal } from "../../src/core/kernel-client";
import { LocalKernel } from "../../src/core/kernel-local";
import { kernelBinarySealPath } from "../../src/core/kernel-socket";
import { tempDir } from "./helpers";

function createFakeChild(opts: { exitOnKill: boolean }): {
  child: EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    killed: boolean;
    kill: (sig?: NodeJS.Signals | number) => boolean;
  };
  written: string[];
  killSignals: Array<NodeJS.Signals | number | undefined>;
} {
  const written: string[] = [];
  const killSignals: Array<NodeJS.Signals | number | undefined> = [];
  const stdin = new PassThrough();
  stdin.on("data", (chunk) => written.push(String(chunk)));
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const emitter = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    killed: boolean;
    kill: (sig?: NodeJS.Signals | number) => boolean;
  };
  emitter.stdin = stdin;
  emitter.stdout = stdout;
  emitter.stderr = stderr;
  emitter.exitCode = null;
  emitter.signalCode = null;
  emitter.killed = false;
  emitter.kill = (sig?: NodeJS.Signals | number) => {
    killSignals.push(sig);
    emitter.killed = true;
    if (opts.exitOnKill && emitter.exitCode === null && emitter.signalCode === null) {
      emitter.signalCode = typeof sig === "string" ? sig : "SIGTERM";
      queueMicrotask(() => emitter.emit("exit", null, emitter.signalCode));
    }
    return true;
  };
  return { child: emitter, written, killSignals };
}

describe("Wave 2 Track W2-5: A-13 KernelClient cancel & kill tracking", () => {
  test("rejects immediately when AbortSignal is already aborted before dispatch", async () => {
    const ws = tempDir("hz-a13-preabort-");
    const stateDir = path.join(ws, ".hz", "state", "kernel");
    mkdirSync(stateDir, { recursive: true });
    const client = new KernelClient({ workspace: ws, stateDir, timeoutMs: 2000 });
    const ac = new AbortController();
    ac.abort("user cancelled");

    try {
      await expect(
        client.executeEffect(
          { effectId: "eff-pre", dispatch: { kind: "pure", spec: {} } },
          { signal: ac.signal },
        ),
      ).rejects.toThrow(/aborted before dispatch.*user cancelled/);
    } finally {
      await client.close();
    }
  });

  test("in-flight abort sends cancel notification, awaits killChild, and confirms termination", async () => {
    const ws = tempDir("hz-a13-confirmed-");
    const stateDir = path.join(ws, ".hz", "state", "kernel");
    mkdirSync(stateDir, { recursive: true });
    const client = new KernelClient({ workspace: ws, stateDir, timeoutMs: 5000, killGraceMs: 80 });
    const { child, written, killSignals } = createFakeChild({ exitOnKill: true });

    // Wire mock child as an active trusted transport.
    const internal = client as unknown as {
      child: unknown;
      modeValue: string;
      everTrusted: boolean;
      callRemote: (
        method: "ping",
        params: Record<string, never>,
        timeoutMs?: number,
        signal?: AbortSignal,
      ) => Promise<unknown>;
    };
    internal.child = child;
    internal.modeValue = "trusted";
    internal.everTrusted = true;

    const ac = new AbortController();
    const promise = internal.callRemote("ping", {}, 5000, ac.signal);
    setTimeout(() => ac.abort("stop now"), 15);

    let caught: unknown;
    try {
      await promise;
    } catch (err) {
      caught = err;
    } finally {
      await client.close();
    }

    expect(caught).toBeInstanceOf(KernelRefusal);
    const refusal = caught as KernelRefusal;
    expect(refusal.message).toMatch(/aborted.*stop now/);
    expect(refusal.outcome).toBe("CONFIRMED");
    expect(refusal.killConfirmed).toBe(true);
    expect(client.lastKillConfirmed).toBe(true);
    expect(client.lastKillOutcome).toBe("CONFIRMED");
    expect(killSignals.length).toBeGreaterThanOrEqual(1);
    const combinedWrites = written.join("");
    expect(combinedWrites).toContain('"method":"cancel"');
  });

  test("in-flight abort tags UNKNOWN when child termination cannot be confirmed within grace window", async () => {
    const ws = tempDir("hz-a13-unknown-");
    const stateDir = path.join(ws, ".hz", "state", "kernel");
    mkdirSync(stateDir, { recursive: true });
    const client = new KernelClient({ workspace: ws, stateDir, timeoutMs: 5000, killGraceMs: 40 });
    const { child, killSignals } = createFakeChild({ exitOnKill: false });

    const internal = client as unknown as {
      child: unknown;
      modeValue: string;
      everTrusted: boolean;
      callRemote: (
        method: "ping",
        params: Record<string, never>,
        timeoutMs?: number,
        signal?: AbortSignal,
      ) => Promise<unknown>;
    };
    internal.child = child;
    internal.modeValue = "trusted";
    internal.everTrusted = true;

    const ac = new AbortController();
    const promise = internal.callRemote("ping", {}, 5000, ac.signal);
    setTimeout(() => ac.abort("hung child"), 10);

    let caught: unknown;
    try {
      await promise;
    } catch (err) {
      caught = err;
    } finally {
      await client.close();
    }

    expect(caught).toBeInstanceOf(KernelRefusal);
    const refusal = caught as KernelRefusal;
    expect(refusal.message).toContain("UNKNOWN");
    expect(refusal.message).toContain("[child_termination=UNKNOWN]");
    expect(refusal.outcome).toBe("UNKNOWN");
    expect(refusal.killConfirmed).toBe(false);
    expect(client.lastKillConfirmed).toBe(false);
    expect(client.lastKillOutcome).toBe("UNKNOWN");
    expect(killSignals).toContain("SIGTERM");
    expect(killSignals).toContain("SIGKILL");
  });
});

describe("Wave 2 Track W2-5: A-21 LocalKernel lockfile alignment with Rust LockFile::acquire", () => {
  test("appendEvent contends on <streamPath>.lock alongside the JSONL file (no locks/ subdir)", async () => {
    const stateDir = tempDir("hz-a21-event-lock-");
    mkdirSync(path.join(stateDir, "events"), { recursive: true });
    const local = new LocalKernel({ stateDir, policy: [] });

    const streamFile = path.join(stateDir, "events", "alpha.jsonl");
    const alignedLock = `${streamFile}.lock`;
    const release = acquireLockSync(alignedLock, { timeoutMs: 1000 });

    let settled = false;
    const appendPromise = local
      .appendEvent("alpha", { type: "test.ev", payload: { ok: true } })
      .then((ev) => {
        settled = true;
        return ev;
      });

    await new Promise((r) => setTimeout(r, 40));
    expect(settled).toBe(false);

    release();
    const ev = await appendPromise;
    expect(ev.seq).toBe(1);
    expect(existsSync(path.join(stateDir, "locks"))).toBe(false);
    await local.close();
  });

  test("issueReceipt contends on <receiptsPath>.lock alongside receipts.jsonl", async () => {
    const stateDir = tempDir("hz-a21-receipt-lock-");
    mkdirSync(stateDir, { recursive: true });
    const local = new LocalKernel({ stateDir, policy: [] });

    const receiptsFile = path.join(stateDir, "receipts.jsonl");
    const alignedLock = `${receiptsFile}.lock`;
    const release = acquireLockSync(alignedLock, { timeoutMs: 1000 });

    let settled = false;
    const receiptPromise = local
      .issueReceipt({
        action: "tool.execute",
        tool: "test",
        argsDigest: "a".repeat(64),
        resultDigest: "b".repeat(64),
      })
      .then((r) => {
        settled = true;
        return r;
      });

    await new Promise((r) => setTimeout(r, 40));
    expect(settled).toBe(false);

    release();
    const receipt = await receiptPromise;
    expect(receipt.seq).toBe(1);
    expect(existsSync(path.join(stateDir, "locks"))).toBe(false);
    await local.close();
  });
});

describe("Wave 2 Track W2-5: A-25 LocalKernel fail-closed read & bounded limit", () => {
  test("fails closed on corrupt JSONL line instead of silently skipping it", async () => {
    const stateDir = tempDir("hz-a25-corrupt-");
    const local = new LocalKernel({ stateDir, policy: [] });
    await local.appendEvent("s1", { type: "e1", payload: { n: 1 } });
    const streamFile = path.join(stateDir, "events", "s1.jsonl");
    writeFileSync(streamFile, `${JSON.stringify({ id: "1", seq: 1, ts: "2026-01-01T00:00:00Z", stream: "s1", type: "e1", actor: { kind: "system", id: "t" }, payload: null, prevHash: null, hash: "0".repeat(64) })}\n{not valid json\n`, "utf8");

    await expect(local.readEvents("s1")).rejects.toThrow(
      /HZ_PRECONDITION_FAILED: event stream s1 is corrupt at line 2/,
    );
    await local.close();
  });

  test("stops parsing early at limit without reading/parsing trailing lines beyond limit", async () => {
    const stateDir = tempDir("hz-a25-limit-");
    const local = new LocalKernel({ stateDir, policy: [] });
    const ev1 = await local.appendEvent("s2", { type: "e1", payload: { n: 1 } });
    const ev2 = await local.appendEvent("s2", { type: "e2", payload: { n: 2 } });
    const streamFile = path.join(stateDir, "events", "s2.jsonl");
    // Append a corrupt 3rd line after two valid lines.
    writeFileSync(
      streamFile,
      `${JSON.stringify(ev1)}\n${JSON.stringify(ev2)}\n{corrupt trailing line\n`,
      "utf8",
    );

    // Bounded read with limit=2 stops after line 2 and does not parse line 3.
    const firstTwo = await local.readEvents("s2", 1, 2);
    expect(firstTwo.map((e) => e.seq)).toEqual([1, 2]);

    // limit=0 returns zero events on a valid first line.
    const none = await local.readEvents("s2", 1, 0);
    expect(none).toEqual([]);

    // Reading past line 2 encounters line 3 and fails closed.
    await expect(local.readEvents("s2", 1, 3)).rejects.toThrow(
      /HZ_PRECONDITION_FAILED: event stream s2 is corrupt at line 3/,
    );
    await local.close();
  });
});

describe("Wave 2 Track W2-5: A-33 fail-closed binary & epoch seal checks", () => {
  test("assertBinarySealMatches fails closed when requireSeal is true and both are absent", () => {
    const dir = tempDir("hz-a33-req-");
    mkdirSync(dir, { recursive: true });
    expect(() =>
      assertBinarySealMatches(dir, "a".repeat(64), undefined, { requireSeal: true }),
    ).toThrow(/HZ_PRECONDITION_FAILED: supervisor\.binary seal required/);
  });

  test("assertBinarySealMatches fails closed when HZ_REQUIRE_BINARY_SEAL=1 and both are absent", () => {
    const dir = tempDir("hz-a33-env-");
    mkdirSync(dir, { recursive: true });
    expect(() =>
      assertBinarySealMatches(dir, "a".repeat(64), undefined, {
        env: { HZ_REQUIRE_BINARY_SEAL: "1" },
      }),
    ).toThrow(/HZ_PRECONDITION_FAILED: supervisor\.binary seal required/);
  });

  test("assertBinarySealMatches fails closed when requireSeal is true and only one side is present", () => {
    const dir = tempDir("hz-a33-partial-");
    mkdirSync(dir, { recursive: true });
    const sha = "b".repeat(64);
    writeFileSync(kernelBinarySealPath(dir), `${sha}\n`);
    expect(() =>
      assertBinarySealMatches(dir, sha, undefined, { requireSeal: true }),
    ).toThrow(/HZ_PRECONDITION_FAILED: supervisor\.binary seal incomplete/);
  });

  test("assertBinarySealMatches passes when requireSeal is true and disk, ping, and client all match", () => {
    const dir = tempDir("hz-a33-match-");
    mkdirSync(dir, { recursive: true });
    const sha = "f".repeat(64);
    writeFileSync(kernelBinarySealPath(dir), `${sha}\n`);
    expect(() =>
      assertSupervisorBinarySeal(dir, sha, sha, { requireSeal: true }),
    ).not.toThrow();
  });

  test("KernelClient.assertSupervisorEpoch fails closed when requireBinarySeal or HZ_REQUIRE_BINARY_SEAL=1 and both absent", async () => {
    const ws = tempDir("hz-a33-epoch-");
    const stateDir = path.join(ws, ".hz", "state", "kernel");
    mkdirSync(stateDir, { recursive: true });

    const strictClient = new KernelClient({
      workspace: ws,
      stateDir,
      requireBinarySeal: true,
    });
    const envStrictClient = new KernelClient({
      workspace: ws,
      stateDir,
      pinEnv: { HZ_REQUIRE_BINARY_SEAL: "1" },
    });
    const defaultClient = new KernelClient({
      workspace: ws,
      stateDir,
      pinEnv: {},
    });

    try {
      expect(() =>
        (strictClient as unknown as { assertSupervisorEpoch: (e?: number) => void }).assertSupervisorEpoch(
          undefined,
        ),
      ).toThrow(/HZ_PRECONDITION_FAILED: supervisor epoch seal required/);

      expect(() =>
        (envStrictClient as unknown as { assertSupervisorEpoch: (e?: number) => void }).assertSupervisorEpoch(
          undefined,
        ),
      ).toThrow(/HZ_PRECONDITION_FAILED: supervisor epoch seal required/);

      expect(() =>
        (defaultClient as unknown as { assertSupervisorEpoch: (e?: number) => void }).assertSupervisorEpoch(
          undefined,
        ),
      ).not.toThrow();
    } finally {
      await strictClient.close();
      await envStrictClient.close();
      await defaultClient.close();
    }
  });
});
