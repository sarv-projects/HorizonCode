/**
 * Rulings 1052/1053 — apply_patch delete / move-source leaf + parent (dev,ino) pin.
 */

import { describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import * as fsp from "node:fs/promises";
import path from "node:path";
import { applyPatchTool } from "../../src/tools/apply-patch";
import { readTool } from "../../src/tools/read";
import { makeWorkspace, mockToolContext, readFixture } from "./helpers";

async function ctxHavingRead(ws: string, rels: string[]) {
  const ctx = mockToolContext({ cwd: ws });
  for (const rel of rels) {
    const r = await readTool.execute({ path: rel }, ctx);
    if (!r.ok) throw new Error(`fixture read failed: ${r.error}`);
  }
  return ctx;
}

function wrap(body: string): string {
  return `*** Begin Patch\n${body}\n*** End Patch\n`;
}

describe("apply_patch remove leaf/parent pin (rulings 1052/1053)", () => {
  test("delete succeeds when leaf identity is stable", async () => {
    const ws = makeWorkspace({ "gone.txt": "bye\n" });
    const ctx = await ctxHavingRead(ws, ["gone.txt"]);
    const r = await applyPatchTool.execute({ input: wrap("*** Delete File: gone.txt") }, ctx);
    expect(r.ok).toBe(true);
    expect(existsSync(path.join(ws, "gone.txt"))).toBe(false);
  });

  test("delete refuses when leaf (dev,ino) changes before unlink", async () => {
    const ws = makeWorkspace({ "gone.txt": "bye\n" });
    const target = path.join(ws, "gone.txt");
    const ctx = await ctxHavingRead(ws, ["gone.txt"]);

    let targetLstats = 0;
    const origLstat = fsp.lstat.bind(fsp);
    const spy = spyOn(fsp, "lstat").mockImplementation(async (p, opts) => {
      const st = await origLstat(p as string, opts as never);
      if (path.resolve(String(p)) === path.resolve(target)) {
        targetLstats += 1;
        // Call 1: pinRemoveLeaf; call 2+: fence recheck — force identity drift.
        if (targetLstats >= 2) {
          Object.defineProperty(st, "ino", {
            value: typeof st.ino === "bigint" ? st.ino + 1n : Number(st.ino) + 1,
            configurable: true,
          });
        }
      }
      return st;
    });

    try {
      const r = await applyPatchTool.execute({ input: wrap("*** Delete File: gone.txt") }, ctx);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toMatch(/identity changed/);
      }
      expect(readFixture(ws, "gone.txt")).toBe("bye\n");
    } finally {
      spy.mockRestore();
    }
  });

  test("move refuses source cleanup when leaf identity drifts", async () => {
    const ws = makeWorkspace({ "a.txt": "x\ny\n" });
    const source = path.join(ws, "a.txt");
    const ctx = await ctxHavingRead(ws, ["a.txt"]);

    let sourceLstats = 0;
    const origLstat = fsp.lstat.bind(fsp);
    const spy = spyOn(fsp, "lstat").mockImplementation(async (p, opts) => {
      const st = await origLstat(p as string, opts as never);
      if (path.resolve(String(p)) === path.resolve(source)) {
        sourceLstats += 1;
        // Call 1: pinRemoveLeaf; call 2+: fence recheck — force identity drift.
        if (sourceLstats >= 2) {
          Object.defineProperty(st, "ino", {
            value: typeof st.ino === "bigint" ? st.ino + 1n : Number(st.ino) + 1,
            configurable: true,
          });
        }
      }
      return st;
    });

    try {
      const r = await applyPatchTool.execute(
        { input: wrap("*** Update File: a.txt\n*** Move to: b.txt\n@@\n x\n-y\n+Y") },
        ctx,
      );
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toMatch(/identity changed|could not remove/);
      }
      // Dest may already have been written; source must still exist on drift.
      expect(existsSync(source)).toBe(true);
      expect(readFixture(ws, "a.txt")).toBe("x\ny\n");
    } finally {
      spy.mockRestore();
    }
  });

  test("delete refuses when parent (dev,ino) changes before unlink", async () => {
    const ws = makeWorkspace({ "gone.txt": "bye\n" });
    const parent = ws;
    const ctx = await ctxHavingRead(ws, ["gone.txt"]);

    let parentLstats = 0;
    const origLstat = fsp.lstat.bind(fsp);
    const spy = spyOn(fsp, "lstat").mockImplementation(async (p, opts) => {
      const st = await origLstat(p as string, opts as never);
      if (path.resolve(String(p)) === path.resolve(parent)) {
        parentLstats += 1;
        // Call 1: pin parent; call 2+: fence recheck — force identity drift.
        if (parentLstats >= 2) {
          Object.defineProperty(st, "ino", {
            value: typeof st.ino === "bigint" ? st.ino + 1n : Number(st.ino) + 1,
            configurable: true,
          });
        }
      }
      return st;
    });

    try {
      const r = await applyPatchTool.execute({ input: wrap("*** Delete File: gone.txt") }, ctx);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toMatch(/parent identity changed/);
      }
      expect(readFixture(ws, "gone.txt")).toBe("bye\n");
    } finally {
      spy.mockRestore();
    }
  });
});
