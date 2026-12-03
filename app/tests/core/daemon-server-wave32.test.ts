import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { startDaemonServer } from "../../src/core/daemon-server";

describe("Wave 32 — Expanded Multi-Client Daemon Routes (OpenCode Server Parity)", () => {
  test("serves config, fs (with traversal & .env refusal), mcp toggle, skills, usage, permissions, and session rename/delete", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hz-daemon-w32-"));
    fs.writeFileSync(path.join(tmp, "hello.ts"), "export const x = 42;\n");
    fs.writeFileSync(path.join(tmp, ".env"), "SECRET=do-not-expose\n");
    fs.mkdirSync(path.join(tmp, ".hz", "skills", "demo"), { recursive: true });
    fs.writeFileSync(path.join(tmp, ".hz", "skills", "demo", "SKILL.md"), "# Demo Skill\n");

    const daemon = startDaemonServer({
      port: 0,
      workspace: tmp,
      mcpServers: [{ name: "github", transport: "stdio", enabled: true }],
    });
    const headers = {
      authorization: `Bearer ${daemon.token}`,
      "content-type": "application/json",
    };

    try {
      // /config
      const cfgRes = await fetch(`${daemon.url}/config`, { headers });
      expect(cfgRes.status).toBe(200);
      const cfg = (await cfgRes.json()) as { workspace: string; mcpCount: number };
      expect(cfg.mcpCount).toBe(1);

      // /fs/list + /fs/read
      const listRes = await fetch(`${daemon.url}/fs/list?path=.`, { headers });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as { entries: Array<{ name: string }> };
      expect(listJson.entries.some((e) => e.name === "hello.ts")).toBe(true);
      expect(listJson.entries.some((e) => e.name === ".env")).toBe(false);

      const readOk = await fetch(`${daemon.url}/fs/read?path=hello.ts`, { headers });
      expect(readOk.status).toBe(200);
      expect(((await readOk.json()) as { content: string }).content).toContain("export const x = 42");

      // Security: .env and path traversal refused with 403
      const readEnv = await fetch(`${daemon.url}/fs/read?path=.env`, { headers });
      expect(readEnv.status).toBe(403);
      const readEscape = await fetch(`${daemon.url}/fs/read?path=../../etc/passwd`, { headers });
      expect(readEscape.status).toBe(403);

      // /mcp toggle
      const toggleRes = await fetch(`${daemon.url}/mcp/github/toggle`, { method: "POST", headers });
      expect(toggleRes.status).toBe(200);
      expect(((await toggleRes.json()) as { server: { enabled: boolean } }).server.enabled).toBe(false);

      // /skills
      const skillsRes = await fetch(`${daemon.url}/skills`, { headers });
      expect(skillsRes.status).toBe(200);
      const skillsJson = (await skillsRes.json()) as { skills: Array<{ name: string }> };
      expect(skillsJson.skills.some((s) => s.name === "demo")).toBe(true);

      // /sessions rename + delete + /permissions allow
      const created = (await (
        await fetch(`${daemon.url}/sessions`, { method: "POST", headers, body: JSON.stringify({ title: "Old" }) })
      ).json()) as { session: { id: string } };
      const sid = created.session.id;

      const perm = daemon.enqueuePermission({ sessionId: sid, action: "fs.write", resource: "hello.ts" });
      const permRes = await fetch(`${daemon.url}/permissions/${encodeURIComponent(perm.id)}/respond`, {
        method: "POST",
        headers,
        body: JSON.stringify({ decision: "allow" }),
      });
      expect(permRes.status).toBe(200);
      expect(((await permRes.json()) as { permission: { status: string } }).permission.status).toBe("allow");

      const renameRes = await fetch(`${daemon.url}/sessions/${encodeURIComponent(sid)}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ title: "Renamed Session" }),
      });
      expect(renameRes.status).toBe(200);
      expect(((await renameRes.json()) as { session: { title: string } }).session.title).toBe("Renamed Session");

      const delRes = await fetch(`${daemon.url}/sessions/${encodeURIComponent(sid)}`, { method: "DELETE", headers });
      expect(delRes.status).toBe(200);
      expect(((await delRes.json()) as { deleted: boolean }).deleted).toBe(true);

      // /usage
      const usageRes = await fetch(`${daemon.url}/usage`, { headers });
      expect(usageRes.status).toBe(200);
      expect(((await usageRes.json()) as { sessionCount: number }).sessionCount).toBe(0);
    } finally {
      daemon.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
