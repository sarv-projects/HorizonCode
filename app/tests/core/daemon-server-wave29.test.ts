import { describe, expect, test } from "bun:test";
import { startDaemonServer } from "../../src/core/daemon-server";

describe("Wave 29 — Unified HTTP/WS Agent Daemon", () => {
  test("serves /health, enforces bearer auth, manages sessions, and streams WS events", async () => {
    const daemon = startDaemonServer({
      port: 0,
      version: "0.1.0-test",
      onSend: async (_session, text) => `echo:${text}`,
    });

    try {
      // 1. Public health endpoint
      const health = await fetch(`${daemon.url}/health`);
      expect(health.status).toBe(200);
      const healthJson = (await health.json()) as { ok: boolean; mode: string };
      expect(healthJson.ok).toBe(true);
      expect(healthJson.mode).toBe("daemon");

      // 2. Unauthenticated request rejected
      const unauth = await fetch(`${daemon.url}/sessions`);
      expect(unauth.status).toBe(401);

      const authHeaders = {
        authorization: `Bearer ${daemon.token}`,
        "content-type": "application/json",
      };

      // 3. Models endpoint lists curated models including NVIDIA Nemotron
      const modelsRes = await fetch(`${daemon.url}/models`, { headers: authHeaders });
      expect(modelsRes.status).toBe(200);
      const modelsJson = (await modelsRes.json()) as { models: Array<{ id: string }> };
      expect(modelsJson.models.some((m) => m.id === "nvidia/nemotron-3.5-super-vl-120b-a12b")).toBe(true);

      // 4. Create session
      const createRes = await fetch(`${daemon.url}/sessions`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ title: "Wave 29 Test" }),
      });
      expect(createRes.status).toBe(201);
      const { session } = (await createRes.json()) as { session: { id: string; title: string } };
      expect(session.title).toBe("Wave 29 Test");

      // 5. Connect WebSocket subscriber and verify live message broadcast
      const wsEvents: Array<{ type: string; message?: { role: string; text: string } }> = [];
      const ws = new WebSocket(`${daemon.wsUrl}?token=${encodeURIComponent(daemon.token)}&sessionId=${encodeURIComponent(session.id)}`);
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve());
        ws.addEventListener("error", (err) => reject(err));
      });
      ws.addEventListener("message", (ev) => {
        wsEvents.push(JSON.parse(String(ev.data)) as { type: string; message?: { role: string; text: string } });
      });

      const msgRes = await fetch(`${daemon.url}/sessions/${encodeURIComponent(session.id)}/messages`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ text: "hello daemon" }),
      });
      expect(msgRes.status).toBe(201);
      const msgJson = (await msgRes.json()) as {
        userMessage: { text: string };
        assistantMessage: { text: string };
      };
      expect(msgJson.userMessage.text).toBe("hello daemon");
      expect(msgJson.assistantMessage.text).toBe("echo:hello daemon");

      // Give WS delivery a tick
      await new Promise((r) => setTimeout(r, 80));
      ws.close();

      expect(wsEvents.some((e) => e.type === "message.created" && e.message?.text === "echo:hello daemon")).toBe(true);
    } finally {
      daemon.stop();
    }
  });
});
