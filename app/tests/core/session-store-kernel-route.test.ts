/**
 * session-store-kernel-route.test.ts — verifies SessionStore SQLite mutations
 * route through kernel `sqlite.exec` OwnerLog when a trusted kernel route is registered.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import {
  clearSessionStoreRouteForTests,
  flushSessionStoreWrites,
  SessionStore,
  sessionStoreMutationIsOwnerLog,
  setSessionStoreRoute,
} from "../../src/core/session";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeSessionRoute = hasRustKernel ? describe : describe.skip;

describeSessionRoute("SessionStore kernel sqlite.exec OwnerLog route", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;
  let store: SessionStore | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-session-kr-"));
    setEnv({
      HZ_KERNEL_BIN: rustKernelPath,
      HZ_KERNEL_PIN: "off",
      HZ_EFFECT_HOST_KERNEL: "require",
      HZ_SUPERVISOR_LEASE: "0",
    });
  });

  afterEach(async () => {
    clearSessionStoreRouteForTests();
    await flushSessionStoreWrites().catch(() => undefined);
    store?.close();
    store = undefined;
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

  test("sessionStoreMutationIsOwnerLog flips true when trusted route is registered and persists through kernel sqlite.exec", async () => {
    expect(sessionStoreMutationIsOwnerLog()).toBe(false);
    store = new SessionStore(workspace);
    expect(await startKernel()).toBe("trusted");
    setSessionStoreRoute(kernel!, workspace);
    expect(sessionStoreMutationIsOwnerLog()).toBe(true);
    expect(sessionStoreMutationIsOwnerLog(workspace)).toBe(true);

    // Sync create + append + touch + fork + truncate with immediate read-your-writes
    const session = store.createSession("OwnerLog test");
    expect(store.getSession(session.id)?.title).toBe("OwnerLog test");

    store.appendMessage(session.id, { role: "user", content: "hello kernel" });
    store.appendMessage(session.id, { role: "assistant", content: "hi from ownerlog" });
    expect(store.messageCount(session.id)).toBe(2);
    expect(store.history(session.id).map((m) => m.content)).toEqual(["hello kernel", "hi from ownerlog"]);

    store.touchSession(session.id, "OwnerLog renamed");
    expect(store.getSession(session.id)?.title).toBe("OwnerLog renamed");

    const fork = store.forkSession(session.id, { at: 1, title: "Forked" });
    expect(store.messageCount(fork.id)).toBe(1);

    await flushSessionStoreWrites();

    // Verify durability in a fresh SessionStore instance reading straight from SQLite
    const reopened = new SessionStore(workspace);
    try {
      expect(reopened.getSession(session.id)?.title).toBe("OwnerLog renamed");
      expect(reopened.history(session.id).map((m) => m.content)).toEqual(["hello kernel", "hi from ownerlog"]);
      expect(reopened.getSession(fork.id)?.title).toBe("Forked");
      expect(reopened.messageCount(fork.id)).toBe(1);
    } finally {
      reopened.close();
    }

    // Delete via kernel route and verify removal after flush
    expect(store.deleteSession(fork.id)).toBe(true);
    expect(store.getSession(fork.id)).toBeNull();
    await flushSessionStoreWrites();

    const reopenedAfterDelete = new SessionStore(workspace);
    try {
      expect(reopenedAfterDelete.getSession(fork.id)).toBeNull();
    } finally {
      reopenedAfterDelete.close();
    }
  }, 60_000);

  test("fs.write deny policy refuses guarded SessionStore SQLite mutation", async () => {
    const stateDir = path.join(workspaceStateDir(workspace), "kernel");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "deny" }]),
    );
    store = new SessionStore(workspace);
    expect(await startKernel(stateDir)).toBe("trusted");
    await expect(store.createSessionGuarded(kernel!, "Blocked session")).rejects.toThrow();
    expect(store.listSessions()).toEqual([]);
  }, 60_000);
});
