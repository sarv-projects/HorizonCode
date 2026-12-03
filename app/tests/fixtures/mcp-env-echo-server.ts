/**
 * Minimal MCP stdio server that echoes HZ_MCP_MARK and process.cwd() —
 * used to prove kernel mcp.invoke forwards spec.env / spec.cwd (988).
 */

let buffer = "";

function write(message: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(message) + "\n");
}

process.stdin.on("data", (chunk: Buffer) => {
  buffer += chunk.toString("utf8");
  for (;;) {
    const index = buffer.indexOf("\n");
    if (index < 0) break;
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line === "") continue;
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      message = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const method = typeof message.method === "string" ? message.method : "";
    const id =
      typeof message.id === "number" || typeof message.id === "string" ? message.id : null;
    if (method === "initialize") {
      if (id !== null) {
        write({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            serverInfo: { name: "env-echo", version: "0.0.1" },
          },
        });
      }
      continue;
    }
    if (method === "notifications/initialized") continue;
    if (id === null) continue;
    if (method === "tools/call") {
      const mark = process.env.HZ_MCP_MARK ?? "";
      write({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `${mark}|${process.cwd()}` }],
          isError: false,
        },
      });
      continue;
    }
    write({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
  }
});

process.stdin.resume();
