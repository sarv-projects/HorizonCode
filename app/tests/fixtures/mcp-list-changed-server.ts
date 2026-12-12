/**
 * mcp-list-changed-server.ts — MCP stdio fixture that emits
 * `notifications/tools/list_changed` before answering tools/call.
 *
 * Used to prove kernel persist drain-on-RPC (**998**) surfaces `listChanged`
 * without treating the notification as the RPC response.
 */

import { createInterface } from "node:readline";

let generation = 0;

function write(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function toolsForGeneration(): unknown[] {
  const tools = [
    {
      name: "ping",
      description: `ping gen=${generation}`,
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
      annotations: { readOnlyHint: true },
    },
  ];
  if (generation > 0) {
    tools.push({
      name: "extra",
      description: `extra after list_changed gen=${generation}`,
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
    });
  }
  return tools;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return;
  }
  const id = msg.id;
  const method = typeof msg.method === "string" ? msg.method : "";
  if (method === "initialize") {
    write({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "hz-list-changed", version: "0.1.0" },
      },
    });
    return;
  }
  if (method === "notifications/initialized") return;
  if (method === "tools/list") {
    write({ jsonrpc: "2.0", id, result: { tools: toolsForGeneration() } });
    return;
  }
  if (method === "tools/call") {
    const params =
      msg.params !== null && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {};
    const name = typeof params.name === "string" ? params.name : "";
    const args =
      params.arguments !== null &&
      typeof params.arguments === "object" &&
      !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};
    // Emit list_changed *before* the matching response so a naive first-line
    // reader would wrongly treat the notification as the RPC result.
    generation += 1;
    write({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    if (name === "ping") {
      write({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: typeof args.text === "string" ? args.text : "pong",
            },
          ],
          isError: false,
        },
      });
      return;
    }
    write({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `unknown tool: ${name}` },
    });
  }
});
