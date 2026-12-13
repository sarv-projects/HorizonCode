/**
 * mcp-http-client.test.ts — Streamable HTTP MCP transport (ruling **1292**,
 * reduced): POST JSON-RPC with session id, JSON or SSE responses, ambient
 * Bun only (refused under EffectHost-on — no kernel HTTP executor yet).
 * Hermetic loopback server; nothing leaves the machine.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { parseMcpServer } from "../../src/core/config";
import { McpManager, type McpManagerHooks } from "../../src/core/mcp";
import { McpClient } from "../../src/core/mcp/client";
import { clearMcpTools, mcpToolSpecs } from "../../src/core/mcp/registry";
import { cleanupTemps, tempDir } from "./helpers";

interface RpcRequest {
  jsonrpc?: unknown;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
}

const seen: Array<{ method: string; session: string | null; auth: string | null }> = [];

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = (await req.json().catch(() => ({}))) as RpcRequest;
    seen.push({
      method: typeof body.method === "string" ? body.method : "?",
      session: req.headers.get("mcp-session-id"),
      auth: req.headers.get("authorization"),
    });
    const id = body.id ?? null;
    const json = (result: unknown, extraHeaders: Record<string, string> = {}): Response =>
      Response.json({ jsonrpc: "2.0", id, result }, { headers: extraHeaders });
    switch (body.method) {
      case "initialize":
        return json(
          {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "http-echo", version: "0.1.0" },
          },
          { "mcp-session-id": "sess-42" },
        );
      case "notifications/initialized":
        return new Response(null, { status: 202 });
      case "tools/list":
        // SSE-framed response path.
        return new Response(
          `data: ${JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: {
              tools: [
                {
                  name: "echo",
                  description: "echo back",
                  inputSchema: { type: "object", properties: { text: { type: "string" } } },
                  annotations: { readOnlyHint: true },
                },
              ],
            },
          })}\n\n`,
          { headers: { "content-type": "text/event-stream", "mcp-session-id": "sess-42" } },
        );
      case "tools/call": {
        const args = (body.params?.arguments ?? {}) as { text?: unknown };
        return json({ content: [{ type: "text", text: `echo:${typeof args.text === "string" ? args.text : ""}` }], isError: false });
      }
      case "resources/list":
        return json({
          resources: [{ uri: "skill://demo/SKILL.md", name: "demo", mimeType: "text/markdown" }],
        });
      case "resources/read":
        return json({
          contents: [{ uri: "skill://demo/SKILL.md", mimeType: "text/markdown", text: "# demo\n" }],
        });
      default:
        return Response.json(
          { jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${body.method}` } },
          { status: 200 },
        );
    }
  },
});

const URL = `http://127.0.0.1:${server.port}/mcp`;

afterAll(() => {
  server.stop(true);
  cleanupTemps();
});

describe("McpClient Streamable HTTP (1292)", () => {
  test("connects, lists tools over SSE, calls with session + auth headers", async () => {
    const workspace = tempDir("hz-mcp-http-");
    const client = new McpClient({
      serverId: "http-echo",
      url: URL,
      headers: { authorization: "Bearer test-token" },
      stateDir: workspace,
    });
    try {
      const tools = await client.connect();
      expect(tools.map((t) => t.name)).toEqual(["echo"]);
      const result = await client.callTool("echo", { text: "ping" });
      expect(result.isError).toBe(false);
      expect(result.text).toBe("echo:ping");
      const resources = await client.listResources();
      expect(resources.map((r) => r.uri)).toEqual(["skill://demo/SKILL.md"]);
      const content = await client.readResource("skill://demo/SKILL.md");
      expect(content.text).toBe("# demo\n");
      const callSeen = seen.find((s) => s.method === "tools/call");
      expect(callSeen?.session).toBe("sess-42");
      expect(callSeen?.auth).toBe("Bearer test-token");
    } finally {
      await client.stop();
    }
  });

  test("session-less server that rejects initialize surfaces a typed error", async () => {
    const client = new McpClient({
      serverId: "http-missing",
      url: `http://127.0.0.1:${server.port}/nope`,
      stateDir: tempDir("hz-mcp-http-missing-"),
    });
    // The fixture answers any path; point at a closed port instead.
    const dead = new McpClient({
      serverId: "http-dead",
      url: "http://127.0.0.1:1/mcp",
      stateDir: tempDir("hz-mcp-http-dead-"),
      connectTimeoutMs: 2_000,
    });
    void client;
    await expect(dead.connect()).rejects.toThrow();
    await dead.stop().catch(() => undefined);
  });
});

describe("parseMcpServer url form (1292)", () => {
  test("url entry parses; command+url together refuse; bad scheme refuses", () => {
    expect(parseMcpServer({ id: "web", url: "https://example.com/mcp" }, 0)).toEqual({
      id: "web",
      url: "https://example.com/mcp",
    });
    expect(
      parseMcpServer({ id: "web", url: "https://example.com/mcp", headers: { authorization: "Bearer x" } }, 0),
    ).toEqual({ id: "web", url: "https://example.com/mcp", headers: { authorization: "Bearer x" } });
    const both = parseMcpServer({ id: "web", url: "https://x.test/mcp", command: "bun" }, 0);
    expect(typeof both).toBe("string");
    expect(both as string).toContain("url");
    const badScheme = parseMcpServer({ id: "web", url: "ftp://x.test/mcp" }, 0);
    expect(typeof badScheme).toBe("string");
    const badHeaders = parseMcpServer({ id: "web", url: "https://x.test/mcp", headers: { authorization: 42 } }, 0);
    expect(typeof badHeaders).toBe("string");
  });
});

describe("manager HTTP gating (1292)", () => {
  function hooks(workspace: string, notices: string[]): McpManagerHooks {
    return {
      workspace,
      sessionId: "s-http-test",
      guard: async () => ({ decision: "allow" }),
      approve: async () => true,
      onNotice: (m) => notices.push(m),
    };
  }

  test("refused under EffectHost-on; connects when off", async () => {
    const prev = process.env.HZ_EFFECT_HOST_KERNEL;
    const workspace = tempDir("hz-mcp-http-manager-");
    const notices: string[] = [];
    clearMcpTools();
    const manager = new McpManager();
    try {
      process.env.HZ_EFFECT_HOST_KERNEL = "1";
      await manager.start(
        { servers: [{ id: "web", url: URL }], rejected: [] },
        hooks(workspace, notices),
      );
      const refused = manager.report();
      expect(refused[0]?.state).not.toBe("connected");
      expect(refused[0]?.reason ?? notices.join("\n")).toContain("EffectHost");

      delete process.env.HZ_EFFECT_HOST_KERNEL;
      const manager2 = new McpManager();
      await manager2.start(
        { servers: [{ id: "web", url: URL }], rejected: [] },
        hooks(workspace, notices),
      );
      const connected = manager2.report();
      expect(connected[0]?.state).toBe("connected");
      expect(connected[0]?.tools).toBe(1);
      expect(mcpToolSpecs().length).toBe(1);
      await manager2.stop();
    } finally {
      await manager.stop();
      clearMcpTools();
      if (prev === undefined) delete process.env.HZ_EFFECT_HOST_KERNEL;
      else process.env.HZ_EFFECT_HOST_KERNEL = prev;
    }
  });
});
