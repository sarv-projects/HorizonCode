/**
 * web-viewer.ts — zero-dependency local read-only Receipt/Diff/Timeline Web Viewer.
 *
 * Strictly bound to `127.0.0.1` (default port 3847, or 0 for ephemeral test ports).
 * Serves an interactive dark-mode UI on `/` and strictly read-only, sanitized
 * JSON/HTML endpoints on `/api/status`, `/api/receipts`, `/api/diffs`,
 * `/api/checkpoints`, `/api/sessions`, and `/api/replay/:id`.
 */

import * as path from "node:path";
import { listCheckpoints } from "./checkpoints";
import { maskSecrets } from "./compaction";
import { SessionStore } from "./session";
import {
  escapeHtml,
  exportSessionReplayHtml,
  readSanitizedReceipts,
  readWorkspaceDiffs,
} from "./session-replay";

export interface WebViewerOptions {
  workspace: string;
  port?: number;
}

export interface WebViewerHandle {
  url: string;
  hostname: string;
  port: number;
  stop: () => void;
  close: () => void;
}

const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

const VIEWER_HTML_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const VIEWER_JSON_CSP = "default-src 'none'; frame-ancestors 'none'";

function isAllowedViewerHost(hostHeader: string | null): boolean {
  if (!hostHeader) return false;
  const trimmed = hostHeader.trim().toLowerCase();
  return /^(127\.0\.0\.1|localhost)(:\d{1,5})?$/.test(trimmed);
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": VIEWER_JSON_CSP,
    },
  });
}

function htmlResponse(html: string, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": VIEWER_HTML_CSP,
      ...extraHeaders,
    },
  });
}

function listSanitizedSessions(workspace: string): Array<{
  id: string;
  title: string;
  created: string;
  updated: string;
  messageCount: number;
}> {
  const store = new SessionStore(workspace);
  try {
    return store.listSessions(50).map((s) => ({
      id: s.id,
      title: maskSecrets(s.title),
      created: s.created,
      updated: s.updated,
      messageCount: store.messageCount(s.id),
    }));
  } finally {
    store.close();
  }
}

function renderViewerIndexHtml(workspaceName: string): string {
  const safeName = escapeHtml(maskSecrets(workspaceName));
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>HorizonCode Viewer — ${safeName}</title>
<style>
  :root {
    --bg: #0d1117;
    --surface: #161b22;
    --border: #30363d;
    --text: #e6edf3;
    --muted: #8b949e;
    --accent: #58a6ff;
    --ok: #3fb950;
    --fail: #f85149;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font-family: var(--sans); }
  header { display: flex; justify-content: space-between; align-items: center; padding: 14px 24px; background: var(--surface); border-bottom: 1px solid var(--border); }
  .brand { font-weight: 700; font-size: 1.05rem; }
  .pill { font-family: var(--mono); font-size: 0.78rem; padding: 3px 10px; border-radius: 999px; border: 1px solid var(--border); color: var(--muted); }
  .pill-ok { color: var(--ok); border-color: rgba(63, 185, 80, 0.45); background: rgba(63, 185, 80, 0.12); }
  .pill-fail { color: var(--fail); border-color: rgba(248, 81, 73, 0.45); background: rgba(248, 81, 73, 0.12); }
  nav.tabs { display: flex; gap: 6px; padding: 12px 24px 0; border-bottom: 1px solid var(--border); background: var(--surface); }
  nav.tabs button { background: transparent; color: var(--muted); border: 1px solid transparent; border-bottom: none; padding: 8px 14px; border-radius: 6px 6px 0 0; cursor: pointer; font-size: 0.9rem; }
  nav.tabs button.active { background: var(--bg); color: var(--text); border-color: var(--border); font-weight: 600; }
  main { max-width: 1120px; margin: 0 auto; padding: 20px 24px 56px; }
  .panel { display: none; }
  .panel.active { display: block; }
  .card { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 14px 16px; margin-bottom: 14px; overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 0.85rem; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
  th { color: var(--muted); }
  code { font-family: var(--mono); font-size: 0.85em; }
  pre.diff { margin: 0; font-family: var(--mono); font-size: 0.83rem; overflow-x: auto; }
  .d-add { display: block; background: rgba(46, 160, 67, 0.16); color: #aff5b4; }
  .d-del { display: block; background: rgba(248, 81, 73, 0.16); color: #ffdcd7; }
  .d-hunk { display: block; color: var(--accent); }
  .d-meta { display: block; color: var(--muted); font-weight: 600; }
  a.btn { display: inline-block; padding: 4px 10px; border-radius: 6px; border: 1px solid var(--border); color: var(--accent); text-decoration: none; font-size: 0.82rem; margin-right: 6px; }
  a.btn:hover { background: rgba(88, 166, 255, 0.12); }
  .muted { color: var(--muted); font-size: 0.9rem; }
</style>
</head>
<body>
<header>
  <div class="brand">HorizonCode Local Viewer &middot; <code>${safeName}</code></div>
  <div id="chain-pill" class="pill">Loading status...</div>
</header>
<nav class="tabs" role="tablist">
  <button class="active" data-tab="receipts">Receipt Chain</button>
  <button data-tab="diffs">Diff Review &amp; Changes</button>
  <button data-tab="checkpoints">Checkpoint Timeline</button>
  <button data-tab="sessions">Sessions</button>
</nav>
<main>
  <section id="tab-receipts" class="panel active"><div class="card" id="receipts-body">Loading receipts...</div></section>
  <section id="tab-diffs" class="panel"><div class="card" id="diffs-body">Loading diffs...</div></section>
  <section id="tab-checkpoints" class="panel"><div class="card" id="checkpoints-body">Loading checkpoints...</div></section>
  <section id="tab-sessions" class="panel"><div class="card" id="sessions-body">Loading sessions...</div></section>
</main>
<script>
(function () {
  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  document.querySelectorAll("nav.tabs button").forEach(function (btn) {
    btn.addEventListener("click", function () {
      document.querySelectorAll("nav.tabs button").forEach(function (b) { b.classList.remove("active"); });
      document.querySelectorAll("section.panel").forEach(function (p) { p.classList.remove("active"); });
      btn.classList.add("active");
      var target = document.getElementById("tab-" + btn.dataset.tab);
      if (target) target.classList.add("active");
    });
  });

  fetch("/api/receipts").then(function (r) { return r.json(); }).then(function (data) {
    var pill = document.getElementById("chain-pill");
    if (data.ok) {
      pill.className = "pill pill-ok";
      pill.textContent = "Receipt Chain OK (" + data.count + ")";
    } else {
      pill.className = "pill pill-fail";
      pill.textContent = "Receipt Chain BROKEN" + (data.brokenAt ? " @" + data.brokenAt : "");
    }
    var box = document.getElementById("receipts-body");
    if (!data.receipts || data.receipts.length === 0) {
      box.innerHTML = '<p class="muted">No receipts recorded yet.</p>';
      return;
    }
    var rows = data.receipts.map(function (r) {
      return "<tr><td>" + esc(r.seq) + "</td><td><code>" + esc(r.effectId) + "</code></td><td>" +
        esc(r.kind) + "</td><td>" + esc(r.target) + "</td><td><code>" + esc((r.hash || "").slice(0, 16)) + "</code></td></tr>";
    }).join("");
    box.innerHTML = "<table><thead><tr><th>Seq</th><th>Effect ID</th><th>Kind</th><th>Target</th><th>Digest</th></tr></thead><tbody>" + rows + "</tbody></table>";
  });

  fetch("/api/diffs").then(function (r) { return r.json(); }).then(function (data) {
    var box = document.getElementById("diffs-body");
    if (!data.diff || !data.diff.trim()) {
      box.innerHTML = '<p class="muted">No recorded file diffs in this workspace.</p>';
      return;
    }
    var html = data.diff.split("\\n").map(function (line) {
      var cls = line.startsWith("+++") || line.startsWith("---") ? "d-meta"
        : line.startsWith("@@") ? "d-hunk"
        : line.startsWith("+") ? "d-add"
        : line.startsWith("-") ? "d-del" : "";
      return '<span class="' + cls + '">' + esc(line) + "</span>";
    }).join("\\n");
    box.innerHTML = '<pre class="diff"><code>' + html + "</code></pre>";
  });

  fetch("/api/checkpoints").then(function (r) { return r.json(); }).then(function (data) {
    var box = document.getElementById("checkpoints-body");
    if (!data.checkpoints || data.checkpoints.length === 0) {
      box.innerHTML = '<p class="muted">No checkpoints recorded yet.</p>';
      return;
    }
    var rows = data.checkpoints.map(function (cp) {
      return "<tr><td><code>" + esc(cp.id) + "</code></td><td>" + esc(cp.label || "(no label)") +
        "</td><td><code>" + esc(cp.sessionId) + "</code></td><td>" + esc(cp.messageIndex) +
        "</td><td>" + esc((cp.changes || []).length) + "</td></tr>";
    }).join("");
    box.innerHTML = "<table><thead><tr><th>Checkpoint</th><th>Label</th><th>Session</th><th>Msg #</th><th>Changes</th></tr></thead><tbody>" + rows + "</tbody></table>";
  });

  fetch("/api/sessions").then(function (r) { return r.json(); }).then(function (data) {
    var box = document.getElementById("sessions-body");
    if (!data.sessions || data.sessions.length === 0) {
      box.innerHTML = '<p class="muted">No sessions found in this workspace.</p>';
      return;
    }
    var rows = data.sessions.map(function (s) {
      var id = encodeURIComponent(s.id);
      return "<tr><td><code>" + esc(s.id) + "</code></td><td>" + esc(s.title) + "</td><td>" +
        esc(s.messageCount) + "</td><td>" + esc(s.updated) +
        '</td><td><a class="btn" href="/api/replay/' + id + '">View</a>' +
        '<a class="btn" href="/api/replay/' + id + '?download=1">Download HTML</a></td></tr>';
    }).join("");
    box.innerHTML = "<table><thead><tr><th>Session ID</th><th>Title</th><th>Turns</th><th>Updated</th><th>Replay</th></tr></thead><tbody>" + rows + "</tbody></table>";
  });
})();
</script>
</body>
</html>
`;
}

export function startWebViewer(opts: WebViewerOptions): WebViewerHandle {
  const workspace = path.resolve(opts.workspace);
  const requestedPort = opts.port ?? 3847;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new Error(`invalid port: ${String(requestedPort)}`);
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: requestedPort,
    fetch(req: Request): Response {
      if (!isAllowedViewerHost(req.headers.get("host"))) {
        return jsonResponse({ error: "forbidden host" }, 403);
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        return jsonResponse({ error: "method not allowed (read-only viewer)" }, 405);
      }
      const url = new URL(req.url);
      const pathname = url.pathname;

      if (pathname === "/" || pathname === "/index.html") {
        return htmlResponse(renderViewerIndexHtml(path.basename(workspace) || workspace));
      }

      if (pathname === "/api/status") {
        const { verdict } = readSanitizedReceipts(workspace);
        const sessions = listSanitizedSessions(workspace);
        const cp = listCheckpoints(workspace);
        const diffs = readWorkspaceDiffs(workspace);
        return jsonResponse({
          ok: true,
          workspace: maskSecrets(path.basename(workspace) || workspace),
          receiptChain: {
            ok: verdict.ok,
            count: verdict.count,
            brokenAt: verdict.brokenAt,
            refusal: verdict.refusal,
          },
          sessionCount: sessions.length,
          checkpointCount: cp.checkpoints.length,
          diffFiles: diffs.files,
          generatedAt: new Date().toISOString(),
        });
      }

      if (pathname === "/api/receipts") {
        const { verdict, receipts } = readSanitizedReceipts(workspace);
        return jsonResponse({
          ok: verdict.ok,
          count: verdict.count,
          brokenAt: verdict.brokenAt,
          refusal: verdict.refusal,
          receipts,
        });
      }

      if (pathname === "/api/diffs") {
        return jsonResponse(readWorkspaceDiffs(workspace));
      }

      if (pathname === "/api/checkpoints") {
        const cp = listCheckpoints(workspace);
        return jsonResponse({
          corrupt: cp.corrupt,
          torn: cp.torn ?? false,
          checkpoints: cp.checkpoints.map((c) => ({
            ...c,
            label: maskSecrets(c.label),
          })),
        });
      }

      if (pathname === "/api/sessions") {
        return jsonResponse({ sessions: listSanitizedSessions(workspace) });
      }

      if (pathname.startsWith("/api/replay/")) {
        const rawId = pathname.slice("/api/replay/".length);
        let decodedId: string;
        try {
          decodedId = decodeURIComponent(rawId);
        } catch {
          return jsonResponse({ error: "invalid session id encoding" }, 400);
        }
        if (
          !SAFE_SESSION_ID_RE.test(decodedId) ||
          decodedId.includes("..") ||
          decodedId.includes("/") ||
          decodedId.includes("\\")
        ) {
          return jsonResponse({ error: "invalid session id" }, 400);
        }
        try {
          const replay = exportSessionReplayHtml({ workspace, sessionId: decodedId });
          const download = url.searchParams.get("download") === "1";
          return htmlResponse(
            replay.html,
            200,
            download
              ? { "Content-Disposition": `attachment; filename="hzcode-replay-${decodedId}.html"` }
              : undefined,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const status = msg.includes("not found") ? 404 : 500;
          return jsonResponse({ error: maskSecrets(msg) }, status);
        }
      }

      return jsonResponse({ error: "not found" }, 404);
    },
  });

  const boundPort = server.port ?? requestedPort;
  const stop = (): void => {
    server.stop(true);
  };

  return {
    url: `http://127.0.0.1:${boundPort}`,
    hostname: "127.0.0.1",
    port: boundPort,
    stop,
    close: stop,
  };
}
