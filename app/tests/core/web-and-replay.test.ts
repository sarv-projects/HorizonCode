import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { BUILTIN_SLASH_REGISTRY, builtinSlashCommandNames } from "../../src/core/slash-registry";
import { exportSessionReplayHtml } from "../../src/core/session-replay";
import { startWebViewer, type WebViewerHandle } from "../../src/core/web-viewer";
import { SessionStore } from "../../src/core/session";
import { hashReceiptVersioned } from "../../src/core/receipt-schema";
import { kernelStateDir } from "../../src/core/paths";
import { verifyIdentity, type ProcessIdentity } from "../../src/core/worker-identity";

const tempDirs: string[] = [];
const activeViewers: WebViewerHandle[] = [];

function makeTempWorkspace(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hz-web-replay-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (activeViewers.length > 0) {
    try {
      activeViewers.pop()?.close();
    } catch {
      /* ignore */
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 6 / Track 6B — help text, slash registry, replay HTML, and web viewer", () => {
  test("hzcode --help has 'hzcode [message]' (no 'essage]') and documents web and share", () => {
    const appDir = path.resolve(import.meta.dir, "..", "..");
    const res = spawnSync(process.execPath, ["--no-env-file", "src/main.ts", "--help"], {
      cwd: appDir,
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("hzcode [message]");
    expect(res.stdout).not.toContain("hzcode essage]");
    expect(res.stdout).toContain("hzcode web");
    expect(res.stdout).toContain("hzcode share");
  }, 20_000);

  test("slash-registry.ts includes focus, btw, skill, status, notify, reconcile, image", () => {
    const expected = ["focus", "btw", "skill", "status", "notify", "reconcile", "image"];
    const names = builtinSlashCommandNames();
    const regNames = new Set(BUILTIN_SLASH_REGISTRY.map((r) => r.name));
    for (const cmd of expected) {
      expect(names).toContain(cmd);
      expect(regNames.has(cmd)).toBe(true);
    }
  });

  test("verifyIdentity respects optional embedded birthAnchor on ProcessIdentity", () => {
    const identity: ProcessIdentity = {
      pid: process.pid,
      startTicks: 1,
      birthAnchor: {
        bootId: "boot-test",
        startTicks: 999999,
        monotonicNs: 1_000_000_000n,
        wallAtRecordMs: Date.now(),
      },
    };
    // Without matching startTicks, fail-closed refusal still triggers before or at anchor check.
    const verdict = verifyIdentity(identity);
    expect(verdict.ok).toBe(false);
  });

  test("exportSessionReplayHtml masks secrets, escapes <script> XSS, and includes receipt chain summary", () => {
    const ws = makeTempWorkspace();
    const store = new SessionStore(ws);
    const session = store.createSession("Audit <script>alert(1)</script> Session");
    store.appendMessage(session.id, {
      role: "user",
      content: "Use token sk-live-secret1234567890abcdef and run <script>alert('xss')</script>",
    });
    store.appendMessage(session.id, {
      role: "assistant",
      content: "Authorization: Bearer super_secret_token_9876543210 handled safely.",
    });
    store.close();

    // Seed a valid 1-entry receipt chain in .hz/state/kernel/receipts.jsonl
    const kdir = kernelStateDir(ws);
    mkdirSync(kdir, { recursive: true });
    const recBase: Record<string, unknown> = {
      seq: 1,
      id: "rcpt-1",
      effectId: "eff-1",
      kind: "fs.write",
      target: "src/app.ts",
      prevHash: null,
      ts: new Date().toISOString(),
    };
    const hash = hashReceiptVersioned(recBase);
    writeFileSync(
      path.join(kdir, "receipts.jsonl"),
      JSON.stringify({ ...recBase, hash }) + "\n",
      "utf8",
    );

    const outPath = path.join(ws, "replay.html");
    const result = exportSessionReplayHtml({
      workspace: ws,
      sessionId: session.id,
      outPath,
    });

    expect(result.sessionId).toBe(session.id);
    expect(result.turnCount).toBe(2);
    expect(result.receiptCount).toBe(1);
    expect(result.receiptChainOk).toBe(true);
    expect(result.outPath).toBe(path.resolve(outPath));

    const html = readFileSync(outPath, "utf8");
    // Secrets masked
    expect(html).not.toContain("sk-live-secret1234567890abcdef");
    expect(html).not.toContain("super_secret_token_9876543210");
    // XSS escaped
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<script>alert('xss')</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    // Receipt chain summary present
    expect(html).toContain("Receipt Chain");
    expect(html).toContain("VERIFIED OK");
    expect(html).toContain("eff-1");
  });

  test("startWebViewer({ port: 0 }) binds 127.0.0.1, serves /, /api/status, /api/receipts, /api/sessions, /api/replay/:id, and closes cleanly", async () => {
    const ws = makeTempWorkspace();
    const store = new SessionStore(ws);
    const session = store.createSession("Viewer Test Session");
    store.appendMessage(session.id, { role: "user", content: "hello viewer" });
    store.close();

    const viewer = startWebViewer({ workspace: ws, port: 0 });
    activeViewers.push(viewer);

    expect(viewer.hostname).toBe("127.0.0.1");
    expect(viewer.port).toBeGreaterThan(0);
    expect(viewer.url).toBe(`http://127.0.0.1:${viewer.port}`);

    const indexRes = await fetch(`${viewer.url}/`);
    expect(indexRes.status).toBe(200);
    const indexHtml = await indexRes.text();
    expect(indexHtml).toContain("Receipt Chain");
    expect(indexHtml).toContain("Diff Review");
    expect(indexHtml).toContain("Checkpoint Timeline");
    expect(indexHtml).toContain("Sessions");

    const statusRes = await fetch(`${viewer.url}/api/status`);
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as { ok: boolean; sessionCount: number; receiptChain: { ok: boolean } };
    expect(statusJson.ok).toBe(true);
    expect(statusJson.sessionCount).toBe(1);
    expect(statusJson.receiptChain.ok).toBe(true);

    const receiptsRes = await fetch(`${viewer.url}/api/receipts`);
    expect(receiptsRes.status).toBe(200);
    const receiptsJson = (await receiptsRes.json()) as { ok: boolean; count: number; receipts: unknown[] };
    expect(receiptsJson.ok).toBe(true);
    expect(Array.isArray(receiptsJson.receipts)).toBe(true);

    const sessionsRes = await fetch(`${viewer.url}/api/sessions`);
    expect(sessionsRes.status).toBe(200);
    const sessionsJson = (await sessionsRes.json()) as { sessions: Array<{ id: string; title: string }> };
    expect(sessionsJson.sessions.length).toBe(1);
    expect(sessionsJson.sessions[0]?.id).toBe(session.id);

    const replayRes = await fetch(`${viewer.url}/api/replay/${encodeURIComponent(session.id)}`);
    expect(replayRes.status).toBe(200);
    expect(await replayRes.text()).toContain("Viewer Test Session");

    // Reject directory traversal / invalid session IDs and non-GET methods
    const badIdRes = await fetch(`${viewer.url}/api/replay/..%2Fetc%2Fpasswd`);
    expect(badIdRes.status).toBe(400);
    const postRes = await fetch(`${viewer.url}/api/status`, { method: "POST" });
    expect(postRes.status).toBe(405);

    viewer.close();
  });
});
