/**
 * Ruling 1054 — apply_patch Update re-verifies content preimage inside the
 * R170 fence immediately before writeAtomic.
 */

import { describe, expect, spyOn, test } from "bun:test";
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

describe("apply_patch fence preimage recheck (ruling 1054)", () => {
  test("Update refuses when content changes after lock before writeAtomic", async () => {
    const ws = makeWorkspace({ "a.txt": "keep\n" });
    const target = path.join(ws, "a.txt");
    const ctx = await ctxHavingRead(ws, ["a.txt"]);

    let targetReads = 0;
    const origRead = fsp.readFile.bind(fsp);
    const spy = spyOn(fsp, "readFile").mockImplementation(async (p, opts) => {
      const buf = await origRead(p as string, opts as never);
      if (path.resolve(String(p)) === path.resolve(target)) {
        targetReads += 1;
        // guardAndPreimage: first read + re-read; fence 1054 recheck is later.
        // After both guard reads, poison the fence recheck payload.
        if (targetReads >= 3) {
          return Buffer.from("mutated-after-lock\n", "utf8");
        }
      }
      return buf;
    });

    try {
      const r = await applyPatchTool.execute(
        { input: wrap("*** Update File: a.txt\n@@\n-keep\n+new") },
        ctx,
      );
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toMatch(/preimage changed before write/);
      }
      expect(readFixture(ws, "a.txt")).toBe("keep\n");
    } finally {
      spy.mockRestore();
    }
  });
});
