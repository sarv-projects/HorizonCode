/**
 * pty-daemon-client.ts — TypeScript client bridge for `hz-pty-daemon`
 * (`docs/design/pty-daemon.md` Phase P4).
 *
 * Reads `<state-dir>/pty-daemon.json` + `<state-dir>/pty-daemon.secret`,
 * connects over Unix domain socket or Windows named pipe (`\\.\pipe\...`),
 * speaks the secret-first newline JSON RPC protocol, and surfaces explicit
 * `daemon` + `reattached: true` metadata for restart-surviving `shell_session`
 * cursor replay.
 */

import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

export type PtyDaemonMeta = {
  pid: number;
  startToken: string;
  socketPath: string;
  bootId?: string;
  backend?: string;
};

export type PtyDaemonSessionRecord = {
  id: string;
  workspaceRoot?: string;
  pid?: number;
  backend?: string;
  cols?: number;
  rows?: number;
  startedAtMs?: number;
  exitedAtMs?: number | null;
  exitCode?: number | null;
  headOffset?: number;
  truncated?: boolean;
};

export type PtyDaemonReattachRead = {
  daemon: true;
  reattached: true;
  sessionId: string;
  backend?: string;
  afterOffset: number;
  nextOffset: number;
  data: string;
  truncated: boolean;
  exited: boolean;
  exitCode?: number | null;
};

/** Read daemon metadata + secret from `<stateDir>/pty-daemon.{json,secret}`. */
export function loadPtyDaemonEndpoint(stateDir: string): { meta: PtyDaemonMeta; secret: string } | null {
  const metaPath = path.join(stateDir, "pty-daemon.json");
  const secretPath = path.join(stateDir, "pty-daemon.secret");
  if (!existsSync(metaPath) || !existsSync(secretPath)) return null;
  try {
    const rawMeta = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<PtyDaemonMeta>;
    const secret = readFileSync(secretPath, "utf8").trim();
    if (
      typeof rawMeta.socketPath !== "string" ||
      rawMeta.socketPath.trim() === "" ||
      typeof rawMeta.startToken !== "string" ||
      secret === ""
    ) {
      return null;
    }
    return {
      meta: {
        pid: typeof rawMeta.pid === "number" ? rawMeta.pid : 0,
        startToken: rawMeta.startToken,
        socketPath: rawMeta.socketPath,
        bootId: rawMeta.bootId,
        backend: rawMeta.backend,
      },
      secret,
    };
  } catch {
    return null;
  }
}

/** Build the secret-first newline-JSON RPC wire frame for `hz-pty-daemon`. */
export function formatPtyDaemonRequest(
  secret: string,
  method: string,
  params: Record<string, unknown> = {},
  id = 1,
): string {
  return JSON.stringify({ secret, id, method, params }) + "\n";
}

const MAX_PTY_DAEMON_RESPONSE_BYTES = 16 * 1024 * 1024;

/** Send one newline-JSON RPC request to a running `hz-pty-daemon` endpoint. */
export async function callPtyDaemonRpc<T = Record<string, unknown>>(
  socketPath: string,
  secret: string,
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = 5_000,
): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    let receivedBytes = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners("data");
      socket.destroy();
      reject(new Error(`pty-daemon RPC timeout (${method})`));
    }, timeoutMs);
    timer.unref?.();

    const finish = (err: Error | null, val?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners("data");
      if (err) {
        socket.destroy();
        reject(err);
      } else {
        socket.end();
        resolve(val as T);
      }
    };

    socket.once("error", (err) => finish(err));
    socket.once("connect", () => {
      socket.write(formatPtyDaemonRequest(secret, method, params));
    });
    socket.on("data", (chunk: Buffer) => {
      receivedBytes += chunk.byteLength;
      if (receivedBytes > MAX_PTY_DAEMON_RESPONSE_BYTES) {
        finish(new Error(`pty-daemon response exceeded ${MAX_PTY_DAEMON_RESPONSE_BYTES} bytes (${method})`));
        return;
      }
      buffer += decoder.write(chunk);
      const nl = buffer.indexOf("\n");
      if (nl === -1) return;
      const line = buffer.slice(0, nl).trim();
      try {
        const parsed = JSON.parse(line) as { ok?: boolean; result?: T; error?: string };
        if (parsed.ok === false || typeof parsed.error === "string") {
          finish(new Error(parsed.error ?? `pty-daemon error on ${method}`));
          return;
        }
        finish(null, (parsed.result ?? parsed) as T);
      } catch (e) {
        finish(e instanceof Error ? e : new Error(String(e)));
      }
    });
    socket.once("close", () => {
      if (!settled) finish(new Error(`pty-daemon closed connection before response (${method})`));
    });
  });
}

/**
 * Reattach to an existing `hz-pty-daemon` session and replay bytes past `afterOffset`,
 * stamping `{ daemon: true, reattached: true }` per `docs/design/pty-daemon.md` P4.
 */
export async function reattachPtyDaemonSession(opts: {
  stateDir: string;
  sessionId: string;
  afterOffset?: number;
  timeoutMs?: number;
}): Promise<PtyDaemonReattachRead | null> {
  const endpoint = loadPtyDaemonEndpoint(opts.stateDir);
  if (!endpoint) return null;
  const afterOffset = Math.max(0, opts.afterOffset ?? 0);
  const res = await callPtyDaemonRpc<{
    data?: string;
    dataBase64?: string;
    nextOffset?: number;
    truncated?: boolean;
    exited?: boolean;
    exitCode?: number | null;
    backend?: string;
  }>(
    endpoint.meta.socketPath,
    endpoint.secret,
    "session.read",
    { sessionId: opts.sessionId, afterOffset },
    opts.timeoutMs,
  );
  const decoded =
    typeof res.dataBase64 === "string"
      ? Buffer.from(res.dataBase64, "base64").toString("utf8")
      : typeof res.data === "string"
        ? res.data
        : "";
  return {
    daemon: true,
    reattached: true,
    sessionId: opts.sessionId,
    backend: res.backend ?? endpoint.meta.backend,
    afterOffset,
    nextOffset: typeof res.nextOffset === "number" ? res.nextOffset : afterOffset + Buffer.byteLength(decoded),
    data: decoded,
    truncated: Boolean(res.truncated),
    exited: Boolean(res.exited),
    exitCode: res.exitCode ?? null,
  };
}
