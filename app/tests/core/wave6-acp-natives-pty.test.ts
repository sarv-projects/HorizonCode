import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { AcpAgent, type AcpSessionUpdateNotification } from "../../src/core/acp-agent";
import { serveAcpStdio, startAcpServer } from "../../src/core/acp-server";
import {
  detectHzNatives,
  runNativeAstOutline,
  runNativeAstSymbols,
  runNativeGrep,
} from "../../src/core/native-bridge";
import {
  formatPtyDaemonRequest,
  loadPtyDaemonEndpoint,
  reattachPtyDaemonSession,
} from "../../src/core/pty-daemon-client";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..", "..");

describe("Wave 6 — Multi-client ACP v2 server & rich session updates", () => {
  test("AcpAgent supports set_mode, get_mode, fork, tool_call/thought/plan updates, and permission elicitation", async () => {
    const notifications: AcpSessionUpdateNotification[] = [];
    const askedPermissions: string[] = [];

    const agent = new AcpAgent({
      onNotification: (n) => notifications.push(n),
      permissionHandler: async (req) => {
        askedPermissions.push(`${req.sessionId}:${req.toolCallId}`);
        return { outcome: "selected", optionId: "allow_once" };
      },
      promptHandler: async (input) => {
        input.onThoughtChunk?.("analyzing request");
        input.onPlanUpdate?.([{ content: "Inspect file", status: "in_progress" }]);
        input.onToolCall?.({ toolCallId: "tc_1", title: "read", kind: "read", status: "in_progress" });
        const perm = await input.requestPermission?.({
          toolCallId: "tc_1",
          title: "Approve read",
          options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
        });
        input.onToolCallUpdate?.({ toolCallId: "tc_1", status: "completed", rawOutput: { perm } });
        input.onAgentMessageChunk?.(`mode=${input.mode} perm=${perm?.optionId}`);
        return { stopReason: "end_turn", text: `mode=${input.mode} perm=${perm?.optionId}` };
      },
    });

    await agent.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 2 } });
    const created = (await agent.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: { cwd: REPO_ROOT },
    })) as { result: { sessionId: string } };
    const sid = created.result.sessionId;

    const setMode = (await agent.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "session/set_mode",
      params: { sessionId: sid, mode: "plan" },
    })) as { result: { mode: string } };
    expect(setMode.result.mode).toBe("plan");

    const forked = (await agent.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "session/fork",
      params: { sessionId: sid },
    })) as { result: { sessionId: string; parentSessionId: string; mode: string } };
    expect(forked.result.parentSessionId).toBe(sid);
    expect(forked.result.mode).toBe("plan");

    const promptRes = (await agent.handleMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "session/prompt",
      params: { sessionId: forked.result.sessionId, prompt: "hello" },
    })) as { result: { stopReason: string; content: Array<{ text: string }> } };

    expect(promptRes.result.stopReason).toBe("end_turn");
    expect(promptRes.result.content[0]?.text).toBe("mode=plan perm=allow_once");
    expect(askedPermissions).toEqual([`${forked.result.sessionId}:tc_1`]);
    const kinds = notifications.map((n) => n.params.update.sessionUpdate);
    expect(kinds).toEqual([
      "agent_thought_chunk",
      "plan",
      "tool_call",
      "tool_call_update",
      "agent_message_chunk",
    ]);
  });

  test("startAcpServer enforces bearer auth and fans out SSE session/update across multiple clients", async () => {
    const server = startAcpServer({
      promptHandler: async ({ onAgentMessageChunk, prompt }) => {
        onAgentMessageChunk?.(`echo:${prompt}`);
        return { stopReason: "end_turn", text: `echo:${prompt}` };
      },
    });
    try {
      const health = await fetch(`${server.url}/acp/health`).then((r) => r.json());
      expect(health.ok).toBe(true);
      expect(health.protocolVersion).toBe(2);

      const unauth = await fetch(`${server.url}/acp/rpc`, {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      });
      expect(unauth.status).toBe(401);

      const rpc = async (id: number, method: string, params?: unknown) =>
        fetch(`${server.url}/acp/rpc`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${server.authToken}`,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        }).then((r) => r.json());

      await rpc(1, "initialize", { protocolVersion: 2 });
      const created = await rpc(2, "session/new", { cwd: REPO_ROOT });
      const sid = created.result.sessionId as string;

      // Attach two concurrent SSE subscribers to the same session
      const ac1 = new AbortController();
      const ac2 = new AbortController();
      const s1 = await fetch(`${server.url}/acp/events?sessionId=${sid}`, {
        headers: { authorization: `Bearer ${server.authToken}` },
        signal: ac1.signal,
      });
      const s2 = await fetch(`${server.url}/acp/events?sessionId=${sid}`, {
        headers: { authorization: `Bearer ${server.authToken}` },
        signal: ac2.signal,
      });
      const r1 = s1.body!.getReader();
      const r2 = s2.body!.getReader();
      const dec = new TextDecoder();

      // Read initial ready frames
      await r1.read();
      await r2.read();
      expect(server.subscriberCount(sid)).toBe(2);

      // Trigger prompt from a third HTTP RPC call
      const promptReply = await rpc(3, "session/prompt", { sessionId: sid, prompt: "multi-client" });
      expect(promptReply.result.stopReason).toBe("end_turn");

      const [c1, c2] = await Promise.all([r1.read(), r2.read()]);
      expect(dec.decode(c1.value)).toContain("echo:multi-client");
      expect(dec.decode(c2.value)).toContain("echo:multi-client");

      ac1.abort();
      ac2.abort();
    } finally {
      server.close();
    }
  });

  test("serveAcpStdio handles NDJSON lines and parse errors cleanly", async () => {
    const agent = new AcpAgent();
    const out: string[] = [];
    async function* lines() {
      yield JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 2 } });
      yield "not-json";
      yield "   ";
    }
    await serveAcpStdio(agent, lines(), (l) => out.push(l));
    expect(out.length).toBe(2);
    expect(JSON.parse(out[0]!).result.protocolVersion).toBe(2);
    expect(JSON.parse(out[1]!).error.code).toBe(-32700);
  });
});

describe("Wave 6 — Native Rust accelerator (hz-natives: grep-searcher + tree-sitter)", () => {
  // WSL + repo on /mnt/c: several hz-natives spawns can exceed Bun's default 5s test budget.
  test(
    "detectHzNatives finds compiled binary and executes native grep + tree-sitter AST outline & symbols",
    async () => {
    const bin = detectHzNatives(REPO_ROOT);
    expect(bin).not.toBeNull();
    const stateDir = mkdtempSync(path.join(os.tmpdir(), "hz-natives-test-"));
    try {
      const grepRes = await runNativeGrep({
        root: path.join(REPO_ROOT, "app", "src", "core"),
        pattern: "export function startAcpServer",
        glob: "*.ts",
        maxResults: 20,
        stateDir,
        exe: bin!,
      });
      expect(grepRes).not.toBeNull();
      expect(grepRes!.engine).toBe("hz-natives:grep-searcher");
      expect(grepRes!.matches.some((m) => m.file.endsWith("acp-server.ts"))).toBe(true);

      const tsOutline = await runNativeAstOutline({
        file: path.join(REPO_ROOT, "app", "src", "core", "acp-server.ts"),
        stateDir,
        exe: bin!,
      });
      expect(tsOutline).not.toBeNull();
      expect(tsOutline!.engine).toBe("hz-natives:tree-sitter");
      expect(tsOutline!.language).toBe("typescript");
      expect(tsOutline!.symbols.some((s) => s.name === "startAcpServer" && s.kind === "function")).toBe(true);

      const rsOutline = await runNativeAstOutline({
        file: path.join(REPO_ROOT, "natives", "src", "main.rs"),
        stateDir,
        exe: bin!,
      });
      expect(rsOutline).not.toBeNull();
      expect(rsOutline!.language).toBe("rust");
      expect(rsOutline!.symbols.some((s) => s.name === "cmd_grep" && s.kind === "function")).toBe(true);
      expect(rsOutline!.symbols.some((s) => s.name === "AstSymbol" && s.kind === "struct")).toBe(true);

      const symSearch = await runNativeAstSymbols({
        root: path.join(REPO_ROOT, "app", "src", "core"),
        query: "startAcpServer",
        maxResults: 10,
        stateDir,
        exe: bin!,
      });
      expect(symSearch).not.toBeNull();
      expect(symSearch!.symbols.some((s) => s.name === "startAcpServer")).toBe(true);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
    },
    60_000,
  );
});

describe("Wave 6 — PTY Daemon Client Bridge (Phase P4 reattach)", () => {
  test("reattachPtyDaemonSession authenticates with secret and stamps daemon/reattached metadata", async () => {
    const stateDir = mkdtempSync(path.join(os.tmpdir(), "hz-pty-client-test-"));
    const sockPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\hz-pty-test-${Date.now()}-${Math.floor(Math.random() * 10000)}`
        : path.join(stateDir, "pty.sock");
    const secret = "test-boot-secret-64";

    writeFileSync(
      path.join(stateDir, "pty-daemon.json"),
      JSON.stringify({ pid: process.pid, startToken: "tok_1", socketPath: sockPath, backend: "pipe" }),
    );
    writeFileSync(path.join(stateDir, "pty-daemon.secret"), secret);

    const loaded = loadPtyDaemonEndpoint(stateDir);
    expect(loaded?.meta.socketPath).toBe(sockPath);
    expect(formatPtyDaemonRequest(secret, "daemon.ping")).toContain(`"secret":"${secret}"`);

    let sawSecret = "";
    const mockServer = net.createServer((socket) => {
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (!buf.includes("\n")) return;
        const req = JSON.parse(buf.trim()) as { secret: string; method: string; params: { afterOffset: number } };
        sawSecret = req.secret;
        socket.write(
          JSON.stringify({
            ok: true,
            result: {
              dataBase64: Buffer.from("hello-after-restart\n").toString("base64"),
              nextOffset: req.params.afterOffset + 20,
              truncated: false,
              exited: false,
              backend: "pipe",
            },
          }) + "\n",
        );
      });
    });

    await new Promise<void>((resolve) => mockServer.listen(sockPath, resolve));
    try {
      const replay = await reattachPtyDaemonSession({
        stateDir,
        sessionId: "sess_1",
        afterOffset: 100,
      });
      expect(sawSecret).toBe(secret);
      expect(replay).not.toBeNull();
      expect(replay!.daemon).toBe(true);
      expect(replay!.reattached).toBe(true);
      expect(replay!.afterOffset).toBe(100);
      expect(replay!.nextOffset).toBe(120);
      expect(replay!.data).toBe("hello-after-restart\n");
    } finally {
      mockServer.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
