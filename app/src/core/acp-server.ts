/**
 * acp-server.ts — Multi-client ACP v2 server (HTTP JSON-RPC + SSE fan-out +
 * stdio NDJSON transport) built on `AcpAgent`.
 *
 * Allows multiple IDE/CLI/web clients (Zed, VS Code, JetBrains, Neovim, local
 * tools) to share sessions, issue JSON-RPC requests (`POST /acp/rpc`), and
 * receive live `session/update` SSE streams (`GET /acp/events?sessionId=...`)
 * over loopback with constant-time bearer token authentication.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { AcpAgent, parseAcpLine, type AcpAgentOptions, type AcpSessionUpdateNotification } from "./acp-agent";
import { createLineFramer } from "./cancel-safe-line-reader";

export type AcpServerOptions = AcpAgentOptions & {
  host?: string;
  port?: number;
  authToken?: string;
};

export type RunningAcpServer = {
  agent: AcpAgent;
  url: string;
  port: number;
  authToken: string;
  subscriberCount: (sessionId?: string) => number;
  close: () => void;
};

type SseSubscriber = {
  sessionId: string | null; // null = wildcard (all sessions)
  send: (chunk: string) => void;
  close: () => void;
};

const MAX_ACP_RPC_BODY_BYTES = 16 * 1024 * 1024;

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function readBoundedBodyText(
  req: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false }> {
  const cl = req.headers.get("content-length");
  if (cl !== null) {
    const declared = Number(cl);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false };
    }
  }
  if (!req.body) return { ok: true, text: "" };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return { ok: true, text: Buffer.concat(chunks, total).toString("utf8") };
}

/**
 * Start a multi-client ACP v2 HTTP + SSE server on loopback (`127.0.0.1`).
 *
 * Endpoints:
 *   GET  /acp/health                    -> { ok: true, protocolVersion: 2, sessions }
 *   POST /acp/rpc                       -> JSON-RPC 2.0 request/response (Bearer auth)
 *   GET  /acp/events[?sessionId=<id>]   -> text/event-stream of `session/update` (Bearer auth)
 */
export function startAcpServer(opts: AcpServerOptions = {}): RunningAcpServer {
  const host = opts.host ?? "127.0.0.1";
  const requestedPort = opts.port ?? 0;
  const authToken =
    opts.authToken !== undefined && opts.authToken.trim() !== ""
      ? opts.authToken.trim()
      : randomBytes(24).toString("hex");
  const subscribers = new Set<SseSubscriber>();

  const broadcast = (notification: AcpSessionUpdateNotification) => {
    opts.onNotification?.(notification);
    const sid = notification.params.sessionId;
    const payload = `event: session/update\ndata: ${JSON.stringify(notification)}\n\n`;
    for (const sub of subscribers) {
      if (sub.sessionId === null || sub.sessionId === sid) {
        try {
          sub.send(payload);
        } catch {
          subscribers.delete(sub);
        }
      }
    }
  };

  const agent = new AcpAgent({
    ...opts,
    onNotification: broadcast,
  });

  const checkAuth = (req: Request): boolean => {
    const header = req.headers.get("authorization") ?? "";
    const bearer = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    return bearer !== "" && constantTimeTokenMatch(bearer, authToken);
  };

  const server = Bun.serve({
    hostname: host,
    port: requestedPort,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/acp/health" && req.method === "GET") {
        return Response.json({
          ok: true,
          protocolVersion: 2,
          sessions: agent.sessionIds().length,
          subscribers: subscribers.size,
        });
      }

      if (!checkAuth(req)) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }

      if (url.pathname === "/acp/rpc" && req.method === "POST") {
        const rawBody = await readBoundedBodyText(req, MAX_ACP_RPC_BODY_BYTES);
        if (!rawBody.ok) {
          return Response.json(
            { jsonrpc: "2.0", id: null, error: { code: -32600, message: "request body too large (max 16 MiB)" } },
            { status: 413 },
          );
        }
        let body: unknown;
        try {
          body = JSON.parse(rawBody.text);
        } catch {
          return Response.json(
            { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } },
            { status: 400 },
          );
        }
        let reply: unknown;
        try {
          reply = await agent.handleMessage(body);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const reqId =
            body !== null && typeof body === "object" && "id" in body
              ? ((body as { id?: unknown }).id ?? null)
              : null;
          return Response.json(
            { jsonrpc: "2.0", id: reqId, error: { code: -32603, message: `internal error: ${message}` } },
            { status: 500 },
          );
        }
        if (reply === null) {
          return new Response(null, { status: 204 });
        }
        return Response.json(reply);
      }

      if (url.pathname === "/acp/events" && req.method === "GET") {
        const sessionId = url.searchParams.get("sessionId");
        const encoder = new TextEncoder();
        let subRef: SseSubscriber | null = null;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const sub: SseSubscriber = {
              sessionId: sessionId && sessionId.trim() !== "" ? sessionId.trim() : null,
              send(chunk: string) {
                controller.enqueue(encoder.encode(chunk));
              },
              close() {
                try {
                  controller.close();
                } catch {
                  // already closed
                }
              },
            };
            subRef = sub;
            subscribers.add(sub);
            controller.enqueue(encoder.encode(`event: ready\ndata: ${JSON.stringify({ ok: true, sessionId: sub.sessionId })}\n\n`));
          },
          cancel() {
            if (subRef) subscribers.delete(subRef);
          },
        });

        return new Response(stream, {
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
            connection: "keep-alive",
          },
        });
      }

      return Response.json({ error: "not found" }, { status: 404 });
    },
  });

  return {
    agent,
    url: `http://${host}:${server.port}`,
    port: server.port ?? requestedPort,
    authToken,
    subscriberCount(sessionId?: string) {
      if (!sessionId) return subscribers.size;
      let count = 0;
      for (const s of subscribers) {
        if (s.sessionId === null || s.sessionId === sessionId) count++;
      }
      return count;
    },
    close() {
      for (const sub of subscribers) sub.close();
      subscribers.clear();
      server.stop(true);
    },
  };
}

/**
 * Serve ACP v2 over NDJSON stdio (single-client IDE hosts like Zed / Neovim).
 */
const MAX_ACP_STDIO_LINE_BYTES = 16 * 1024 * 1024;

export async function serveAcpStdio(
  agent: AcpAgent,
  input: AsyncIterable<string>,
  writeLine: (line: string) => void,
): Promise<void> {
  const framer = createLineFramer(MAX_ACP_STDIO_LINE_BYTES);
  for await (const rawChunk of input) {
    let lines: string[];
    try {
      lines = framer.feed(rawChunk.endsWith("\n") ? rawChunk : `${rawChunk}\n`);
    } catch {
      writeLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: `request line exceeded maximum size (${MAX_ACP_STDIO_LINE_BYTES} bytes)` },
        }),
      );
      continue;
    }
    for (const rawLine of lines) {
    let parsed: unknown | null;
    try {
      parsed = parseAcpLine(rawLine);
    } catch {
      writeLine(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }));
      continue;
    }
    if (parsed === null) continue;
    let reply: unknown;
    try {
      reply = await agent.handleMessage(parsed);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const reqId =
        parsed !== null && typeof parsed === "object" && "id" in parsed
          ? ((parsed as { id?: unknown }).id ?? null)
          : null;
      writeLine(
        JSON.stringify({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: `internal error: ${message}` } }),
      );
      continue;
    }
    if (reply !== null) {
      writeLine(JSON.stringify(reply));
    }
    }
  }
  framer.finish();
}
