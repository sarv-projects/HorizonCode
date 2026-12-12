/**
 * session-replay.ts — self-contained, offline-viewable dark-mode HTML session replay.
 *
 * Reads session turns from `SessionStore`, receipt chain from
 * `.hz/state/kernel/receipts.jsonl` (with local chain integrity summary),
 * checkpoints, and file diffs from the change journal. Masks all secrets via
 * `maskSecrets()` and HTML-escapes all dynamic content against XSS.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import type { ChatMsg, Receipt } from "../contracts";
import { reloadFromDisk } from "../tools/change-journal";
import { listCheckpoints, type CheckpointRecord } from "./checkpoints";
import { maskSecrets } from "./compaction";
import { withEffectR170BunMutationFenceSyncForStateFile } from "./effect-r170-bun-mutation-fence";
import { effectHostKernelMode } from "./effect-kernel-mutation-route";
import { verifyReceiptChainSync, type ReceiptChainVerifyVerdict } from "./receipt-chain-verify";
import { SessionStore } from "./session";
import { receiptsPath } from "./session-kernel-reconcile";
import { computeTurnDiff } from "./turn-diff";

export interface SessionReplayOptions {
  workspace: string;
  sessionId?: string;
  outPath?: string;
  title?: string;
}

export interface SessionReplayResult {
  sessionId: string;
  title: string;
  turnCount: number;
  receiptCount: number;
  receiptChainOk: boolean;
  checkpointCount: number;
  diffFileCount: number;
  html: string;
  outPath?: string;
}

export interface ReplayReceiptRow {
  seq: number;
  id: string;
  effectId: string;
  kind: string;
  target: string;
  hash: string;
  ts: string;
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeText(input: string): string {
  return escapeHtml(maskSecrets(input));
}

function flattenMessageContent(msg: ChatMsg): string {
  const parts: string[] = [];
  if (typeof msg.content === "string") {
    if (msg.content.length > 0) parts.push(msg.content);
  } else if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (block && typeof block === "object" && "text" in block && typeof block.text === "string") {
        parts.push(block.text);
      } else {
        parts.push(JSON.stringify(block));
      }
    }
  }
  if (Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
    for (const call of msg.toolCalls) {
      const rec = call as unknown as Record<string, unknown>;
      const rawArgs = rec.input ?? rec.arguments ?? rec.args ?? {};
      const argsStr = typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs);
      parts.push(`[tool_call ${call.name}] ${argsStr}`);
    }
  }
  return parts.join("\n");
}

export function readSanitizedReceipts(workspace: string): {
  verdict: ReceiptChainVerifyVerdict;
  receipts: ReplayReceiptRow[];
} {
  const verdict = verifyReceiptChainSync(workspace);
  const file = receiptsPath(workspace);
  const receipts: ReplayReceiptRow[] = [];
  if (existsSync(file)) {
    try {
      const raw = readFileSync(file, "utf8");
      for (const line of raw.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const row = JSON.parse(trimmed) as Partial<Receipt> & Record<string, unknown>;
          const effectId =
            typeof row.effectId === "string"
              ? row.effectId
              : typeof row.id === "string"
                ? row.id
                : "";
          const kind =
            typeof row.kind === "string"
              ? row.kind
              : typeof row.tool === "string"
                ? row.tool
                : "effect";
          const target =
            typeof row.target === "string"
              ? row.target
              : typeof row.summary === "string"
                ? row.summary
                : "";
          const ts =
            typeof row.ts === "string"
              ? row.ts
              : typeof row.at === "string"
                ? row.at
                : typeof row.at === "number"
                  ? new Date(row.at).toISOString()
                  : "";
          receipts.push({
            seq: typeof row.seq === "number" ? row.seq : receipts.length + 1,
            id: typeof row.id === "string" ? row.id : effectId,
            effectId: maskSecrets(effectId),
            kind: maskSecrets(kind),
            target: maskSecrets(target),
            hash: typeof row.hash === "string" ? row.hash : "",
            ts,
          });
        } catch {
          /* malformed line is already captured by verifyReceiptChainSync */
        }
      }
    } catch {
      /* unreadable file is already captured by verifyReceiptChainSync */
    }
  }
  return { verdict, receipts };
}

export function readWorkspaceDiffs(workspace: string): {
  diff: string;
  files: number;
  truncated: boolean;
} {
  try {
    const journal = reloadFromDisk(workspace);
    if (!journal || !Array.isArray(journal.entries) || journal.entries.length === 0) {
      return { diff: "", files: 0, truncated: false };
    }
    const turnDiff = computeTurnDiff(journal.entries);
    return {
      diff: maskSecrets(turnDiff.diff),
      files: turnDiff.files,
      truncated: turnDiff.truncated,
    };
  } catch {
    return { diff: "", files: 0, truncated: false };
  }
}

function renderUnifiedDiffHtml(diff: string): string {
  if (!diff.trim()) {
    return `<p class="muted">No recorded file diffs in this workspace.</p>`;
  }
  const lines = maskSecrets(diff).split("\n");
  const rendered = lines
    .map((line) => {
      const escaped = escapeHtml(line);
      if (line.startsWith("+++") || line.startsWith("---")) {
        return `<span class="diff-meta">${escaped}</span>`;
      }
      if (line.startsWith("@@")) {
        return `<span class="diff-hunk">${escaped}</span>`;
      }
      if (line.startsWith("+")) {
        return `<span class="diff-add">${escaped}</span>`;
      }
      if (line.startsWith("-")) {
        return `<span class="diff-del">${escaped}</span>`;
      }
      return `<span class="diff-ctx">${escaped}</span>`;
    })
    .join("\n");
  return `<pre class="diff-block"><code>${rendered}</code></pre>`;
}

export function exportSessionReplayHtml(opts: SessionReplayOptions): SessionReplayResult {
  const workspace = path.resolve(opts.workspace);
  const store = new SessionStore(workspace);
  let sessionId: string;
  let sessionTitle: string;
  let sessionCreated: string;
  let sessionUpdated: string;
  let messages: ChatMsg[];

  try {
    const info = opts.sessionId ? store.getSession(opts.sessionId) : store.latestSession();
    if (!info) {
      throw new Error(
        opts.sessionId
          ? `session not found: ${opts.sessionId}`
          : "no sessions found in workspace",
      );
    }
    sessionId = info.id;
    sessionTitle = opts.title ?? info.title ?? "HorizonCode Session";
    sessionCreated = info.created;
    sessionUpdated = info.updated;
    messages = store.history(info.id);
  } finally {
    store.close();
  }

  const { verdict, receipts } = readSanitizedReceipts(workspace);
  const cpLoad = listCheckpoints(workspace);
  const sessionCheckpoints = cpLoad.checkpoints.filter((c) => c.sessionId === sessionId);
  const checkpoints: CheckpointRecord[] =
    sessionCheckpoints.length > 0 ? sessionCheckpoints : cpLoad.checkpoints;
  const diffs = readWorkspaceDiffs(workspace);

  const chainBadgeClass = verdict.ok ? "badge-ok" : "badge-fail";
  const chainSummaryText = verdict.refusal
    ? `REFUSED (${verdict.refusal})`
    : verdict.ok
      ? `VERIFIED OK (${verdict.count} receipt${verdict.count === 1 ? "" : "s"})`
      : `BROKEN at seq ${verdict.brokenAt ?? "?"} (${verdict.count} verified)`;

  const turnsHtml =
    messages.length === 0
      ? `<p class="muted">No messages recorded in this session.</p>`
      : messages
          .map((msg, idx) => {
            const role = safeText(String(msg.role));
            const roleClass =
              msg.role === "user"
                ? "role-user"
                : msg.role === "assistant"
                  ? "role-assistant"
                  : "role-tool";
            const body = safeText(flattenMessageContent(msg));
            return `<article class="turn ${roleClass}">
  <header class="turn-head">
    <span class="role-badge">${role}</span>
    <span class="turn-idx">#${idx + 1}</span>
  </header>
  <pre class="turn-body">${body}</pre>
</article>`;
          })
          .join("\n");

  const receiptsHtml =
    receipts.length === 0
      ? `<p class="muted">No receipts in <code>.hz/state/kernel/receipts.jsonl</code>.</p>`
      : `<div class="table-wrap"><table>
  <thead><tr><th>Seq</th><th>Effect ID</th><th>Kind</th><th>Target</th><th>Digest</th></tr></thead>
  <tbody>
${receipts
  .map(
    (r) =>
      `    <tr><td>${r.seq}</td><td><code>${safeText(r.effectId)}</code></td><td>${safeText(r.kind)}</td><td>${safeText(r.target)}</td><td><code>${safeText(r.hash.slice(0, 16))}</code></td></tr>`,
  )
  .join("\n")}
  </tbody>
</table></div>`;

  const checkpointsHtml =
    checkpoints.length === 0
      ? `<p class="muted">No checkpoints recorded.</p>`
      : `<ul class="timeline">
${checkpoints
  .map((cp) => {
    const when = Number.isFinite(cp.at) ? new Date(cp.at).toISOString() : "";
    const label = cp.label.trim() ? safeText(cp.label) : "(no label)";
    return `  <li class="tl-item">
    <div class="tl-meta"><code>${safeText(cp.id)}</code> &middot; ${safeText(when)} &middot; msg #${cp.messageIndex} &middot; ${cp.changes.length} change(s)</div>
    <div class="tl-label">${label}</div>
  </li>`;
  })
  .join("\n")}
</ul>`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeText(sessionTitle)} — HorizonCode Session Replay</title>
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
    --add-bg: rgba(46, 160, 67, 0.16);
    --del-bg: rgba(248, 81, 73, 0.16);
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font-family: var(--sans); line-height: 1.5; }
  .wrap { max-width: 1060px; margin: 0 auto; padding: 28px 20px 64px; }
  header.hero { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 20px 24px; margin-bottom: 24px; }
  h1 { margin: 0 0 8px; font-size: 1.45rem; }
  h2 { margin: 28px 0 12px; font-size: 1.1rem; border-bottom: 1px solid var(--border); padding-bottom: 6px; }
  .meta-row { display: flex; flex-wrap: wrap; gap: 12px; font-size: 0.85rem; color: var(--muted); }
  .badge { display: inline-block; padding: 2px 10px; border-radius: 999px; font-weight: 600; font-size: 0.78rem; font-family: var(--mono); }
  .badge-ok { background: rgba(63, 185, 80, 0.18); color: var(--ok); border: 1px solid rgba(63, 185, 80, 0.4); }
  .badge-fail { background: rgba(248, 81, 73, 0.18); color: var(--fail); border: 1px solid rgba(248, 81, 73, 0.4); }
  .turn { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; margin-bottom: 12px; overflow: hidden; }
  .turn-head { display: flex; justify-content: space-between; align-items: center; padding: 8px 14px; border-bottom: 1px solid var(--border); font-size: 0.8rem; color: var(--muted); }
  .role-badge { font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; font-family: var(--mono); }
  .role-user .role-badge { color: var(--accent); }
  .role-assistant .role-badge { color: var(--ok); }
  .role-tool .role-badge { color: #d29922; }
  pre.turn-body, pre.diff-block { margin: 0; padding: 14px; overflow-x: auto; font-family: var(--mono); font-size: 0.84rem; white-space: pre-wrap; word-break: break-word; }
  pre.diff-block { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; white-space: pre; }
  .diff-add { display: block; background: var(--add-bg); color: #aff5b4; }
  .diff-del { display: block; background: var(--del-bg); color: #ffdcd7; }
  .diff-hunk { display: block; color: var(--accent); }
  .diff-meta { display: block; color: var(--muted); font-weight: 600; }
  .diff-ctx { display: block; color: var(--text); }
  .table-wrap { overflow-x: auto; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; }
  table { width: 100%; border-collapse: collapse; font-size: 0.84rem; }
  th, td { text-align: left; padding: 8px 12px; border-bottom: 1px solid var(--border); }
  th { color: var(--muted); font-weight: 600; }
  code { font-family: var(--mono); font-size: 0.85em; }
  .timeline { list-style: none; padding: 0; margin: 0; display: grid; gap: 10px; }
  .tl-item { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 10px 14px; }
  .tl-meta { font-size: 0.8rem; color: var(--muted); margin-bottom: 4px; }
  .muted { color: var(--muted); font-size: 0.9rem; }
</style>
</head>
<body>
<main class="wrap">
  <header class="hero">
    <h1>${safeText(sessionTitle)}</h1>
    <div class="meta-row">
      <span>Session: <code>${safeText(sessionId)}</code></span>
      <span>Created: ${safeText(sessionCreated)}</span>
      <span>Updated: ${safeText(sessionUpdated)}</span>
      <span>Turns: ${messages.length}</span>
      <span class="badge ${chainBadgeClass}">Receipt Chain: ${safeText(chainSummaryText)}</span>
    </div>
  </header>

  <section id="receipt-chain">
    <h2>Receipt Chain Integrity</h2>
    <p class="muted">Status: <span class="badge ${chainBadgeClass}">${safeText(chainSummaryText)}</span></p>
    ${receiptsHtml}
  </section>

  <section id="transcript">
    <h2>Session Transcript (${messages.length})</h2>
    ${turnsHtml}
  </section>

  <section id="diffs">
    <h2>Diff Review &amp; Changes (${diffs.files} file${diffs.files === 1 ? "" : "s"})</h2>
    ${renderUnifiedDiffHtml(diffs.diff)}
  </section>

  <section id="checkpoints">
    <h2>Checkpoint Timeline (${checkpoints.length})</h2>
    ${checkpointsHtml}
  </section>
</main>
</body>
</html>
`;

  if (opts.outPath) {
    // Ruling 1161: under EffectHost-on refuse ambient Bun outPath write (use `hzcode share` OwnerLog **1160**).
    if (effectHostKernelMode(process.env) !== "off") {
      throw new Error(
        "[effect-host-kernel] exportSessionReplayHtml({ outPath }) refused: ambient Bun write blocked under EffectHost; use hzcode share",
      );
    }
    const resolvedOut = path.resolve(opts.outPath);
    // P0-3/1042: Bun R170 fence when replay HTML lands under workspace state (EffectHost off only).
    withEffectR170BunMutationFenceSyncForStateFile(resolvedOut, () => {
      mkdirSync(path.dirname(resolvedOut), { recursive: true });
      writeFileSync(resolvedOut, html, "utf8");
    });
  }

  return {
    sessionId,
    title: maskSecrets(sessionTitle),
    turnCount: messages.length,
    receiptCount: verdict.count || receipts.length,
    receiptChainOk: verdict.ok,
    checkpointCount: checkpoints.length,
    diffFileCount: diffs.files,
    html,
    outPath: opts.outPath ? path.resolve(opts.outPath) : undefined,
  };
}
