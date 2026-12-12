/**
 * mcp-list-changed-resources-async-server.ts — MCP stdio fixture that emits
 * `notifications/resources/list_changed` on a timer after `initialized`.
 *
 * Used to prove kernel-listed Bun path (1132) advances sticky generation/method
 * without re-running tools/list.
 */

import { createInterface } from "node:readline";

let generation = 0;
let pushTimer: ReturnType<typeof setTimeout> | undefined;

function write(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function toolsForGeneration(): unknown[] {
  return [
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
}

function schedulePush(): void {
  if (pushTimer !== undefined) return;
  // Delay past kernel listOnly connect so drainOnly poll (not connect RPC) observes it.
  pushTimer = setTimeout(() => {
    generation += 1;
    write({ jsonrpc: "2.0", method: "notifications/resources/list_changed" });
  }, 250);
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
        capabilities: {
          tools: { listChanged: true },
          resources: { listChanged: true },
        },
        serverInfo: { name: "hz-list-changed-resources-async", version: "0.1.0" },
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
  if (method === "resources/list") {
    write({
      jsonrpc: "2.0",
      id,
      result: {
        resources: [
          {
            uri: `hz://lc-res/gen/${generation}`,
            name: `resource-gen-${generation}`,
          },
        ],
      },
    });
    return;
  }
  if (method === "tools/call") {
    const params = (msg.params ?? {}) as { name?: string; arguments?: { text?: string } };
    if (params.name === "ping") {
      write({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `pong:${params.arguments?.text ?? ""}` }],
        },
      });
      return;
    }
    write({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `unknown tool ${params.name ?? ""}` },
    });
    return;
  }
  if (id !== undefined) {
    write({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `unsupported method ${method}` },
    });
  }
});
