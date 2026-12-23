/**
 * `write` — create or overwrite a file.
 *
 * The effect goes through `atomic-write.ts` (temp file in the same directory,
 * fsync, rename, post-rename identity proof) and the descriptor it writes to is
 * re-verified against the kernel state directory before a byte lands — see the
 * header of ./verified-open.ts for why, and for the named residuals.
 *
 * The guard runs on the RESOLVED target (`resolveRealTarget`): a file-level or
 * directory-level symlink cannot turn a policy "inside" decision into an
 * outside write, the approval text names the resolved path when it differs from
 * the requested spelling, and the effect refuses if the target's resolution
 * moves between the guard/approval window and the write.
 *
 * Two guards exist because this is the most destructive tool in the set:
 *
 *   - STALENESS across the approval window: the target's identity is snapshotted
 *     before the guard/approval and re-checked immediately before the effect. A
 *     file a human (or another tool) changed while the approval prompt was up is
 *     a `HZ_PRECONDITION_FAILED` refusal, never a silent overwrite. This is the
 *     same TOCTOU that `edit` closes with a sha256 preimage; `write` has no
 *     preimage of its own (it may be creating the file), so identity + mtime +
 *     size is the evidence. Named residual: a same-second, same-size edit on a
 *     coarse-mtime filesystem is not distinguishable here.
 *   - BINARY / NON-UTF-8 refusal: overwriting a PNG, an artifact or a Latin-1
 *     source file with UTF-8 text destroys bytes nothing can restore. Both checks
 *     are bypassable with `force: true`, which is the caller taking
 *     responsibility for the replacement.
 */

import { lstat, mkdir, readFile, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import path from "node:path";
import type { GuardAction, Tool, ToolContext, ToolResult } from "../contracts";
import { sha256Hex } from "../core/canon";
import { withBunMutationDiskCriticalSection } from "../core/effect-r170-bun-mutation-fence";
import {
  captureWorkspaceBinding,
  isWorkspaceBindingError,
  refuseWorkspaceIdentityDrift,
} from "../core/workspace-binding";
import { checkpointDirtyPathBeforeEdit, formatLintFixCommitSuffix } from "../core/git-dirty-checkpoint";
import { isSamePath } from "../core/path-containment";
import { realpathish } from "../core/paths";
import { guardEffectivelyAllows } from "../core/guard-g1-wire";
import { tunnelPermissionError } from "../core/guards/defect-tunnel";
import { isRefused, writeAtomic } from "./atomic-write";
import { recordChangeGuarded } from "./change-journal";
import { isBinary, relPath, resolveRealTarget } from "./helpers";
import { restoreBom, specialFileKind, stripBom } from "./file-safety";
import { detectLineEnding, normalizeLineEndings } from "./line-endings";
import { noteRead, wasRead } from "./read-ledger";
import { noteToolContext } from "./repo-map-context";
import { protectedTargetRefusal } from "./verified-open";

// Re-exported so existing importers keep working after the verification code was
// split into its own module (`verified-open.ts`).
export { openVerifiedWrite, type VerifiedWrite } from "./verified-open";

function fail(error: string): ToolResult {
  return { ok: false, output: "", error };
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * E-1: the same default-on dirty checkpoint `edit` takes before its write.
 * Pre-existing dirt on this path is committed first so an overwrite cannot
 * destroy unrecoverable work (`HZ_GIT_DIRTY_COMMIT_BEFORE_EDIT=0` opts out).
 * No dirt → no commit. Mirrors edit.ts exactly.
 */
function dirtyCheckpointPrefix(ctx: ToolContext, rel: string): string {
  const cp = checkpointDirtyPathBeforeEdit(ctx.workspace, rel);
  if (cp.committed && cp.notice) return `${cp.notice}\n`;
  if (cp.error) return `[git checkpoint failed: ${cp.error}]\n`;
  return "";
}

/** Lines in `content`, not counting the trailing newline of the final line. */
export function countLines(content: string): number {
  if (content === "") return 0;
  return content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
}

/** The staleness snapshot: what the path named before anyone was asked to approve. */
interface Snapshot {
  exists: boolean;
  dev?: number;
  ino?: number;
  size?: number;
  mtimeMs?: number;
}

async function snapshot(resolved: string): Promise<Snapshot> {
  const st: Stats | undefined = await stat(resolved).catch(() => undefined);
  if (st === undefined) return { exists: false };
  return { exists: true, dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs };
}

/** A human-readable description of what moved, for the refusal message. */
function describeChange(before: Snapshot, after: Snapshot): string {
  if (!before.exists && after.exists) return "created by another process while awaiting approval";
  if (before.exists && !after.exists) return "deleted while awaiting approval";
  if (before.ino !== after.ino) return "replaced by another process while awaiting approval";
  return `modified while awaiting approval (${String(before.size)} -> ${String(after.size)} bytes)`;
}

/** True when the buffer is valid UTF-8: decode and re-encode must be lossless. */
function isUtf8(buf: Uint8Array): boolean {
  // Decode as UTF-8 and re-encode: a lossless round-trip means the bytes were
  // valid UTF-8. The original bytes are wrapped as a Buffer view (over the same
  // backing store, no copy) so the comparison typechecks under both the
  // @types/bun and @types/node `Buffer.from` overloads.
  const original = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  return Buffer.from(original.toString("utf8"), "utf8").equals(original);
}

export const writeTool: Tool = {
  guardAction(args, workspace) {
    const p = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : "";
    return p ? { kind: "fs.write", target: path.resolve(workspace, p) } : undefined;
  },

  name: "write",
  description: "Create or overwrite a file, creating parent directories as needed.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path to write." },
      content: { type: "string", description: "Full file content." },
      force: {
        type: "boolean",
        description: "Overwrite a binary or non-UTF-8 file. Without it such a target is refused.",
      },
    },
    required: ["path", "content"],
  },

  // NF-072: a mutating tool — an exclusive call is its own barrier in a batch.
  concurrencyClass: "exclusive",

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    try {
      if (ctx.signal?.aborted) return fail("aborted");
      // B-2: record the write target as "files in context".
      noteToolContext(ctx.sessionId, args);
      if (typeof args.path !== "string" || args.path === "") return fail("path is required");
      if (typeof args.content !== "string") return fail("content is required");
      const force = args.force === true;

      const content = args.content;
      // The guard must classify where the bytes would REALLY land: a symlink
      // (file or parent directory) otherwise lets a policy "inside" decision
      // authorize a write outside the workspace. `real` is the resolved target
      // for an existing file, or the resolved parent for a new one.
      const target = resolveRealTarget(ctx.cwd, args.path, ctx.workspace);
      const resolved = target.requested;
      const real = target.real;
      const rel = relPath(ctx.cwd, resolved);
      // Name the resolved destination in the approval text whenever it differs
      // from the requested spelling, so a human sees the real path they approve.
      const targetNote = real === resolved ? "" : `; resolves to ${real}`;
      const lines = countLines(content);
      const bytes = Buffer.byteLength(content, "utf8");

      const action: GuardAction = { kind: "fs.write", target: real };
      const wsBindingCap = await captureWorkspaceBinding(ctx.workspace);
      if (isWorkspaceBindingError(wsBindingCap)) return fail(wsBindingCap.error);
      const wsBinding = wsBindingCap;
      const beforeGuard = await snapshot(real);
      const decision = await ctx.guard(action);
      if (decision.decision === "deny") {
        return fail(`denied by policy${decision.reason ? `: ${decision.reason}` : ""}`);
      }
      if (decision.decision === "ask" && !guardEffectivelyAllows(decision)) {
        const approved = await ctx.approve(
          {
            title: `Write ${rel}`,
            detail: `${lines} lines, ${bytes} bytes${targetNote}`,
            kind: "fs.write",
          },
          action,
        );
        if (!approved) return fail("declined by user");
      }
      if (ctx.signal?.aborted) return fail("aborted");

      // Where the effect would land, decided AFTER the approval window and before
      // anything is read or written. Re-resolve the requested path: a racer that
      // swapped it for a symlink while the human was deciding must not redirect
      // the bytes to a path the policy never classified. The refusal names both
      // the requested path and where it now resolves.
      const effectReal = realpathish(resolved);
      if (!isSamePath(effectReal, real)) {
        return fail(
          `HZ_PRECONDITION_FAILED: write refused: ${resolved} now resolves to ${effectReal} ` +
            `(the approved target was ${real}); nothing was written`,
        );
      }
      // A racer that swapped a path component for a symlink into the kernel state
      // directory is caught here too; the refusal names both paths.
      const refused = await protectedTargetRefusal(resolved, effectReal, ctx);
      if (refused !== undefined) return fail(refused);
      const wsDrift = await refuseWorkspaceIdentityDrift(ctx.workspace, wsBinding);
      if (wsDrift !== undefined) return fail(wsDrift);

      // Cross-process (core/file-lock.ts): snapshot check -> write -> journal is one
      // critical section per target file, taken AFTER approval. A second process that
      // changed the file first is reported by the snapshot check, never clobbered.
      let outLines = 0;
      let outBytes = 0;
      let checkpointNote = "";
      const locked = await withBunMutationDiskCriticalSection(ctx.workspace, real, async (): Promise<ToolResult | undefined> => {
        // Staleness across the window in which the user was deciding (docs/09 §8.2's
        // rule, extended to `write`): a concurrent change is a Conflict, not a
        // silent overwrite with "success".
        const afterApproval = await snapshot(real);
        if (
          beforeGuard.exists !== afterApproval.exists ||
          beforeGuard.ino !== afterApproval.ino ||
          beforeGuard.size !== afterApproval.size ||
          beforeGuard.mtimeMs !== afterApproval.mtimeMs
        ) {
          return fail(
            `HZ_PRECONDITION_FAILED: write refused: preimage changed: ${rel} ` +
              `(${describeChange(beforeGuard, afterApproval)}; re-read the file and retry)`,
          );
        }

        // Read-before-write (audit finding 2): a file that already exists is only
        // replaced when this session has read it. `write` keeps no preimage of its
        // own, so without this the model can destroy content it never saw.
        if (beforeGuard.exists && !force && !wasRead(ctx, real)) {
          return fail(
            `HZ_PRECONDITION_FAILED: write refused: ${rel} already exists and this session has not read it; ` +
              `read it first, or pass force:true to replace it wholesale`,
          );
        }

        // What the overwrite would destroy, and what undo would restore. Only the
        // pre-existing content matters; the create path has nothing to lose.
        let preimageText: string | null = null;
        let preimageUnreadable = false;
        let preimageHasBom = false;
        if (beforeGuard.exists) {
          const existingSt = await stat(real).catch(() => undefined);
          if (existingSt !== undefined) {
            if (existingSt.isDirectory()) {
              return fail(`refusing to write directory: ${rel}`);
            }
            const special = specialFileKind(existingSt);
            if (special !== undefined) {
              return fail(`refusing to write ${special}: ${rel}`);
            }
          }
          let preimage: Buffer | undefined;
          try {
            preimage = await readFile(real);
          } catch {
            preimage = undefined; // unreadable (a directory, a device, permissions)
          }
          if (preimage !== undefined) {
            const binary = isBinary(preimage);
            if (binary || !isUtf8(preimage)) {
              if (!force) {
                return fail(
                  binary
                    ? `binary file (contains a NUL byte): ${rel}; pass force:true to overwrite it`
                    : `not valid UTF-8: ${rel}; overwriting would corrupt the encoding — pass force:true to proceed`,
                );
              }
              preimageUnreadable = true;
            } else {
              preimageText = preimage.toString("utf8");
              preimageHasBom = stripBom(preimageText).hasBom;
            }
          } else {
            // Unreadable (a directory, a device, permissions): the checks never ran
            // here, the write proceeds, and undo records that bytes cannot come back.
            preimageUnreadable = true;
          }
        }

        // Line-ending normalisation (FEAT-001), additive and byte-identical to
        // today for pure-LF content (the common case). The content's own detected
        // ending wins; only when OVERWRITING a file whose readable preimage is
        // CRLF and the new content did not itself choose CRLF do we keep CRLF, so
        // a round-trip of model-emitted LF text does not flip an existing CRLF
        // file to LF wholesale. New files take the content's own ending (LF by
        // default) -- HorizonCode does not gate on os.EOL.
        const contentEnding = detectLineEnding(content);
        const eol = contentEnding === "\n" && preimageText !== null && detectLineEnding(preimageText) === "\r\n" ? "\r\n" : contentEnding;
        const toWrite = restoreBom(normalizeLineEndings(content, eol), preimageHasBom);
        outLines = countLines(toWrite);
        outBytes = Buffer.byteLength(toWrite, "utf8");

        // E-1 dirty checkpoint: commit the dirt this overwrite would replace
        // while the per-file lock is held, before any byte is written.
        checkpointNote = dirtyCheckpointPrefix(ctx, rel);

        await mkdir(path.dirname(real), { recursive: true });
        // Ruling 1056: pass guard-time leaf pin into writeAtomic when overwriting.
        const expectedLeaf =
          beforeGuard.exists && beforeGuard.dev !== undefined && beforeGuard.ino !== undefined
            ? { dev: beforeGuard.dev, ino: beforeGuard.ino }
            : undefined;
        // Ruling 1061: pin parent directory after mkdir for writeAtomic expectedParent.
        let expectedParent: { dev: Stats["dev"]; ino: Stats["ino"] } | undefined;
        try {
          const parentSt = await lstat(path.dirname(real));
          expectedParent = { dev: parentSt.dev, ino: parentSt.ino };
        } catch {
          expectedParent = undefined;
        }
        const outcome = await writeAtomic(real, toWrite, ctx, real, wsBinding, expectedLeaf, expectedParent);
        if (isRefused(outcome)) return fail(outcome.refusal);

        // D-4: journal the path whose bytes changed (the real target), not the
        // lexical spelling that may be a symlink. Undo then reverses the effect.
        await recordChangeGuarded(ctx.sessionId, {
          path: real,
          workspace: ctx.workspace,
          rel,
          before: preimageText,
          ...(preimageUnreadable ? { beforeUnreadable: true } : {}),
          afterSha256: sha256Hex(toWrite),
          at: Date.now(),
          tool: "write",
        });

        return undefined;
      }).catch((e: unknown) => {
        tunnelPermissionError(e);
        return fail(msg(e));
      });
      if (locked !== undefined) return locked;

      // The session authored (and verified, by re-reading) this content, so the
      // path counts as known: overwriting your own work is not the "never saw
      // it" hazard the gate targets.
      noteRead(ctx, real);
      // E-1 residual: opt-in lint-fix commit after write of a recently linted path.
      const lintFixNote = formatLintFixCommitSuffix(ctx.sessionId, ctx.workspace, rel);
      return {
        ok: true,
        output: `${checkpointNote}Wrote ${outLines} lines (${outBytes} bytes) to ${rel}${lintFixNote}`,
      };
    } catch (e) {
      tunnelPermissionError(e);
      return fail(msg(e));
    }
  },
};
