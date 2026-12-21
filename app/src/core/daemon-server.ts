/**
 * daemon-server.ts — Unified Multi-Client HTTP/WS Agent Daemon (Waves 29 & 32)
 *
 * per HorizonCode's `packages/server/src/routes.ts` & `handlers/*` and
 * HorizonCode's `app-server-daemon`:
 *   - Loopback-only (`127.0.0.1`) HTTP + WebSocket server with constant-time Bearer auth.
 *   - Full multi-client surface: `/health`, `/config`, `/models`, `/sessions` (CRUD + rename),
 *     `/sessions/:id/messages`, `/vcs/status`, `/fs/list`, `/fs/read` (strict workspace containment
 *     + `.env` refusal), `/mcp`, `/skills`, `/usage`, `/worktrees`, `/permissions`, and `/ws`.
 */

import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isInstalledBinary, retainRunningImage } from "./retained-image";
import { safeGitEnv, safeGitExecArgs } from "./safe-git";
import { createSessionRunCoordinator } from "./session-run-coordinator";
import { CURATED_MODELS } from "../tui/interactive-model-picker";
import { readGitBranch } from "../tui/live";
import { currentAgentProfile } from "../tui/agent-config-modals";
import { currentReasoningEffort } from "../tui/variant-picker";

export interface DaemonMessage {
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly createdAt: string;
}

export interface DaemonSession {
  readonly id: string;
  title: string;
  workspace: string;
  readonly createdAt: string;
  readonly messages: DaemonMessage[];
}

export interface DaemonMcpServer {
  name: string;
  transport: string;
  enabled: boolean;
}

export interface DaemonPermissionRequest {
  readonly id: string;
  readonly sessionId: string;
  readonly action: string;
  readonly resource: string;
  status: "pending" | "allow" | "deny";
  readonly createdAt: string;
}

export interface DaemonServerOptions {
  /** Port to listen on (0 picks an ephemeral free port). */
  port?: number;
  /** Hostname (defaults to 127.0.0.1; loopback-only by default). */
  host?: string;
  /** Optional explicit bearer token; generated randomly (64-hex) when omitted. */
  token?: string;
  /** Version string advertised on `/health`. */
  version?: string;
  /** Default workspace path for newly created sessions and `/fs` / `/vcs` routes. */
  workspace?: string;
  /** Optional initial MCP server list. */
  mcpServers?: readonly DaemonMcpServer[];
  /** Optional handler to run a real model turn when a user posts a message. */
  onSend?: (session: DaemonSession, text: string) => Promise<string>;
}

export interface DaemonServerHandle {
  readonly url: string;
  readonly wsUrl: string;
  readonly port: number;
  readonly token: string;
  enqueuePermission(req: { sessionId: string; action: string; resource: string }): DaemonPermissionRequest;
  broadcast(event: Record<string, unknown>, sessionId?: string): void;
  stop(): void;
}

interface WsClientData {
  sessionId?: string;
}

const FS_SKIP_DIRS = new Set([".git", "node_modules", ".hz", ".hzcode"]);
const FS_MAX_READ_BYTES = 256 * 1024;
const MAX_JSON_BODY_BYTES = 1024 * 1024;

function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function safeDecodeUriComponent(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

async function readJsonBounded<T>(req: Request): Promise<{ ok: true; value: T } | { ok: false; status: number; error: string }> {
  const cl = Number(req.headers.get("content-length"));
  if (Number.isFinite(cl) && cl > MAX_JSON_BODY_BYTES) {
    return { ok: false, status: 413, error: "request body exceeds 1 MiB cap" };
  }
  let raw: string;
  if (req.body) {
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_JSON_BODY_BYTES) {
          await reader.cancel().catch(() => undefined);
          return { ok: false, status: 413, error: "request body exceeds 1 MiB cap" };
        }
        chunks.push(value);
      }
    } catch {
      return { ok: false, status: 400, error: "invalid request body" };
    }
    raw = Buffer.concat(chunks, total).toString("utf8");
  } else {
    raw = await req.text();
    if (Buffer.byteLength(raw, "utf8") > MAX_JSON_BODY_BYTES) {
      return { ok: false, status: 413, error: "request body exceeds 1 MiB cap" };
    }
  }
  if (raw.trim() === "") return { ok: true, value: {} as T };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: "json body must be an object" };
    }
    return { ok: true, value: parsed as T };
  } catch {
    return { ok: false, status: 400, error: "invalid json" };
  }
}

function isSkippedDirName(name: string): boolean {
  return FS_SKIP_DIRS.has(process.platform === "win32" ? name.toLowerCase() : name);
}

function hasSkippedDirSegment(workspaceRoot: string, resolvedTarget: string): boolean {
  const rootReal = resolveRealWithNonexistentLeaf(path.resolve(workspaceRoot)) ?? path.resolve(workspaceRoot);
  const rel = path.relative(rootReal, resolvedTarget);
  if (rel === "" || rel === ".") return false;
  return rel.split(path.sep).some((seg) => isSkippedDirName(seg));
}

function resolveRealWithNonexistentLeaf(p: string): string | null {
  try {
    if (fs.existsSync(p)) return fs.realpathSync(p);
    const missing: string[] = [];
    let cur = p;
    while (!fs.existsSync(cur)) {
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      missing.unshift(path.basename(cur));
      cur = parent;
    }
    const realParent = fs.realpathSync(cur);
    return path.join(realParent, ...missing);
  } catch {
    return null;
  }
}

function isSensitiveEnvName(p: string): boolean {
  const base = path.basename(p).toLowerCase();
  return base === ".env" || base.startsWith(".env.");
}

function isContainedInRoot(root: string, target: string, platform: NodeJS.Platform = process.platform): boolean {
  const cmpRoot = platform === "win32" ? root.toLowerCase() : root;
  const cmpTarget = platform === "win32" ? target.toLowerCase() : target;
  if (cmpTarget === cmpRoot) return true;
  const prefix = cmpRoot.endsWith(path.sep) ? cmpRoot : cmpRoot + path.sep;
  return cmpTarget.startsWith(prefix);
}

export function resolveContainedPath(workspaceRoot: string, rel: string): string | null {
  const root = path.resolve(workspaceRoot);
  const target = path.resolve(root, rel || ".");
  if (!isContainedInRoot(root, target)) return null;
  if (isSensitiveEnvName(target)) return null;
  const rootReal = resolveRealWithNonexistentLeaf(root);
  const targetReal = resolveRealWithNonexistentLeaf(target);
  if (!rootReal || !targetReal) return null;
  if (!isContainedInRoot(rootReal, targetReal)) return null;
  if (isSensitiveEnvName(targetReal)) return null;
  return targetReal;
}

function listWorkspaceSkills(workspaceRoot: string): Array<{ name: string; path: string }> {
  const out: Array<{ name: string; path: string }> = [];
  for (const dirRel of [".hz/skills", "skills"]) {
    const dir = path.join(workspaceRoot, dirRel);
    if (!fs.existsSync(dir)) continue;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          const skillMd = path.join(dir, entry.name, "SKILL.md");
          if (fs.existsSync(skillMd)) {
            out.push({ name: entry.name, path: path.relative(workspaceRoot, skillMd).replace(/\\/g, "/") });
          }
        } else if (entry.name.endsWith(".md")) {
          out.push({
            name: entry.name.replace(/\.md$/i, ""),
            path: path.relative(workspaceRoot, path.join(dir, entry.name)).replace(/\\/g, "/"),
          });
        }
      }
    } catch {
      /* unreadable skills dir */
    }
  }
  return out;
}

export function startDaemonServer(opts: DaemonServerOptions = {}): DaemonServerHandle {
  const host = opts.host ?? "127.0.0.1";
  const token = opts.token && opts.token.trim() !== "" ? opts.token.trim() : crypto.randomBytes(32).toString("hex");
  const version = opts.version ?? "0.1.0";
  const defaultWorkspace = path.resolve(opts.workspace ?? process.cwd());

  const sessions = new Map<string, DaemonSession>();
  const mcpServers = new Map<string, DaemonMcpServer>(
    (opts.mcpServers ?? []).map((s) => [s.name, { ...s }]),
  );
  const permissions = new Map<string, DaemonPermissionRequest>();
  const sockets = new Set<{ send(data: string): unknown; data?: WsClientData }>();
  let totalMessages = 0;

  interface PendingSend {
    readonly session: DaemonSession;
    readonly text: string;
    readonly resolve: (reply: string) => void;
    readonly reject: (err: Error) => void;
  }
  const pendingSends = new Map<string, PendingSend[]>();
  const rejectQueuedSends = (sessionId: string, reason: string): void => {
    const queued = pendingSends.get(sessionId);
    if (!queued) return;
    pendingSends.delete(sessionId);
    for (const item of queued) item.reject(new Error(reason));
  };
  const runCoordinator = createSessionRunCoordinator<string, string>({
    async drain(sessionId, { signal }) {
      const queue = pendingSends.get(sessionId);
      if (!queue || queue.length === 0) return;
      while (queue.length > 0) {
        const item = queue.shift()!;
        if (signal.aborted || !sessions.has(sessionId)) {
          item.reject(new Error("session interrupted"));
          continue;
        }
        if (!opts.onSend) {
          item.resolve("");
          continue;
        }
        try {
          const reply = await opts.onSend(item.session, item.text);
          if (signal.aborted || !sessions.has(sessionId)) {
            item.reject(new Error("session interrupted"));
          } else {
            item.resolve(reply);
          }
        } catch (err) {
          item.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
      if (pendingSends.get(sessionId)?.length === 0) {
        pendingSends.delete(sessionId);
      }
    },
  });

  const isAuthorized = (req: Request, url: URL): boolean => {
    const hdr = req.headers.get("authorization") ?? "";
    if (hdr.startsWith("Bearer ")) {
      const presented = hdr.slice(7).trim();
      if (timingSafeEqualStr(presented, token)) return true;
    }
    // Reject ?token= query-string auth on HTTP endpoints; only allow it on the
    // /ws WebSocket upgrade handshake where browser WebSocket APIs cannot set
    // custom Authorization headers (preserves daemon-server-wave29 WS contract).
    const isWsUpgrade =
      url.pathname === "/ws" && (req.headers.get("upgrade") ?? "").toLowerCase() === "websocket";
    if (isWsUpgrade) {
      const qTok = url.searchParams.get("token");
      if (typeof qTok === "string" && qTok !== "" && timingSafeEqualStr(qTok, token)) {
        return true;
      }
    }
    return false;
  };

  const broadcast = (event: Record<string, unknown>, sessionId?: string): void => {
    const payload = JSON.stringify({ ...event, ...(sessionId ? { sessionId } : {}), ts: new Date().toISOString() });
    for (const ws of sockets) {
      if (sessionId && ws.data?.sessionId && ws.data.sessionId !== sessionId) continue;
      try {
        ws.send(payload);
      } catch {
        sockets.delete(ws);
      }
    }
  };

  const enqueuePermission = (input: { sessionId: string; action: string; resource: string }): DaemonPermissionRequest => {
    const req: DaemonPermissionRequest = {
      id: `perm_${crypto.randomBytes(6).toString("hex")}`,
      sessionId: input.sessionId,
      action: input.action,
      resource: input.resource,
      status: "pending",
      createdAt: new Date().toISOString(),
    };
    permissions.set(req.id, req);
    broadcast({ type: "permission.requested", permission: req }, input.sessionId);
    return req;
  };

  const server = Bun.serve<WsClientData>({
    hostname: host,
    port: opts.port ?? 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      const pathname = url.pathname;

      // Public liveness probe
      if (req.method === "GET" && pathname === "/health") {
        return jsonResponse({
          ok: true,
          mode: "daemon",
          version,
          sessionCount: sessions.size,
        });
      }

      if (!isAuthorized(req, url)) {
        return jsonResponse({ error: "unauthorized" }, 401);
      }

      // WebSocket upgrade for live multi-client event stream
      if (pathname === "/ws") {
        const sessionId = url.searchParams.get("sessionId") ?? undefined;
        if (srv.upgrade(req, { data: { sessionId } })) {
          return undefined as unknown as Response;
        }
        return jsonResponse({ error: "websocket upgrade failed" }, 400);
      }

      // GET /config
      if (req.method === "GET" && pathname === "/config") {
        return jsonResponse({
          version,
          workspace: defaultWorkspace,
          agentProfile: currentAgentProfile(),
          effort: currentReasoningEffort(),
          sessionCount: sessions.size,
          mcpCount: mcpServers.size,
        });
      }

      // GET /models
      if (req.method === "GET" && pathname === "/models") {
        return jsonResponse({
          models: CURATED_MODELS.map((m) => ({
            id: m.id,
            name: m.name,
            provider: m.provider,
            providerName: m.providerName,
            supportsThinking: Boolean(m.supportsThinking),
          })),
        });
      }

      // GET /vcs/status
      if (req.method === "GET" && pathname === "/vcs/status") {
        const branch = readGitBranch(defaultWorkspace) ?? null;
        const res = spawnSync("git", [...safeGitExecArgs(), "status", "--porcelain"], {
          cwd: defaultWorkspace,
          env: safeGitEnv(),
          encoding: "utf8",
          timeout: 3000,
        });
        const files =
          res.status === 0
            ? String(res.stdout ?? "")
                .split(/\r?\n/)
                .filter((l) => l.trim() !== "")
                .slice(0, 200)
            : [];
        return jsonResponse({ branch, dirty: files.length > 0, files });
      }

      // GET /worktrees
      if (req.method === "GET" && pathname === "/worktrees") {
        const res = spawnSync("git", [...safeGitExecArgs(), "worktree", "list", "--porcelain"], {
          cwd: defaultWorkspace,
          env: safeGitEnv(),
          encoding: "utf8",
          timeout: 3000,
        });
        const worktrees: Array<{ path: string; branch?: string }> = [];
        if (res.status === 0) {
          let cur: { path: string; branch?: string } | undefined;
          for (const line of String(res.stdout ?? "").split(/\r?\n/)) {
            if (line.startsWith("worktree ")) {
              if (cur) worktrees.push(cur);
              cur = { path: line.slice(9).trim() };
            } else if (line.startsWith("branch ") && cur) {
              cur.branch = line.slice(7).trim().replace(/^refs\/heads\//, "");
            }
          }
          if (cur) worktrees.push(cur);
        }
        return jsonResponse({ worktrees });
      }

      // GET /fs/list?path=<rel>
      if (req.method === "GET" && pathname === "/fs/list") {
        const rel = url.searchParams.get("path") ?? ".";
        const target = resolveContainedPath(defaultWorkspace, rel);
        if (!target || hasSkippedDirSegment(defaultWorkspace, target)) {
          return jsonResponse({ error: "path outside workspace or restricted" }, 403);
        }
        try {
          const entries = fs
            .readdirSync(target, { withFileTypes: true })
            .filter((e) => !(e.isDirectory() && isSkippedDirName(e.name)) && !isSensitiveEnvName(e.name))
            .slice(0, 200)
            .map((e) => ({ name: e.name, type: e.isDirectory() ? "dir" : "file" }));
          return jsonResponse({ path: rel, entries });
        } catch {
          return jsonResponse({ error: "not found" }, 404);
        }
      }

      // GET /fs/read?path=<rel>
      if (req.method === "GET" && pathname === "/fs/read") {
        const rel = url.searchParams.get("path") ?? "";
        if (rel.trim() === "") return jsonResponse({ error: "path is required" }, 400);
        const target = resolveContainedPath(defaultWorkspace, rel);
        if (!target || hasSkippedDirSegment(defaultWorkspace, target)) {
          return jsonResponse({ error: "path outside workspace or restricted" }, 403);
        }
        try {
          const stat = fs.statSync(target);
          if (!stat.isFile()) return jsonResponse({ error: "not a file" }, 400);
          if (stat.size > FS_MAX_READ_BYTES) return jsonResponse({ error: "file exceeds 256 KiB cap" }, 413);
          const content = fs.readFileSync(target, "utf8");
          return jsonResponse({ path: rel, size: stat.size, content });
        } catch {
          return jsonResponse({ error: "not found" }, 404);
        }
      }

      // GET /mcp & POST /mcp/:name/toggle
      if (req.method === "GET" && pathname === "/mcp") {
        return jsonResponse({ servers: Array.from(mcpServers.values()) });
      }
      const mcpToggleMatch = /^\/mcp\/([^/]+)\/toggle$/.exec(pathname);
      if (req.method === "POST" && mcpToggleMatch) {
        const name = safeDecodeUriComponent(mcpToggleMatch[1]!);
        if (name === null) return jsonResponse({ error: "invalid path encoding" }, 400);
        const srvObj = mcpServers.get(name);
        if (!srvObj) return jsonResponse({ error: "mcp server not found" }, 404);
        srvObj.enabled = !srvObj.enabled;
        broadcast({ type: "mcp.updated", server: srvObj });
        return jsonResponse({ server: srvObj });
      }

      // GET /skills
      if (req.method === "GET" && pathname === "/skills") {
        return jsonResponse({ skills: listWorkspaceSkills(defaultWorkspace) });
      }

      // GET /usage
      if (req.method === "GET" && pathname === "/usage") {
        return jsonResponse({
          sessionCount: sessions.size,
          totalMessages,
          pendingPermissions: Array.from(permissions.values()).filter((p) => p.status === "pending").length,
        });
      }

      // GET /permissions & POST /permissions/:id/respond
      if (req.method === "GET" && pathname === "/permissions") {
        return jsonResponse({ permissions: Array.from(permissions.values()) });
      }
      const permMatch = /^\/permissions\/([^/]+)\/respond$/.exec(pathname);
      if (req.method === "POST" && permMatch) {
        const id = safeDecodeUriComponent(permMatch[1]!);
        if (id === null) return jsonResponse({ error: "invalid path encoding" }, 400);
        const entry = permissions.get(id);
        if (!entry) return jsonResponse({ error: "permission request not found" }, 404);
        const parsed = await readJsonBounded<{ decision?: string }>(req);
        if ("error" in parsed) return jsonResponse({ error: parsed.error }, parsed.status);
        const body = parsed.value;
        if (body.decision !== "allow" && body.decision !== "deny") {
          return jsonResponse({ error: "decision must be 'allow' or 'deny'" }, 400);
        }
        entry.status = body.decision;
        broadcast({ type: "permission.resolved", permission: entry }, entry.sessionId);
        return jsonResponse({ permission: entry });
      }

      // GET /sessions
      if (req.method === "GET" && pathname === "/sessions") {
        const list = Array.from(sessions.values()).map((s) => ({
          id: s.id,
          title: s.title,
          workspace: s.workspace,
          createdAt: s.createdAt,
          messageCount: s.messages.length,
        }));
        return jsonResponse({ sessions: list });
      }

      // POST /sessions
      if (req.method === "POST" && pathname === "/sessions") {
        const parsed = await readJsonBounded<{ title?: string; workspace?: string }>(req);
        if ("error" in parsed) return jsonResponse({ error: parsed.error }, parsed.status);
        const body = parsed.value;
        let sessionWorkspace = defaultWorkspace;
        if (typeof body.workspace === "string" && body.workspace.trim() !== "") {
          const contained = resolveContainedPath(defaultWorkspace, body.workspace.trim());
          if (!contained) {
            return jsonResponse({ error: "workspace outside allowed daemon root" }, 403);
          }
          sessionWorkspace = contained;
        }
        const id = `sess_${crypto.randomBytes(6).toString("hex")}`;
        const rawTitle = typeof body.title === "string" ? body.title : "Untitled session";
        const session: DaemonSession = {
          id,
          title: rawTitle.trim().slice(0, 120) || "Untitled session",
          workspace: sessionWorkspace,
          createdAt: new Date().toISOString(),
          messages: [],
        };
        sessions.set(id, session);
        broadcast({ type: "session.created", session: { id: session.id, title: session.title } }, id);
        return jsonResponse({ session }, 201);
      }

      // /sessions/:id (GET, PATCH rename, DELETE) and /sessions/:id/messages (POST)
      const sessMatch = /^\/sessions\/([^/]+)(\/messages)?$/.exec(pathname);
      if (sessMatch) {
        const id = safeDecodeUriComponent(sessMatch[1]!);
        if (id === null) return jsonResponse({ error: "invalid path encoding" }, 400);
        const isMessages = sessMatch[2] === "/messages";
        const session = sessions.get(id);
        if (!session) return jsonResponse({ error: "session not found" }, 404);

        if (!isMessages && req.method === "GET") {
          return jsonResponse({ session });
        }

        if (!isMessages && req.method === "PATCH") {
          const parsed = await readJsonBounded<{ title?: string }>(req);
          if ("error" in parsed) return jsonResponse({ error: parsed.error }, parsed.status);
          const body = parsed.value;
          const nextTitle = typeof body.title === "string" ? body.title.trim().slice(0, 120) : "";
          if (nextTitle === "") return jsonResponse({ error: "title is required" }, 400);
          session.title = nextTitle;
          broadcast({ type: "session.renamed", id, title: nextTitle }, id);
          return jsonResponse({ session });
        }

        if (!isMessages && req.method === "DELETE") {
          sessions.delete(id);
          runCoordinator.interrupt(id, "session_deleted");
          rejectQueuedSends(id, "session deleted");
          broadcast({ type: "session.deleted", id }, id);
          return jsonResponse({ deleted: true, id });
        }

        if (isMessages && req.method === "POST") {
          const parsed = await readJsonBounded<{ text?: string }>(req);
          if ("error" in parsed) return jsonResponse({ error: parsed.error }, parsed.status);
          const body = parsed.value;
          const text = typeof body.text === "string" ? body.text.trim() : "";
          if (text === "") return jsonResponse({ error: "text is required" }, 400);

          const userMsg: DaemonMessage = {
            id: `msg_${crypto.randomBytes(6).toString("hex")}`,
            role: "user",
            text,
            createdAt: new Date().toISOString(),
          };
          session.messages.push(userMsg);
          totalMessages += 1;
          broadcast({ type: "message.created", message: userMsg }, id);

          if (opts.onSend) {
            let replyText: string;
            try {
              replyText = await new Promise<string>((resolve, reject) => {
                let queue = pendingSends.get(id);
                if (!queue) {
                  queue = [];
                  pendingSends.set(id, queue);
                }
                queue.push({ session, text, resolve, reject });
                runCoordinator.wake(id, "turn");
              });
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              const status = !sessions.has(id) ? 410 : 502;
              return jsonResponse({ error: `onSend failed: ${message}` }, status);
            }
            if (!sessions.has(id)) {
              return jsonResponse({ error: "session deleted during turn" }, 410);
            }
            const assistantMsg: DaemonMessage = {
              id: `msg_${crypto.randomBytes(6).toString("hex")}`,
              role: "assistant",
              text: replyText,
              createdAt: new Date().toISOString(),
            };
            session.messages.push(assistantMsg);
            totalMessages += 1;
            broadcast({ type: "message.created", message: assistantMsg }, id);
            return jsonResponse({ userMessage: userMsg, assistantMessage: assistantMsg }, 201);
          }
          return jsonResponse({ userMessage: userMsg }, 201);
        }
      }

      return jsonResponse({ error: "not found" }, 404);
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
        ws.send(JSON.stringify({ type: "daemon.connected", version, ts: new Date().toISOString() }));
      },
      message(ws, raw) {
        try {
          const parsed = JSON.parse(String(raw)) as { type?: string };
          if (parsed.type === "ping") {
            ws.send(JSON.stringify({ type: "pong", ts: new Date().toISOString() }));
          }
        } catch {
          /* ignore malformed client ping */
        }
      },
      close(ws) {
        sockets.delete(ws);
      },
    },
  });

  const homeDir = os.homedir();
  const retainedCacheDir = path.join(homeDir, ".hzcode", "cache", "retained");
  const retained = isInstalledBinary(homeDir)
    ? retainRunningImage(retainedCacheDir, "service")
    : { linkPath: undefined, dispose() {} };
  const actualPort = server.port ?? opts.port ?? 0;
  return {
    url: `http://${host}:${actualPort}`,
    wsUrl: `ws://${host}:${actualPort}/ws`,
    port: actualPort,
    token,
    enqueuePermission,
    broadcast,
    stop() {
      for (const sessionId of Array.from(pendingSends.keys())) {
        rejectQueuedSends(sessionId, "daemon stopping");
      }
      void runCoordinator.shutdown("daemon_stop");
      retained.dispose();
      sockets.clear();
      server.stop(true);
    },
  };
}
