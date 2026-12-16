import { describe, expect, test } from "bun:test";
import {
  MCP_COLD_START_MAX_RETRIES,
  MCP_SAVED_TTL_MS,
  McpResilienceCache,
  isSavedMcpListingFresh,
  nextMcpColdStartRetry,
  nextMcpDropRetry,
  savedMcpToolsKey,
} from "../../src/core/mcp/resilience";
import {
  CODEMODE_OUTPUT_SCHEMAS,
  CODEMODE_REPL_EMPTY_NOTICE,
  createCodemodeCatalogSnapshot,
  eraseTypeScriptForCodemode,
} from "../../src/tools/codemode-stubs";
import type { ToolSpec } from "../../src/contracts";

describe("Wave 2A: MCP resilience & backoff cache (opencode mcp/resilience.ts)", () => {
  test("drop retry backs off 1s -> 10s cap", () => {
    const t0 = 1_000_000;
    const s1 = nextMcpDropRetry(undefined, t0);
    expect(s1).toEqual({ failures: 1, retryAt: t0 + 1_000 });
    const s2 = nextMcpDropRetry(s1, t0);
    expect(s2).toEqual({ failures: 2, retryAt: t0 + 2_000 });
    const s3 = nextMcpDropRetry(s2, t0);
    expect(s3).toEqual({ failures: 3, retryAt: t0 + 4_000 });
    const s4 = nextMcpDropRetry(s3, t0);
    expect(s4).toEqual({ failures: 4, retryAt: t0 + 8_000 });
    const s5 = nextMcpDropRetry(s4, t0);
    expect(s5).toEqual({ failures: 5, retryAt: t0 + 10_000 });
  });

  test("cold-start retry backs off 4x up to max retries", () => {
    const t0 = 1_000_000;
    let state = nextMcpColdStartRetry(undefined, t0);
    expect(state).toEqual({ failures: 1, retryAt: t0 + 2_000 });
    state = nextMcpColdStartRetry(state, t0);
    expect(state).toEqual({ failures: 2, retryAt: t0 + 8_000 });
    for (let i = 3; i <= MCP_COLD_START_MAX_RETRIES; i++) {
      state = nextMcpColdStartRetry(state, t0);
      expect(state?.failures).toBe(i);
    }
    expect(nextMcpColdStartRetry(state, t0)).toBeUndefined();
  });

  test("savedMcpToolsKey is canonical across header order and changes on config diff", () => {
    const k1 = savedMcpToolsKey({
      type: "remote",
      url: "https://mcp.example",
      headers: { a: "1", b: "2" },
    });
    const k2 = savedMcpToolsKey({
      type: "remote",
      url: "https://mcp.example",
      headers: { b: "2", a: "1" },
    });
    const k3 = savedMcpToolsKey({
      type: "remote",
      url: "https://mcp.example",
      headers: { a: "1", b: "3" },
    });
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
  });

  test("McpResilienceCache enforces 30-day TTL and retry gating", () => {
    const now = 1_700_000_000_000;
    const cache = new McpResilienceCache();
    const key = savedMcpToolsKey({ type: "local", command: ["mcp-fs"] });
    cache.setListing(key, {
      updated: now,
      tools: [{ name: "list", inputSchema: { type: "object" } }],
    });

    expect(isSavedMcpListingFresh({ updated: now, tools: [] }, now + 1000)).toBe(true);
    expect(isSavedMcpListingFresh({ updated: now, tools: [] }, now + MCP_SAVED_TTL_MS + 1)).toBe(false);

    expect(cache.getListing(key, now + 60_000)?.tools[0]?.name).toBe("list");
    expect(cache.getListing(key, now + MCP_SAVED_TTL_MS + 1)).toBeUndefined();

    const retry = cache.recordFailure("srv1", "drop", now);
    expect(retry?.failures).toBe(1);
    expect(cache.canRetryNow("srv1", now + 500)).toBe(false);
    expect(cache.canRetryNow("srv1", now + 1_000)).toBe(true);
    cache.recordSuccess("srv1");
    expect(cache.canRetryNow("srv1", now)).toBe(true);
  });
});

describe("Wave 2B: Code Mode typed stubs, TS erasure & catalog admission", () => {
  test("includes output schemas for code-intel, git, and jj tools", () => {
    for (const name of [
      "repo_map",
      "code_navigate",
      "ast_search",
      "lsp",
      "git_status",
      "git_diff",
      "git_log",
      "git_blame",
      "jj_status",
      "jj_diff",
      "jj_log",
    ]) {
      expect(CODEMODE_OUTPUT_SCHEMAS[name]).toBeDefined();
      expect(CODEMODE_OUTPUT_SCHEMAS[name]?.required).toContain("ok");
    }
    expect(CODEMODE_REPL_EMPTY_NOTICE).toContain("console.log");
  });

  test("eraseTypeScriptForCodemode strips TS annotations and interfaces into runnable JS", () => {
    const tsCode = `
interface Entry { id: number; name: string; }
const items: Entry[] = [{ id: 1, name: "alpha" as string }];
const total: number = items.reduce((acc: number, x: Entry) => acc + x.id, 0);
`;
    const js = eraseTypeScriptForCodemode(tsCode);
    expect(js).not.toContain("interface Entry");
    expect(js).not.toContain(": Entry[]");
    expect(js).toContain("items.reduce");
  });

  test("createCodemodeCatalogSnapshot builds canonical digest and diffs revisions", () => {
    const readSpec: ToolSpec = {
      name: "read",
      description: "Read file",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    };
    const jjSpec: ToolSpec = {
      name: "jj_status",
      description: "Jujutsu status",
      parameters: { type: "object", properties: {} },
    };

    const snap1 = createCodemodeCatalogSnapshot([readSpec], 1);
    const snap2 = createCodemodeCatalogSnapshot([jjSpec, readSpec], 2);
    const snap2Reordered = createCodemodeCatalogSnapshot([readSpec, jjSpec], 2);

    expect(snap2.digest).toBe(snap2Reordered.digest);
    expect(snap2.hasTool("jj_status")).toBe(true);
    expect(snap1.hasTool("jj_status")).toBe(false);

    const delta = snap2.diff(snap1);
    expect(delta.changed).toBe(true);
    expect(delta.added).toEqual(["jj_status"]);
    expect(delta.removed).toEqual([]);
  });
});
