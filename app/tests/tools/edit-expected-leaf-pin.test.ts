/**
 * Ruling 1057 — edit passes preimage-time leaf pin into writeAtomic.
 */

import { describe, expect, spyOn, test } from "bun:test";
import * as fsp from "node:fs/promises";
import path from "node:path";
import { editTool } from "../../src/tools/edit";
import { readTool } from "../../src/tools/read";
import { makeWorkspace, mockToolContext, readFixture } from "./helpers";

describe("edit expectedLeaf pin (ruling 1057)", () => {
  test("exact edit refuses when leaf identity drifts before writeAtomic entry", async () => {
    const ws = makeWorkspace({ "a.txt": "keep\n" });
    const target = path.join(ws, "a.txt");
    const ctx = mockToolContext({ cwd: ws });
    expect((await readTool.execute({ path: "a.txt" }, ctx)).ok).toBe(true);

    let targetLstats = 0;
    const origLstat = fsp.lstat.bind(fsp);
    const spy = spyOn(fsp, "lstat").mockImplementation(async (p, opts) => {
      const st = await origLstat(p as string, opts as never);
      if (path.resolve(String(p)) === path.resolve(target)) {
        targetLstats += 1;
        // Call 1: edit preimage pin; later writeAtomic entry/lexical checks.
        // Poison writeAtomic's entry leaf so expectedLeaf mismatches.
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
      const r = await editTool.execute({ path: "a.txt", old: "keep\n", new: "new\n" }, ctx);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toMatch(/identity changed before write|identity changed/);
      }
      expect(readFixture(ws, "a.txt")).toBe("keep\n");
    } finally {
      spy.mockRestore();
    }
  });
});
