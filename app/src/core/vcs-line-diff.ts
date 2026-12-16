/**
 * vcs-line-diff.ts — pure LCS line diff + unified patch (VCS surface).
 *
 * Zero-dependency replacement for the upstream `similar` crate (HorizonCode
 * xai-hunk-tracker/src/diff.rs). No git subprocess, no filesystem I/O. LCS is
 * bounded: inputs over MAX_DIFF_LINES refuse rather than allocate O(n·m).
 */

export const MAX_DIFF_LINES = 10_000;
/** Cap DP matrix cells (~8 MB Int32Array) so large diffs never allocate ~800 MB 2D arrays. */
export const MAX_DP_CELLS = 2_000_000;

export type DiffOp =
  | { kind: "equal"; text: string }
  | { kind: "insert"; text: string }
  | { kind: "delete"; text: string };

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop(); // trailing newline
  return lines;
}

/** LCS-based line diff. Equal/insert/delete ops reconstruct both sides. */
export function diffLines(before: string, after: string): DiffOp[] {
  const a = splitLines(before);
  const b = splitLines(after);
  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) {
    throw new Error(`HZ_PRECONDITION_FAILED: diff exceeds ${MAX_DIFF_LINES} lines`);
  }

  // Strip common prefix and suffix in O(min(n, m)) before running DP.
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix += 1;

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const ops: DiffOp[] = [];
  for (let k = 0; k < prefix; k += 1) ops.push({ kind: "equal", text: a[k]! });

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);
  const n = aMid.length;
  const m = bMid.length;

  if (n === 0) {
    for (let j = 0; j < m; j += 1) ops.push({ kind: "insert", text: bMid[j]! });
  } else if (m === 0) {
    for (let i = 0; i < n; i += 1) ops.push({ kind: "delete", text: aMid[i]! });
  } else if (n * m > MAX_DP_CELLS) {
    // Bounded linear hunk fallback when DP matrix would exceed MAX_DP_CELLS.
    for (let i = 0; i < n; i += 1) ops.push({ kind: "delete", text: aMid[i]! });
    for (let j = 0; j < m; j += 1) ops.push({ kind: "insert", text: bMid[j]! });
  } else {
    // Flat Int32Array LCS table (n+1)×(m+1).
    const stride = m + 1;
    const dp = new Int32Array((n + 1) * stride);
    for (let i = n - 1; i >= 0; i -= 1) {
      const row = i * stride;
      const nextRow = (i + 1) * stride;
      for (let j = m - 1; j >= 0; j -= 1) {
        dp[row + j] = aMid[i] === bMid[j]
          ? dp[nextRow + j + 1]! + 1
          : Math.max(dp[nextRow + j]!, dp[row + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (aMid[i] === bMid[j]) {
        ops.push({ kind: "equal", text: aMid[i]! });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
        ops.push({ kind: "delete", text: aMid[i]! });
        i += 1;
      } else {
        ops.push({ kind: "insert", text: bMid[j]! });
        j += 1;
      }
    }
    while (i < n) { ops.push({ kind: "delete", text: aMid[i]! }); i += 1; }
    while (j < m) { ops.push({ kind: "insert", text: bMid[j]! }); j += 1; }
  }

  for (let k = a.length - suffix; k < a.length; k += 1) {
    ops.push({ kind: "equal", text: a[k]! });
  }
  return ops;
}

/** Render a unified diff with context lines (git-style `@@` header). */
export function unifiedPatch(
  oldPath: string,
  newPath: string,
  before: string,
  after: string,
  context = 3,
): string {
  const ops = diffLines(before, after);
  if (ops.every((o) => o.kind === "equal")) return "";
  const lines: string[] = [`--- a/${oldPath}`, `+++ b/${newPath}`];
  // Single-hunk patch over the full changed span with context (bounded by ops length).
  const first = Math.max(0, ops.findIndex((o) => o.kind !== "equal") - context);
  let lastChanged = 0;
  for (let k = ops.length - 1; k >= 0; k -= 1) {
    if (ops[k]!.kind !== "equal") { lastChanged = k; break; }
  }
  const last = Math.min(ops.length, lastChanged + context + 1);
  let oldLine = 1;
  let newLine = 1;
  for (let k = 0; k < first; k += 1) {
    if (ops[k]!.kind !== "insert") oldLine += 1;
    if (ops[k]!.kind !== "delete") newLine += 1;
  }
  let oldCount = 0;
  let newCount = 0;
  for (let k = first; k < last; k += 1) {
    if (ops[k]!.kind !== "insert") oldCount += 1;
    if (ops[k]!.kind !== "delete") newCount += 1;
  }
  lines.push(`@@ -${oldLine},${oldCount} +${newLine},${newCount} @@`);
  for (let k = first; k < last; k += 1) {
    const op = ops[k]!;
    const prefix = op.kind === "insert" ? "+" : op.kind === "delete" ? "-" : " ";
    lines.push(`${prefix}${op.text}`);
  }
  return lines.join("\n") + "\n";
}
