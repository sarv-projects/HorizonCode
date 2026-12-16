/** code-navigate.test.ts — ruling 1400: go-to-definition / find-references.
 *
 * The tool is a lexical scan (no parser dependency): it reuses repo_map's
 * per-language declaration patterns for `definition` and word-boundary
 * occurrences for `references`, and says so in the footer. The scan is
 * workspace-rooted, skips dependency/artifact directories, honours an optional
 * glob, and admits one `fs.read` at the walk root.
 */

import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import path from "node:path";
import { codeNavigateTool, navigateWorkspace } from "../../src/tools/code-navigate";
import { definitionSites } from "../../src/tools/repo-map";
import { makeWorkspace, mockToolContext, writeFixture } from "./helpers";

const FIXTURE = {
  "src/a.ts": [
    "export function alpha() {",
    "  return 1;",
    "}",
    "export const beta = 2;",
    "",
  ].join("\n"),
  "src/b.ts": [
    'import { alpha } from "./a";',
    "",
    "export function caller() {",
    "  return alpha() + alpha();",
    "}",
    "",
  ].join("\n"),
  "node_modules/pkg/c.ts": "export function alpha() {\n  return 0;\n}\n",
  "vendor/d.ts": "export function alpha() {\n  return 0;\n}\n",
};

/** Render paths platform-independently: the tool emits native separators. */
const norm = (s: string): string => s.replace(/\\/g, "/");

describe("definitionSites", () => {
  test("reports the declared line and exported flag per language pattern", () => {
    const text = "const localOne = 1;\nexport function pub() {}\n";
    const sites = definitionSites(text, ".ts");
    expect(sites.map((s) => s.name)).toEqual(["localOne", "pub"]);
    expect(sites[0]).toMatchObject({ line: 1, exported: false });
    expect(sites[1]).toMatchObject({ line: 2, exported: true });
  });

  test("unknown extensions yield no sites", () => {
    expect(definitionSites("whatever", ".zzz")).toEqual([]);
  });
});

describe("navigateWorkspace", () => {
  test("definition finds the declaration, not the call sites, and skips vendor dirs", () => {
    const ws = makeWorkspace(FIXTURE);
    try {
      const r = navigateWorkspace(ws, ws, "alpha");
      expect(r.definitions.map((d) => `${norm(d.path)}:${d.line}`)).toEqual(["src/a.ts:1"]);
      expect(r.definitions[0]?.exported).toBe(true);
      expect(r.references.map((h) => `${norm(h.path)}:${h.line}`)).toEqual(["src/b.ts:1", "src/b.ts:4"]);
      expect(r.capped).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("glob narrows the scan", () => {
    const ws = makeWorkspace(FIXTURE);
    try {
      const r = navigateWorkspace(ws, ws, "alpha", { glob: "b.ts" });
      expect(r.definitions).toEqual([]);
      expect(r.references.length).toBe(2);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("a symbol that only appears as a substring is not a reference", () => {
    const ws = makeWorkspace({ "src/x.ts": "const alphabet = 1;\nconst alphaSuffix = 2;\n" });
    try {
      expect(navigateWorkspace(ws, ws, "alpha").references).toEqual([]);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("the same line counts once even when used twice", () => {
    const ws = makeWorkspace({ "src/y.ts": "const z = f() + f();\n" });
    try {
      expect(navigateWorkspace(ws, ws, "f").references.length).toBe(1);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe("code_navigate tool", () => {
  test("definition and references render path:line with the lexical footer", async () => {
    const ws = makeWorkspace(FIXTURE);
    try {
      const ctx = mockToolContext({ cwd: ws });
      const def = await codeNavigateTool.execute({ op: "definition", symbol: "alpha" }, ctx);
      expect(def.ok).toBe(true);
      const defOut = norm(def.output);
      expect(defOut).toContain("definitions (1):");
      expect(defOut).toContain("src/a.ts:1: export function alpha() {");
      expect(defOut).toContain("[code_navigate: lexical word-boundary scan; not an LSP call]");

      const refs = await codeNavigateTool.execute({ op: "references", symbol: "alpha" }, ctx);
      expect(refs.ok).toBe(true);
      const refOut = norm(refs.output);
      expect(refOut).toContain("references (2):");
      expect(refOut).toContain("src/b.ts:4: return alpha() + alpha();");
      expect(refOut).not.toContain("src/a.ts:1:");

      // One fs.read admission per call, at the workspace root; nothing else.
      expect(ctx.guardCalls.map((a) => a.kind)).toEqual(["fs.read", "fs.read"]);
      expect(ctx.approveCalls.map((r) => r.title)).toEqual(["Navigate alpha", "Navigate alpha"]);
      expect(ctx.receiptCalls).toEqual([]);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("a miss is honest, and a missing symbol is refused", async () => {
    const ws = makeWorkspace({ "src/a.ts": "export const a = 1;\n" });
    try {
      const ctx = mockToolContext({ cwd: ws });
      const miss = await codeNavigateTool.execute({ symbol: "nothingHere" }, ctx);
      expect(miss.ok).toBe(true);
      expect(miss.output).toBe('no definitions found for "nothingHere"');
      const empty = await codeNavigateTool.execute({ symbol: "   " }, ctx);
      expect(empty.ok).toBe(false);
      expect(empty.error).toBe("symbol is required");
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("a deny decision refuses before any read", async () => {
    const ws = makeWorkspace(FIXTURE);
    try {
      const ctx = mockToolContext({
        cwd: ws,
        decision: () => ({ decision: "deny", reason: "no reads" }) as never,
      });
      const r = await codeNavigateTool.execute({ symbol: "alpha" }, ctx);
      expect(r.ok).toBe(false);
      expect(r.error).toBe("denied by policy: no reads");
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("an ask decision renders the approval card and proceeds when accepted", async () => {
    const ws = makeWorkspace({ "src/a.ts": "export function alpha() {}\n" });
    try {
      const ctx = mockToolContext({ cwd: ws, decision: () => ({ decision: "ask" }) as never });
      const r = await codeNavigateTool.execute({ symbol: "alpha" }, ctx);
      expect(r.ok).toBe(true);
      expect(ctx.approveCalls.length).toBe(1);
      expect(ctx.approveCalls[0]?.title).toBe("Navigate alpha");
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("binary files are skipped, and a workspace default glob is not required", () => {
    const ws = makeWorkspace({ "src/bin.ts": new Uint8Array([0, 1, 2, 0]), "src/ok.ts": "export function ok() {}\n" });
    try {
      const r = navigateWorkspace(ws, ws, "ok");
      expect(r.definitions.map((d) => norm(d.path))).toEqual(["src/ok.ts"]);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});