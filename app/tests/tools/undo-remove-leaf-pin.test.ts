/**
 * Ruling 1055 — undo create-reversal leaf + parent (dev,ino) pin before unlink.
 */

import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import path from "node:path";
import { undoTool } from "../../src/tools/undo";
import { writeTool } from "../../src/tools/write";
import { makeWorkspace, mockToolContext } from "./helpers";

describe("undo remove leaf/parent pin (ruling 1055)", () => {
  test("create-reversal succeeds when leaf identity is stable", async () => {
    const ws = makeWorkspace({});
    const ctx = mockToolContext({ cwd: ws });
    expect((await writeTool.execute({ path: "new.txt", content: "hi\n" }, ctx)).ok).toBe(true);
    const u = await undoTool.execute({}, ctx);
    expect(u.ok).toBe(true);
    expect(existsSync(path.join(ws, "new.txt"))).toBe(false);
  }, 30000);

  test("create-reversal refuses when leaf (dev,ino) changes before unlink", async () => {
    const ws = makeWorkspace({});
    const target = path.join(ws, "new.txt");
    const ctx = mockToolContext({ cwd: ws });
    expect((await writeTool.execute({ path: "new.txt", content: "hi\n" }, ctx)).ok).toBe(true);

    let targetLstats = 0;
    const origLstat = fsp.lstat.bind(fsp);
    const spy = spyOn(fsp, "lstat").mockImplementation(async (p, opts) => {
      const st = await origLstat(p as string, opts as never);
      if (path.resolve(String(p)) === path.resolve(target)) {
        targetLstats += 1;
        // Call 1: pin; call 2+: recheck — force identity drift.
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
      const u = await undoTool.execute({}, ctx);
      expect(u.ok).toBe(false);
      if (!u.ok) {
        expect(u.error).toMatch(/leaf identity changed/);
      }
      expect(readFileSync(target, "utf8")).toBe("hi\n");
    } finally {
      spy.mockRestore();
    }
  }, 30000);
});
