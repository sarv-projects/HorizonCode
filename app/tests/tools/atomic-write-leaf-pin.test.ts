/**
 * Rulings 1050/1051/1056/1060/1061 — Bun writeAtomic leaf/parent pins +
 * symlink-leaf refuse + create-path raced leaf refuse.
 */

import { describe, expect, spyOn, test } from "bun:test";
import * as fsp from "node:fs/promises";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { writeAtomic } from "../../src/tools/atomic-write";
import { mockToolContext } from "./helpers";

describe("writeAtomic leaf pin + symlink refuse (rulings 1050/1051/1060)", () => {
  test("overwrite succeeds when leaf identity is stable", async () => {
    const ws = mkdtempSync(path.join(tmpdir(), "hz-atomic-leaf-"));
    const target = path.join(ws, "f.txt");
    writeFileSync(target, "old\n", "utf8");
    const ctx = mockToolContext({ cwd: ws, workspace: ws });
    const outcome = await writeAtomic(target, "new\n", ctx, target);
    expect(outcome.ok).toBe(true);
    expect(await fsp.readFile(target, "utf8")).toBe("new\n");
  });

  test("refuses when overwrite target is a symlink leaf", async () => {
    const ws = mkdtempSync(path.join(tmpdir(), "hz-atomic-symlink-leaf-"));
    const target = path.join(ws, "link.txt");
    const linkDest = path.join(ws, "elsewhere.txt");
    writeFileSync(linkDest, "old\n", "utf8");
    await fsp.symlink(linkDest, target);
    const ctx = mockToolContext({ cwd: ws, workspace: ws });
    const outcome = await writeAtomic(target, "new\n", ctx, target);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.refusal).toMatch(/symlink leaf/);
    }
    expect(await fsp.readFile(linkDest, "utf8")).toBe("old\n");
  });

  test("refuses when caller-pinned expectedParent does not match entry parent", async () => {
    const ws = mkdtempSync(path.join(tmpdir(), "hz-atomic-expected-parent-"));
    const target = path.join(ws, "f.txt");
    writeFileSync(target, "old\n", "utf8");
    const ctx = mockToolContext({ cwd: ws, workspace: ws });
    const parent = await fsp.lstat(ws);
    const outcome = await writeAtomic(target, "new\n", ctx, target, undefined, undefined, {
      dev: parent.dev,
      ino: typeof parent.ino === "bigint" ? parent.ino + 1n : Number(parent.ino) + 1,
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.refusal).toMatch(/parent of .* identity changed before write/);
    }
    expect(await fsp.readFile(target, "utf8")).toBe("old\n");
  });

  test("refuses when caller-pinned expectedLeaf does not match entry leaf", async () => {
    const ws = mkdtempSync(path.join(tmpdir(), "hz-atomic-expected-leaf-"));
    const target = path.join(ws, "f.txt");
    writeFileSync(target, "old\n", "utf8");
    const ctx = mockToolContext({ cwd: ws, workspace: ws });
    const st = await fsp.lstat(target);
    const outcome = await writeAtomic(target, "new\n", ctx, target, undefined, {
      dev: st.dev,
      ino: typeof st.ino === "bigint" ? st.ino + 1n : Number(st.ino) + 1,
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.refusal).toMatch(/identity changed before write/);
    }
    expect(await fsp.readFile(target, "utf8")).toBe("old\n");
  });

  test("create path refuses when a regular leaf appears before rename", async () => {
    const ws = mkdtempSync(path.join(tmpdir(), "hz-atomic-create-race-"));
    const target = path.join(ws, "fresh.txt");
    const ctx = mockToolContext({ cwd: ws, workspace: ws });

    let targetLstats = 0;
    const origLstat = fsp.lstat.bind(fsp);
    const spy = spyOn(fsp, "lstat").mockImplementation(async (p, opts) => {
      const resolved = path.resolve(String(p));
      if (resolved === path.resolve(target)) {
        targetLstats += 1;
        // Call 1: lexical symlink check (absent). Call 2: pin `before` (absent).
        // Call 3+: pre-rename recheck — plant a raced regular leaf.
        if (targetLstats >= 3) {
          writeFileSync(target, "raced\n", "utf8");
          return origLstat(p as string, opts as never);
        }
        const err = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        throw err;
      }
      return origLstat(p as string, opts as never);
    });

    try {
      const outcome = await writeAtomic(target, "new\n", ctx, target);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.refusal).toMatch(/appeared while the temporary file was open|create path will not clobber/);
      }
      expect(await fsp.readFile(target, "utf8")).toBe("raced\n");
    } finally {
      spy.mockRestore();
    }
  });

  test("refuses when leaf (dev,ino) changes before rename", async () => {
    const ws = mkdtempSync(path.join(tmpdir(), "hz-atomic-leaf-swap-"));
    const target = path.join(ws, "f.txt");
    writeFileSync(target, "old\n", "utf8");
    const ctx = mockToolContext({ cwd: ws, workspace: ws });

    let pinCalls = 0;
    const origLstat = fsp.lstat.bind(fsp);
    const spy = spyOn(fsp, "lstat").mockImplementation(async (p, opts) => {
      const st = await origLstat(p as string, opts as never);
      // Call 1: lexical symlink check; call 2: pin `before`; call 3+: leaf recheck.
      if (path.resolve(String(p)) === path.resolve(target)) {
        pinCalls += 1;
        if (pinCalls >= 3) {
          Object.defineProperty(st, "ino", {
            value: typeof st.ino === "bigint" ? st.ino + 1n : Number(st.ino) + 1,
            configurable: true,
          });
        }
      }
      return st;
    });

    try {
      const outcome = await writeAtomic(target, "new\n", ctx, target);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.refusal).toMatch(/identity changed/);
      }
      expect(await fsp.readFile(target, "utf8")).toBe("old\n");
    } finally {
      spy.mockRestore();
    }
  });
});
