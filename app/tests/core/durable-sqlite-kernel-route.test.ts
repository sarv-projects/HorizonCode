/**
 * durable-sqlite-kernel-route.test.ts — kernel sqlite.exec route for the
 * durable-todo SQLite store under EffectHost-on (ruling 1392; closes
 * 1186 SQLite OPEN).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { KernelClient } from "../../src/core/kernel";
import { workspaceStateDir } from "../../src/core/paths";
import {
  clearDurableTodosRouteForTests,
  flushDurableTodosWrites,
  loadBranchTodos,
  saveBranchTodos,
  saveBranchTodosGuarded,
  setDurableTodosRoute,
  type DurableTodoRow,
} from "../../src/core/durable-todos";
import { hasRustKernel, restoreEnv, rustKernelPath, setEnv, snapshotEnv, type EnvSnapshot } from "./helpers";

const describeDb = hasRustKernel ? describe : describe.skip;

const ROWS: DurableTodoRow[] = [
  { id: "t1", text: "first task", done: false },
  { id: "t2", text: "second task", done: true },
];

describeDb("durable sqlite kernel route (ruling 1392)", () => {
  let workspace = "";
  let envSnap: EnvSnapshot;
  let kernel: KernelClient | undefined;

  beforeEach(() => {
    envSnap = snapshotEnv();
    workspace = mkdtempSync(path.join(tmpdir(), "hz-dsql-kr-"));
    setEnv({
      HZ_KERNEL_BIN: rustKernelPath,
      HZ_EFFECT_HOST_KERNEL: "require",
      HZ_SUPERVISOR_LEASE: "0",
      HZ_TODO_DURABLE: "1",
    });
  });

  afterEach(async () => {
    clearDurableTodosRouteForTests();
    await flushDurableTodosWrites().catch(() => undefined);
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

  test("sync save skips unrouted; guarded save lands rows loadable", async () => {
    saveBranchTodos(workspace, "feat/db", ROWS);
    expect(loadBranchTodos(workspace, "feat/db")).toEqual([]);
    expect(await startKernel()).toBe("trusted");
    await saveBranchTodosGuarded(kernel!, workspace, "feat/db", ROWS);
    const loaded = loadBranchTodos(workspace, "feat/db");
    expect(loaded.map((r) => r.text)).toEqual(["first task", "second task"]);
    expect(loaded[1]?.done).toBe(true);
  }, 60_000);

  test("guarded save replaces branch rows (delete+insert semantics)", async () => {
    expect(await startKernel()).toBe("trusted");
    await saveBranchTodosGuarded(kernel!, workspace, "feat/db", ROWS);
    await saveBranchTodosGuarded(kernel!, workspace, "feat/db", [{ id: "t9", text: "only", done: false }]);
    expect(loadBranchTodos(workspace, "feat/db").map((r) => r.id)).toEqual(["t9"]);
  }, 60_000);

  test("registered route lands sync save via chain", async () => {
    expect(await startKernel()).toBe("trusted");
    setDurableTodosRoute(kernel!, workspace);
    saveBranchTodos(workspace, "feat/db", ROWS);
    await flushDurableTodosWrites();
    expect(loadBranchTodos(workspace, "feat/db")).toHaveLength(2);
  }, 60_000);
});
