/** `read` — read a text file (optionally a line range) with line numbers. */

import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { constants as fsConstants, existsSync } from "node:fs";
import path from "node:path";
import type { GuardAction, Tool, ToolContext, ToolResult } from "../contracts";
import { ARTIFACT_MAX_BYTES, isArtifactUri, isContained, parseArtifactUri, resolveArtifactPath } from "../core/artifact-uri";
import { blobBodyPath } from "../core/blobs";
import { guardEffectivelyAllows } from "../core/guard-g1-wire";
import { tunnelPermissionError } from "../core/guards/defect-tunnel";
import { blobsDir, spillDir } from "../core/paths";
import { sameDevIno } from "../core/sandbox-fd-verify";
import { isBinary, relPath, resolvePath } from "./helpers";
import { anchorAt } from "./hashline";
import { specialFileKind } from "./file-safety";
import { parseNotebook, renderNotebookForRead } from "./notebook-codec";
import { noteRead, noteReadContent } from "./read-ledger";
import { noteToolContext } from "./repo-map-context";
import { renderStructuralSummary, structuralSummary } from "./read-summary";

const MAX_LINES = 2000;
const MAX_BYTES = 200 * 1024;
const MAX_BATCH_PATHS = 20;
/** Refuse to load files bigger than this whole; the output cap is far smaller. */
export const MAX_FILE_BYTES = 32 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

/**
 * Bounded chunked read capped at `byteCap + 1` bytes so a file growing after
 * `fh.stat()` can never exceed the memory budget.
 */
export async function readFileHandleBounded(
  fh: Pick<FileHandle, "read">,
  byteCap: number,
  rel: string,
): Promise<{ ok: true; buf: Buffer } | { ok: false; error: string }> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let position = 0;
  const limitPlusOne = byteCap + 1;
  while (totalBytes < limitPlusOne) {
    const toRead = Math.min(READ_CHUNK_BYTES, limitPlusOne - totalBytes);
    const chunk = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await fh.read(chunk, 0, toRead, position);
    if (bytesRead === 0) break;
    totalBytes += bytesRead;
    position += bytesRead;
    if (totalBytes > byteCap) {
      return {
        ok: false,
        error: `file too large to read safely: ${rel} (exceeded ${byteCap} bytes during read)`,
      };
    }
    chunks.push(bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead));
  }
  const buf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
  return { ok: true, buf };
}

function fail(error: string): ToolResult {
  return { ok: false, output: "", error };
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Guard + (when policy says `ask`) approve a read of `resolved`. Returns an error string, or null. */
async function checkAccess(ctx: ToolContext, resolved: string, rel: string): Promise<string | null> {
  const action: GuardAction = { kind: "fs.read", target: resolved };
  const decision = await ctx.guard(action);
  if (decision.decision === "deny") {
    return `denied by policy${decision.reason ? `: ${decision.reason}` : ""}`;
  }
  if (decision.decision === "ask" && !guardEffectivelyAllows(decision)) {
    const ok = await ctx.approve({ title: `Read ${rel}`, detail: resolved, kind: "fs.read" }, action);
    if (!ok) return "declined by user";
  }
  return null;
}

export type ReadBatchItem = {
  path: string;
  ok: boolean;
  output?: string;
  error?: string;
};

/**
   * B-7: resolve an `hz://artifact/<id>` pointer to a local file. Checks the
   * spill store first, then the blob CAS; both are path-contained and the id is
   * a bare 64-hex sha256 (no traversal). Returns undefined for anything invalid
   * or unknown so the caller fails closed. Raw paths never reach this function.
   */
function resolveArtifactForRead(workspace: string, uri: string): string | undefined {
  const parsed = parseArtifactUri(uri);
  if (parsed === undefined) return undefined;
  const spillRoot = spillDir(workspace);
  const spill = resolveArtifactPath(spillRoot, uri);
  if (spill !== undefined && existsSync(spill)) return spill;
  const blobRoot = blobsDir(workspace);
  const blob = blobBodyPath(blobRoot, parsed.id);
  if (blob !== undefined && isContained(blobRoot, blob) && existsSync(blob)) return blob;
  return undefined;
}

async function readOnePath(
  args: Record<string, unknown>,
  ctx: ToolContext,
  pathArg: string,
  maxBytes: number = MAX_BYTES,
): Promise<ToolResult> {
  try {
    if (pathArg === "") return fail("path is required");
    let effectivePath = pathArg;
    let artifactMode = false;
    if (isArtifactUri(pathArg)) {
      const resolvedArtifact = resolveArtifactForRead(ctx.workspace, pathArg);
      if (resolvedArtifact === undefined) return fail(`unknown or invalid artifact: ${pathArg}`);
      effectivePath = resolvedArtifact;
      artifactMode = true;
    }
      // Resolve symlinks BEFORE Guard: the guard must see the path whose bytes
      // will actually be read. Guarding the lexical path while `readFile`
      // follows a symlink is an escape (workspace/link -> /etc/...).
      const lexical = resolvePath(ctx.cwd, effectivePath);
      let resolved = lexical;
      try {
        resolved = await realpath(resolved);
      } catch {
        /* nonexistent: keep the lexical path so the not-found message stays informative */
      }
      const rel = relPath(ctx.cwd, resolved);

      const denied = await checkAccess(ctx, resolved, rel);
      if (denied) return fail(denied);

      // Re-verify realpath after checkAccess (guard/approve) so a symlink swap
      // during the approval window cannot redirect the read.
      try {
        const afterAccess = await realpath(lexical);
        if (afterAccess !== resolved) {
          return fail(
            `HZ_PRECONDITION_FAILED: read refused: ${lexical} now resolves to ${afterAccess} ` +
              `(the approved target was ${resolved}); nothing was read`,
          );
        }
      } catch {
        return fail(`file not found: ${rel}`);
      }

      // A-06: lstat before open on ALL platforms (including Windows where
      // O_NOFOLLOW is omitted) and reject symlinks or non-regular files.
      let preOpenStat;
      try {
        preOpenStat = await lstat(resolved);
      } catch {
        return fail(`file not found: ${rel}`);
      }
      if (preOpenStat.isSymbolicLink()) {
        return fail(`HZ_PRECONDITION_FAILED: read refused: ${rel} became a symlink after authorization`);
      }
      if (preOpenStat.isDirectory()) return fail(`is a directory: ${rel}`);
      if (!preOpenStat.isFile()) {
        const kind = specialFileKind(preOpenStat);
        return fail(kind ? `not a regular file (${kind}): ${rel}` : `not a regular file: ${rel}`);
      }

      const openFlags =
        process.platform !== "win32" && typeof fsConstants.O_NOFOLLOW === "number"
          ? fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
          : fsConstants.O_RDONLY;
      let fh;
      try {
        fh = await open(resolved, openFlags);
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if (code === "EISDIR") return fail(`is a directory: ${rel}`);
        if (code === "ELOOP") {
          return fail(`HZ_PRECONDITION_FAILED: read refused: ${rel} became a symlink after authorization`);
        }
        return fail(`file not found: ${rel}`);
      }
      let buf: Buffer;
      try {
        const st = await fh.stat();
        if (st.isDirectory()) return fail(`is a directory: ${rel}`);
        // FIFOs block forever, devices are unbounded (e.g. /dev/zero) and sockets
        // are not files: only regular files are read.
        if (!st.isFile()) {
          const kind = specialFileKind(st);
          return fail(kind ? `not a regular file (${kind}): ${rel}` : `not a regular file: ${rel}`);
        }
        // A-06: compare (dev, ino) against pre-open lstat when both ino are non-zero;
        // when ino === 0 (Windows NTFS/Bun), re-verify realpath + lstat post-open.
        if (preOpenStat.ino !== 0 && st.ino !== 0) {
          if (!sameDevIno(st, preOpenStat)) {
            return fail(
              `HZ_PRECONDITION_FAILED: read refused: ${rel} changed identity between pre-open check and open; nothing was read`,
            );
          }
        } else {
          let postReal: string;
          let postLstat;
          try {
            postReal = await realpath(lexical);
            postLstat = await lstat(resolved);
          } catch {
            return fail(
              `HZ_PRECONDITION_FAILED: read refused: ${rel} changed identity between pre-open check and open; nothing was read`,
            );
          }
          if (
            postReal !== resolved ||
            postLstat.isSymbolicLink() ||
            !postLstat.isFile() ||
            !sameDevIno(postLstat, st) ||
            postLstat.size !== st.size ||
            postLstat.mtimeMs !== st.mtimeMs ||
            postLstat.birthtimeMs !== st.birthtimeMs
          ) {
            return fail(
              `HZ_PRECONDITION_FAILED: read refused: ${rel} changed identity between pre-open check and open; nothing was read`,
            );
          }
        }
        const byteCap = artifactMode ? ARTIFACT_MAX_BYTES : MAX_FILE_BYTES;
        if (st.size > byteCap) {
          return fail(`file too large to read safely: ${rel} (${st.size} bytes)`);
        }
        const readRes = await readFileHandleBounded(fh, byteCap, rel);
        if ("error" in readRes) return fail(readRes.error);
        buf = readRes.buf;
      } finally {
        await fh.close().catch(() => undefined);
      }
      if (isBinary(buf)) return fail(`binary file (contains a NUL byte): ${rel}`);

      const rawText = buf.toString("utf8");
      let text = rawText;
      if (path.extname(resolved).toLowerCase() === ".ipynb") {
        try {
          const nb = parseNotebook(rawText);
          if (nb) text = renderNotebookForRead(nb);
        } catch {
          // Malformed JSON notebook: fall back to raw text view.
        }
      }
      // B-7: compute the structural summary from the FULL text, before any
      // line/byte truncation below (and before the loop's output cap/spill).
      // Unknown file types return undefined and leave the output unchanged.
      const summary = structuralSummary(text, rel);
      if (text === "") {
        noteRead(ctx, resolved); // an empty file is a fact worth remembering too
        return { ok: true, output: `(empty file) ${rel}` };
      }

      const all = text.split("\n");
      if (all.length > 1 && all[all.length - 1] === "") all.pop(); // trailing newline

      const rawOffset = Number(args.offset);
      const line1 =
        Number.isFinite(rawOffset) && rawOffset !== 0
          ? rawOffset < 0
            ? Math.max(1, all.length + Math.floor(rawOffset) + 1)
            : Math.max(1, Math.floor(rawOffset))
          : 1;
      const start = line1 - 1;
      const wanted = Math.max(1, Math.floor(Number(args.limit) || MAX_LINES));
      const limit = Math.min(wanted, MAX_LINES);

      if (start >= all.length) {
        noteRead(ctx, resolved);
        return { ok: true, output: `(no lines at offset ${start + 1}; file has ${all.length} lines) ${rel}` };
      }

      // Opt-in hashline anchors (ruling 64). Off by default: the default rendering
      // below is byte-identical to before so the prompt cache is unchanged.
      const withAnchors = args.anchors === true;
      const anchorLines = withAnchors ? all.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l)) : null;
      const out: string[] = [];
      let bytes = 0;
      let cutMid = false;
      let byteLimited = false;
      for (let i = start; i < all.length && out.length < limit; i++) {
        const line = all[i].endsWith("\r") ? all[i].slice(0, -1) : all[i];
        const rendered = withAnchors
          ? `${anchorAt(anchorLines as string[], i)}| ${line}`
          : `${String(i + 1).padStart(6, " ")}| ${line}`;
        const size = Buffer.byteLength(rendered, "utf8") + 1;
        const remaining = maxBytes - bytes;
        if (size > remaining) {
          // the byte budget ran out; emit part of this line when there is room
          const cut = Buffer.from(rendered, "utf8").subarray(0, Math.max(0, remaining - 1)).toString("utf8");
          if (cut !== "") {
            out.push(cut);
            bytes += remaining;
            cutMid = true;
          }
          byteLimited = true;
          break;
        }
        out.push(rendered);
        bytes += size;
      }

      const shown = start + out.length;
      let body = out.join("\n");
      if (cutMid) {
        body += `\n[truncated: reached the ${maxBytes} byte limit mid-line]`;
      } else if (byteLimited) {
        body += `\n[truncated: reached the ${maxBytes} byte limit at line ${shown}]`;
      } else if (shown < all.length) {
        body += `\n[truncated: lines ${start + 1}-${shown} of ${all.length}; use offset/limit to continue]`;
      }
      // Show the summary beside the truncation marker so a truncated read still
      // carries the file's shape (imports/declarations/headings/top-level keys).
      // `summary: true` forces it; `summary: false` suppresses it. On a full,
      // unwindowed read the output stays byte-identical to before.
      const wasTruncated = cutMid || byteLimited || shown < all.length || start > 0;
      if (summary !== undefined && (args.summary === true || (args.summary !== false && wasTruncated))) {
        body += `\n${renderStructuralSummary(summary)}`;
      }
      // Only the read tool writes the ledger: whatever the model does next with
      // this file (`write` over it, `edit` with a fuzzy rung), it has now seen it.
      noteRead(ctx, resolved);
      const repeatNotice = noteReadContent(ctx, resolved, `${start + 1}-${shown}`, body);
      return { ok: true, output: repeatNotice ? `${body}
${repeatNotice}` : body };
    } catch (e) {
      tunnelPermissionError(e);
      return fail(msg(e));
    }
}

export const readTool: Tool = {
  guardAction(args, workspace) {
    const p =
      typeof args.path === "string"
        ? args.path.trim()
        : typeof args.file_path === "string"
          ? args.file_path.trim()
          : "";
    if (p) return { kind: "fs.read", target: path.resolve(workspace, p) };
    if (Array.isArray(args.paths)) {
      const resolvedPaths = args.paths
        .filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
        .map((entry) => path.resolve(workspace, entry.trim()));
      if (resolvedPaths.length > 0) {
        const outside = resolvedPaths.find((r) => {
          const rel = path.relative(workspace, r);
          return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
        });
        return {
          kind: "fs.read",
          target: outside ?? resolvedPaths[0]!,
          detail: { paths: resolvedPaths },
        };
      }
    }
    return undefined;
  },

  name: "read",
  description: "Read a text file with line numbers, optionally a line range.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path to read, or an hz://artifact/<id> pointer from a spilled tool result." },
      paths: {
        type: "array",
        items: { type: "string" },
        description:
          "Optional batch: read multiple paths; returns a JSON array of per-path ok/output/error (never fails the whole call on one bad path).",
      },
      offset: {
        type: "number",
        description: "1-based line to start at (default 1). Negative values count from the end (e.g. -100 = last 100 lines).",
      },
      limit: { type: "number", description: `Maximum lines to return (default and cap ${MAX_LINES}).` },
      anchors: {
        type: "boolean",
        description: "Prefix each line with a LINE:abc:def anchor usable by edit start_anchor/end_anchor (default false).",
      },
      summary: {
        type: "boolean",
        description:
          "Structural summary (imports/declarations/headings/top-level keys) for ts/js/py/md/json: shown on truncated reads by default; true forces, false suppresses.",
      },
    },
    // Either `path` or `paths` (batch); execute fails closed if both or neither.
  },

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    // B-2: record the read targets as "files in context" for the repo-map budget.
    noteToolContext(ctx.sessionId, args);
    const pathStr = typeof args.path === "string" ? args.path : "";
    const hasPath = pathStr !== "";
    const pathsArg = args.paths;
    const batchPaths = Array.isArray(pathsArg) ? pathsArg : undefined;
    const hasBatch = batchPaths !== undefined && batchPaths.length > 0;
    if (hasPath && hasBatch) return fail("set either path or paths, not both");
    if (hasBatch) {
      if (batchPaths!.length > MAX_BATCH_PATHS) {
        return fail(`batch read supports at most ${MAX_BATCH_PATHS} paths (got ${batchPaths!.length})`);
      }
      const items: ReadBatchItem[] = [];
      let remainingBytes = MAX_BYTES;
      for (const entry of batchPaths!) {
        if (typeof entry !== "string" || entry === "") {
          items.push({ path: String(entry), ok: false, error: "invalid path entry" });
          continue;
        }
        if (remainingBytes <= 0) {
          items.push({
            path: entry,
            ok: false,
            error: `batch byte budget (${MAX_BYTES} bytes) exhausted`,
          });
          continue;
        }
        const one = await readOnePath(args, ctx, entry, remainingBytes);
        if (one.ok) {
          remainingBytes = Math.max(0, remainingBytes - Buffer.byteLength(one.output, "utf8"));
        }
        items.push({
          path: entry,
          ok: one.ok,
          output: one.ok ? one.output : undefined,
          error: one.ok ? undefined : one.error ?? "read failed",
        });
      }
      return { ok: true, output: JSON.stringify(items, null, 2) };
    }
    if (!hasPath) return fail("path or paths is required");
    return readOnePath(args, ctx, pathStr);
  },
};
