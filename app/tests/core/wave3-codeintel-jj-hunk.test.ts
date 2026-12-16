import { describe, expect, test } from "bun:test";
import {
  buildExportedSymbolGraph,
  exportsOfFile,
  referencesOfFile,
  searchSymbols,
  symbolBlastRadius,
} from "../../src/tools/symbol-graph";
import type { RepoMapFileEntry } from "../../src/tools/repo-map-cache";
import { jjDiffTool, jjLogTool, jjStatusTool } from "../../src/tools/jj-read";
import { getTool, deferredSearchCandidates } from "../../src/tools/index";
import {
  acceptAgentHunksOnly,
  applyHunkDecisions,
  attributeHunksFromPaths,
  filterHunksBySource,
  parseDiffHunks,
  renderHunkReview,
} from "../../src/tui/hunk-review";
import type { ToolContext } from "../../src/contracts";

function makeEntry(defs: string[], exported: boolean[], refs: Record<string, number>): RepoMapFileEntry {
  return {
    mtimeMs: 1,
    size: 100,
    defs,
    exported,
    refs,
  };
}

function makeCtx(overrides?: Partial<ToolContext>): ToolContext {
  return {
    workspace: process.cwd(),
    cwd: process.cwd(),
    signal: new AbortController().signal,
    guard: async () => ({ decision: "allow" }),
    approve: async () => true,
    ...overrides,
  } as ToolContext;
}

describe("Wave 3A: symbol-graph query & blast radius", () => {
  const entries = new Map<string, RepoMapFileEntry>([
    ["src/auth.ts", makeEntry(["verifyToken", "hashPassword"], [true, true], {})],
    ["src/session.ts", makeEntry(["createSession"], [true], { verifyToken: 2 })],
    ["src/routes.ts", makeEntry(["handleLogin"], [true], { createSession: 1 })],
    ["src/cli.ts", makeEntry(["main"], [false], { handleLogin: 1, verifyToken: 1 })],
  ]);
  const graph = buildExportedSymbolGraph(entries);

  test("exportsOfFile and referencesOfFile return deterministic adjacency", () => {
    expect(exportsOfFile(graph, "src/auth.ts")).toEqual(["hashPassword", "verifyToken"]);
    expect(referencesOfFile(graph, "src/session.ts")).toEqual([
      { symbol: "verifyToken", definePaths: ["src/auth.ts"] },
    ]);
  });

  test("searchSymbols ranks exact > prefix > substring", () => {
    const hits = searchSymbols(graph, "verifyToken");
    expect(hits[0]?.symbol).toBe("verifyToken");
    expect(hits[0]?.score).toBeGreaterThanOrEqual(100);

    const prefixHits = searchSymbols(graph, "create");
    expect(prefixHits[0]?.symbol).toBe("createSession");

    const subHits = searchSymbols(graph, "Login");
    expect(subHits[0]?.symbol).toBe("handleLogin");
  });

  test("symbolBlastRadius walks direct and transitive importers", () => {
    const radius = symbolBlastRadius(graph, "verifyToken", 3);
    expect(radius.definePaths).toEqual(["src/auth.ts"]);
    expect(radius.directImporters).toEqual(["src/cli.ts", "src/session.ts"]);
    expect(radius.transitiveFiles).toEqual(["src/routes.ts"]);
    expect(radius.totalFiles).toBe(3);
  });
});

describe("Wave 3B: Jujutsu read-only tools (jj_status, jj_diff, jj_log)", () => {
  test("registered as deferred tools discoverable via tool_search", () => {
    expect(getTool("jj_status")).toBe(jjStatusTool);
    expect(getTool("jj_diff")).toBe(jjDiffTool);
    expect(getTool("jj_log")).toBe(jjLogTool);
    const candidates = deferredSearchCandidates().map((c) => c.name);
    expect(candidates).toContain("jj_status");
    expect(candidates).toContain("jj_diff");
    expect(candidates).toContain("jj_log");
  });

  test("rejects flag-like revsets and workspace escapes fail-closed", async () => {
    const ctx = makeCtx();
    const badRev = await jjDiffTool.execute({ revision: "--exec=evil" }, ctx);
    expect(badRev.ok).toBe(false);
    expect(badRev.error).toContain("revision");

    const badPath = await jjDiffTool.execute({ path: "../../etc/passwd" }, ctx);
    expect(badPath.ok).toBe(false);
    expect(badPath.error).toContain("workspace");

    const badLogRev = await jjLogTool.execute({ revisions: "-r" }, ctx);
    expect(badLogRev.ok).toBe(false);

    const ac = new AbortController();
    ac.abort();
    const aborted = await jjStatusTool.execute({}, makeCtx({ signal: ac.signal }));
    expect(aborted.ok).toBe(false);
    expect(aborted.error).toBe("aborted");
  });
});

describe("Wave 3C: Hunk attribution & agent-only accept (Codex git-attribution)", () => {
  const diffA = "@@ -1,2 +1,2 @@\n-old\n+new\n";
  const diffB = "@@ -10,2 +10,2 @@\n-foo\n+bar\n";

  test("attributes agent, external, and mixed hunks and renders badges", () => {
    const hunks = [
      ...parseDiffHunks(diffA, "src/agent.ts"),
      ...parseDiffHunks(diffB, "src/human.ts"),
      ...parseDiffHunks(diffA, "src/both.ts"),
    ];
    const attributed = attributeHunksFromPaths(
      hunks,
      ["src/agent.ts", "src/both.ts"],
      ["src/human.ts", "src/both.ts"],
    );
    expect(attributed.map((h) => h.source)).toEqual(["agent", "external", "mixed"]);
    expect(filterHunksBySource(attributed, "agent")).toHaveLength(1);
    expect(filterHunksBySource(attributed, "mixed")).toHaveLength(1);

    const rendered = renderHunkReview(attributed, 0);
    expect(rendered).toContain("[agent]");
    expect(rendered).toContain("[ext]");
    expect(rendered).toContain("[mix]");

    const accepted = acceptAgentHunksOnly(attributed);
    const outcome = applyHunkDecisions(accepted);
    expect(outcome.selection).toBe("src/agent.ts:1");
    expect(outcome.pending).toBe(2);
  });
});
