/**
 * mcp-list-changed-async-server.ts — MCP stdio fixture that emits
 * `notifications/tools/list_changed` on a timer after `initialized`, without
 * waiting for tools/call.
 *
 * Used to prove kernel drainOnly peek (**1074**) surfaces `listChanged` when
 * no RPC is in flight.
 */

import { createInterface } from "node:readline";

let generation = 0;
let pushTimer: ReturnType<typeof setTimeout> | undefined;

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
      description: `extra after async list_changed gen=${generation}`,
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
    });
  }
  return tools;
}

function schedulePush(): void {
  if (pushTimer !== undefined) return;
  pushTimer = setTimeout(() => {
    generation += 1;
    write({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  }, 40);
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
        serverInfo: { name: "hz-list-changed-async", version: "0.1.0" },
      },
    });
    return;
  }
  if (method === "notifications/initialized") {
    schedulePush();
    return;
  }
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
