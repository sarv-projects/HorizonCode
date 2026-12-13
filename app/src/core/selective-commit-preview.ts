/**
 * selective-commit-preview.ts — read-only would-commit preview (ruling **1288**).
 *
 * The first slice of selective commit (oh-my-pi steal): attribute every
 * journaled change to the agent or to foreign edits, and show exactly what a
 * selective commit WOULD include. This module writes nothing and runs no
 * git subprocess — the actual commit write remains a kernel OwnerLog route
 * (git is ArbitraryFs today, refuse-before-spawn).
 *
 * Attribution rule (per file, entries collapsed earliest-baseline ->
 * last-entry): the file is `agent-only` iff the current on-disk sha256
 * equals the last entry's `afterSha256` (nobody else touched it since).
 * Any later foreign edit makes it `mixed` (shown, never would-commit — a
 * commit would sweep the foreign lines in). Lost preimages and missing
 * files are `unattributable`.
 */

import { readFileSync } from "node:fs";
import { sha256Hex } from "../contracts";
import type { ChangeEntry } from "../tools/change-journal";
import { reloadFromDisk } from "../tools/change-journal";
import { diffLines } from "./vcs-line-diff";

export type SelectiveCommitFileStatus = "agent-only" | "mixed" | "unattributable";

export interface SelectiveCommitHunkLine {
  kind: "add" | "del";
  text: string;
}

export interface SelectiveCommitHunk {
  /** 1-based first line in the baseline (before) the hunk touches. */
  oldStart: number;
  /** 1-based first line in the current content the hunk produces. */
  newStart: number;
  lines: SelectiveCommitHunkLine[];
}

export interface SelectiveCommitFile {
  rel: string;
  resolved: string;
  status: SelectiveCommitFileStatus;
  /** True when the file's baseline is "did not exist" (agent created it). */
  created: boolean;
  /** Hunks from baseline to current content (empty when unattributable). */
  hunks: SelectiveCommitHunk[];
  /** True iff status is agent-only AND there is a net change. */
  wouldCommit: boolean;
  reason: string;
}

export interface SelectiveCommitPreview {
  files: SelectiveCommitFile[];
  wouldCommitCount: number;
}

interface FileAccum {
  resolved: string;
  rel: string;
  before: string | null;
  preimageLost: boolean;
  created: boolean;
  lastAfterSha256: string;
}

function groupEntries(entries: readonly ChangeEntry[]): FileAccum[] {
  const byPath = new Map<string, FileAccum>();
  const order: string[] = [];
  const sorted = [...entries].sort((a, b) => a.at - b.at);
  for (const entry of sorted) {
    const existing = byPath.get(entry.path);
    const lost = entry.nonRestorable === true || entry.beforeUnreadable === true;
    if (existing === undefined) {
      byPath.set(entry.path, {
        resolved: entry.path,
        rel: entry.rel,
        before: lost ? null : entry.before,
        preimageLost: lost,
        created: !lost && entry.before === null,
        lastAfterSha256: entry.afterSha256,
      });
      order.push(entry.path);
    } else {
      existing.rel = entry.rel;
      existing.lastAfterSha256 = entry.afterSha256;
    }
  }
  return order.map((p) => byPath.get(p) as FileAccum);
}

function hunksFromDiff(before: string, after: string): SelectiveCommitHunk[] {
  const ops = diffLines(before, after);
  const hunks: SelectiveCommitHunk[] = [];
  let oldLine = 1;
  let newLine = 1;
  let current: SelectiveCommitHunk | null = null;
  for (const op of ops) {
    if (op.kind === "equal") {
      current = null;
      oldLine += 1;
      newLine += 1;
      continue;
    }
    if (current === null) {
      current = { oldStart: oldLine, newStart: newLine, lines: [] };
      hunks.push(current);
    }
    if (op.kind === "delete") {
      current.lines.push({ kind: "del", text: op.text });
      oldLine += 1;
    } else {
      current.lines.push({ kind: "add", text: op.text });
      newLine += 1;
    }
  }
  return hunks;
}

/**
 * Attribute journal entries against current on-disk content. `readCurrent`
 * returns the file's current UTF-8 content or null when missing/unreadable.
 */
export function previewSelectiveCommit(
  entries: readonly ChangeEntry[],
  readCurrent: (resolved: string) => string | null,
): SelectiveCommitPreview {
  const files: SelectiveCommitFile[] = [];
  for (const acc of groupEntries(entries)) {
    if (acc.preimageLost) {
      files.push({
        rel: acc.rel,
        resolved: acc.resolved,
        status: "unattributable",
        created: false,
        hunks: [],
        wouldCommit: false,
        reason: "preimage not restorable (nonRestorable/beforeUnreadable); cannot attribute lines",
      });
      continue;
    }
    const current = readCurrent(acc.resolved);
    if (current === null) {
      files.push({
        rel: acc.rel,
        resolved: acc.resolved,
        status: "unattributable",
        created: acc.created,
        hunks: [],
        wouldCommit: false,
        reason: "file missing on disk; cannot attribute current content",
      });
      continue;
    }
    const hunks = hunksFromDiff(acc.before ?? "", current);
    if (sha256Hex(current) !== acc.lastAfterSha256) {
      files.push({
        rel: acc.rel,
        resolved: acc.resolved,
        status: "mixed",
        created: acc.created,
        hunks,
        wouldCommit: false,
        reason: "modified after the last agent change; a commit would include foreign edits",
      });
      continue;
    }
    files.push({
      rel: acc.rel,
      resolved: acc.resolved,
      status: "agent-only",
      created: acc.created,
      hunks,
      wouldCommit: hunks.length > 0,
      reason: hunks.length > 0 ? "only agent changes since the baseline" : "no net change (reverted)",
    });
  }
  return { files, wouldCommitCount: files.filter((f) => f.wouldCommit).length };
}

/** Human summary: one status line per file plus the would-commit total. */
export function formatSelectiveCommitPreview(preview: SelectiveCommitPreview): string {
  if (preview.files.length === 0) return "selective-commit preview: no agent changes in the journal";
  const lines: string[] = ["selective-commit preview (read-only; nothing written):"];
  for (const f of preview.files) {
    const adds = f.hunks.reduce((n, h) => n + h.lines.filter((l) => l.kind === "add").length, 0);
    const dels = f.hunks.reduce((n, h) => n + h.lines.filter((l) => l.kind === "del").length, 0);
    lines.push(
      `  ${f.rel} [${f.status}]${f.created ? " (created)" : ""} +${adds}/-${dels} — ${f.reason}`,
    );
  }
  lines.push(`would commit: ${preview.wouldCommitCount} file(s)`);
  return lines.join("\n");
}

/** IO wrapper: preview from a workspace journal + current disk bytes. */
export function previewSelectiveCommitForWorkspace(workspace: string): SelectiveCommitPreview {
  const { entries } = reloadFromDisk(workspace);
  return previewSelectiveCommit(entries, (resolved) => {
    try {
      return readFileSync(resolved).toString("utf8");
    } catch {
      return null;
    }
  });
}
