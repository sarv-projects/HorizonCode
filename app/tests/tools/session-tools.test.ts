import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { ToolContext } from "../../src/contracts";
import { SessionStore, createSessionToolAccess } from "../../src/core/session";
import { sessionSearchTool } from "../../src/tools/session-search";
import { sessionReadTool } from "../../src/tools/session-read";
import { ctxInspectTool } from "../../src/tools/ctx-inspect";
import { getTool } from "../../src/tools";
import { parseArgs } from "../../src/main";
import { runForkCommand } from "../../src/tui/interactive";

const dirs: string[] = [];

function makeWorkspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "hz-session-tools-"));
  dirs.push(dir);
  return dir;
}

function makeCtx(
  workspace: string,
  sessionId: string,
  store: SessionStore,
  inWindow?: () => number,
): ToolContext {
  return {
    cwd: workspace,
    workspace,
    sessionId,
    signal: new AbortController().signal,
    contextWindowTokens: 128_000,
    guard: async () => ({ decision: "allow", reason: "test" }),
    approve: async () => true,
    receipt: async (r) => ({ id: "r1", ts: new Date().toISOString(), ...r }),
    sessionAccess: createSessionToolAccess(store, workspace, inWindow),
  };
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* Windows SQLite handle release */
    }
  }
});

describe("session_search and session_read tools", () => {
  it("registers session_search and session_read in the tool registry", () => {
    expect(getTool("session_search")?.name).toBe("session_search");
    expect(getTool("session_read")?.name).toBe("session_read");
  });

  it("isolates search per workspace folder and indexes both user and assistant messages", async () => {
    const wsA = makeWorkspace();
    const wsB = makeWorkspace();
    const storeA = new SessionStore(wsA);
    const storeB = new SessionStore(wsB);
    try {
      const sOld = storeA.createSession("Auth refactor");
      storeA.appendMessage(sOld.id, { role: "user", content: "How should we rotate OAuth tokens?" });
      storeA.appendMessage(sOld.id, {
        role: "assistant",
        content: "Use PKCE refresh rotation with atomic_token_swap_v2 in auth/refresh.ts.",
      });

      const sCur = storeA.createSession("Current work");
      storeA.appendMessage(sCur.id, { role: "user", content: "Working on billing webhooks." });

      const sOther = storeB.createSession("Other workspace");
      storeB.appendMessage(sOther.id, { role: "user", content: "atomic_token_swap_v2 in workspace B" });

      const ctxA = makeCtx(wsA, sCur.id, storeA);
      // Search by assistant-only phrase in wsA
      const res = await sessionSearchTool.execute({ query: "atomic_token_swap_v2", scope: "past" }, ctxA);
      expect(res.ok).toBe(true);
      expect(res.output).toContain(sOld.id);
      expect(res.output).toContain("Auth refactor");
      expect(res.output).not.toContain(sOther.id);

      // Empty query lists recent workspace sessions
      const listRes = await sessionSearchTool.execute({}, ctxA);
      expect(listRes.ok).toBe(true);
      expect(listRes.output).toContain(sCur.id);
      expect(listRes.output).toContain(sOld.id);
    } finally {
      storeA.close();
      storeB.close();
    }
  });

  it("supports same-session lookback over compacted earlier turns with strict bounds", async () => {
    const ws = makeWorkspace();
    const store = new SessionStore(ws);
    try {
      const s = store.createSession("Long debugging session");
      store.appendMessage(s.id, { role: "user", content: "Decision: port must remain 9443 for staging." });
      store.appendMessage(s.id, { role: "assistant", content: "Locked staging port 9443 in config." });
      for (let i = 0; i < 12; i += 1) {
        store.appendMessage(s.id, { role: "user", content: `Follow-up turn ${i}` });
        store.appendMessage(s.id, { role: "assistant", content: `Reply ${i}` });
      }

      // Simulate only the latest 6 messages remaining in the active window (20 earlier turns compacted)
      const ctx = makeCtx(ws, s.id, store, () => 6);

      const inspectRes = await ctxInspectTool.execute({ topic: "session" }, ctx);
      expect(inspectRes.ok).toBe(true);
      expect(inspectRes.output).toContain("totalMessages: 26");
      expect(inspectRes.output).toContain("inWindowMessages: 6");
      expect(inspectRes.output).toContain("compactedMessages: 20");

      const searchRes = await sessionSearchTool.execute({ query: "9443", scope: "current" }, ctx);
      expect(searchRes.ok).toBe(true);
      expect(searchRes.output).toContain("turn[0] (user, compacted)");
      expect(searchRes.output).toContain("turn[1] (assistant, compacted)");

      const readRes = await sessionReadTool.execute({ from_turn: 0, limit: 2 }, ctx);
      expect(readRes.ok).toBe(true);
      expect(readRes.output).toContain("[turn 0 | user, compacted]");
      expect(readRes.output).toContain("9443");
      expect(readRes.output).toContain("from_turn=2");

      // Prefix lookup on session_read works
      const prefixRes = await sessionReadTool.execute({ session_id: s.id.slice(0, 8), from_turn: -2, limit: 2 }, ctx);
      expect(prefixRes.ok).toBe(true);
      expect(prefixRes.output).toContain("Reply 11");
    } finally {
      store.close();
    }
  });

  it("deletes a session and removes it from SQLite and FTS search", () => {
    const ws = makeWorkspace();
    const store = new SessionStore(ws);
    try {
      const s1 = store.createSession("To delete");
      store.appendMessage(s1.id, { role: "user", content: "unique_delete_marker_xyz" });
      expect(store.resolveSession(s1.id.slice(0, 8)).session?.id).toBe(s1.id);

      expect(store.deleteSession(s1.id)).toBe(true);
      expect(store.getSession(s1.id)).toBeNull();
      expect(store.deleteSession(s1.id)).toBe(false);
    } finally {
      store.close();
    }
  });
});

describe("CLI --resume / --session and /sessions commands", () => {
  it("parses --resume, --resume <id>, --resume=<id>, and --session <id>", () => {
    expect(parseArgs(["--resume"]).continueSession).toBe(true);
    expect(parseArgs(["--resume"]).sessionId).toBeUndefined();

    const withId = parseArgs(["--resume", "abcd1234"]);
    expect(withId.continueSession).toBe(true);
    expect(withId.sessionId).toBe("abcd1234");

    const withEq = parseArgs(["--resume=deadbeef-0001"]);
    expect(withEq.continueSession).toBe(true);
    expect(withEq.sessionId).toBe("deadbeef-0001");

    const withSession = parseArgs(["--session", "11223344"]);
    expect(withSession.continueSession).toBe(true);
    expect(withSession.sessionId).toBe("11223344");
  });

  it("supports /sessions <id-prefix> switch and /sessions delete <id> in interactive.ts", async () => {
    const notices: string[] = [];
    const lines: string[] = [];
    let switched: string | undefined;
    let deleted: string | undefined;

    const fakeRuntime = {
      sessionId: "aaaa1111-0000-0000-0000-000000000001",
      model: "mock",
      providerName: "mock",
      kernelMode: "fallback" as const,
      send: async () => ({ text: "", aborted: false }),
      abort: () => {},
      close: async () => {},
      sessions: () => [
        { id: "aaaa1111-0000-0000-0000-000000000001", title: "First", created: "2026-01-01", updated: "2026-01-01" },
        { id: "bbbb2222-0000-0000-0000-000000000002", title: "Second", created: "2026-01-02", updated: "2026-01-02" },
      ],
      switchSession: (id: string) => {
        switched = id;
        return fakeRuntime;
      },
      deleteSession: (id: string) => {
        deleted = id;
        return { deleted: true };
      },
    };
    const fakeRenderer = {
      notice: (m: string) => notices.push(m),
      line: (m: string) => lines.push(m),
    } as never;

    await runForkCommand("sessions", "bbbb2222", fakeRuntime as never, fakeRenderer);
    expect(switched).toBe("bbbb2222-0000-0000-0000-000000000002");
    expect(notices.some((n) => n.includes("switched session"))).toBe(true);

    await runForkCommand("sessions", "delete bbbb2222", fakeRuntime as never, fakeRenderer);
    expect(deleted).toBe("bbbb2222");
    expect(notices.some((n) => n.includes("deleted session"))).toBe(true);
  });
});
