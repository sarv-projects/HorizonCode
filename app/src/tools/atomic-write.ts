/**
 * atomic-write.ts — replace a file's bytes with temp-file + rename.
 *
 * Why this exists: `truncate(0)` followed by `write` through the verified
 * descriptor is NOT atomic. A crash, ENOSPC, OOM-kill or Ctrl-C landing between
 * the two calls leaves the file at ZERO BYTES with the original content gone —
 * and nothing in the tool set restores it (there is no undo/rewind). A sibling
 * temp file plus `rename` is atomic within a filesystem: the target holds either
 * the old bytes or the whole new content, never a prefix of the new content.
 *
 * The verification story is unchanged (see the header of ./write.ts): the temp
 * descriptor is classified against the kernel state directory BEFORE any byte is
 * written, so a target whose directory resolves into `.hz/state/kernel` is still
 * refused, and the tool still writes through a descriptor rather than through a
 * re-resolved path.
 *
 * Named residuals, in the same spirit as the checks in ./write.ts:
 *   - a path component swapped for a symlink AFTER the directory identity check
 *     and BEFORE `rename` is narrowed by the overwrite leaf `(dev,ino)` pin
 *     (**1050**) but full admit-time alias-race TOCTOU remains OPEN;
 *   - the post-rename identity check turns that case into a reported failure
 *     instead of a silent success;
 *   - the rename is atomic, not durable-by-construction: the directory fsync is
 *     best-effort because some filesystems refuse to be opened for sync, and a
 *     power loss immediately after a successful rename may still lose the entry.
 */

import { randomBytes } from "node:crypto";
import { lstat, open, readFile, rename, stat, unlink, type FileHandle } from "node:fs/promises";
import type { Stats } from "node:fs";
import path from "node:path";
import type { LeaseWorkspaceBinding, ToolContext } from "../contracts";
import { refuseWorkspaceIdentityDrift } from "../core/workspace-binding";
import { sameDevIno } from "../core/sandbox-fd-verify";
import { realpathish } from "../core/paths";
import { openVerifiedWrite, protectedTargetRefusal, type VerifiedWrite } from "./verified-open";

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export type AtomicWriteOutcome =
  | { ok: true; openedAs: string; bytes: number }
  | { ok: false; refusal: string };

/**
 * Narrow an outcome to its refusal arm. The native TS7 compiler does not
 * narrow this discriminated union on a bare `!outcome.ok`, so callers that
 * need `outcome.refusal` use this guard to reach the `{ ok: false }` member.
 */
export function isRefused(outcome: AtomicWriteOutcome): outcome is Extract<AtomicWriteOutcome, { ok: false }> {
  return !outcome.ok;
}

/** Same file, by device + inode. `undefined` when either side is missing. */
export function sameIdentity(a: Stats | undefined, b: Stats | undefined): boolean {
  return a !== undefined && b !== undefined && sameDevIno(a, b);
}

/** Best-effort directory fsync so a successful rename survives a crash. */
async function syncDir(dir: string): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(dir, "r");
    await handle.sync();
  } catch {
    // Some filesystems and platforms refuse this; the rename already happened.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Write `content` to `resolved` atomically: verify a sibling temp descriptor,
 * write, fsync, `rename`, then prove the path still names what we wrote.
 *
 * A file-level symlink is FOLLOWED (verify-then-allow, per ./verified-open.ts):
 * the symlink survives and its target receives the bytes, instead of the link
 * being replaced by a regular file.
 *
 * `expectedReal` is the real (symlink-resolved) target the guard approved. When
 * supplied, a target whose resolution moved between the guard/approval window
 * and this effect is a `HZ_PRECONDITION_FAILED` refusal: a path component
 * swapped for a symlink out of the workspace can never redirect the bytes
 * after the policy decided on a different path.
 *
 * `expectedLeaf` (ruling **1056**) is an optional caller pin of the overwrite
 * leaf `(dev,ino)` taken earlier (guard/preimage/snapshot). When supplied, the
 * leaf at write entry must still match — extending **1050**'s pin window back
 * to the caller's earlier observation.
 *
 * `expectedParent` (ruling **1061**) is an optional caller pin of the parent
 * directory `(dev,ino)`. When supplied, the parent at write entry must match
 * and must still match immediately before rename.
 */
export async function writeAtomic(
  resolved: string,
  content: string,
  ctx: ToolContext,
  expectedReal?: string,
  workspaceBindingAtGuard?: LeaseWorkspaceBinding,
  expectedLeaf?: { dev: Stats["dev"]; ino: Stats["ino"] },
  expectedParent?: { dev: Stats["dev"]; ino: Stats["ino"] },
): Promise<AtomicWriteOutcome> {
  if (workspaceBindingAtGuard !== undefined) {
    const drift = await refuseWorkspaceIdentityDrift(ctx.workspace, workspaceBindingAtGuard);
    if (drift !== undefined) return { ok: false, refusal: drift };
  }
  // P0-3/1051: refuse a symlink leaf at the lexical path before following
  // (kernel O_NOFOLLOW / **1033** spirit for Bun writeAtomic).
  {
    const lexicalLeaf = await lstat(resolved).catch(() => undefined);
    if (lexicalLeaf !== undefined && lexicalLeaf.isSymbolicLink()) {
      return {
        ok: false,
        refusal: `HZ_PRECONDITION_FAILED: write refused: ${resolved} is a symlink leaf; nothing was written`,
      };
    }
  }
  // Where the effect would really land, symlinks followed. Checked here as well
  // as at the call site so that every caller inherits the guarantee.
  const target = realpathish(resolved);
  if (expectedReal !== undefined && target !== expectedReal) {
    return {
      ok: false,
      refusal:
        `HZ_PRECONDITION_FAILED: write refused: ${resolved} now resolves to ${target} ` +
        `(the approved target was ${expectedReal}); nothing was written`,
    };
  }
  const refused = await protectedTargetRefusal(resolved, target, ctx);
  if (refused !== undefined) return { ok: false, refusal: refused };

  const dir = path.dirname(target);
  const base = path.basename(target);
  const before = await lstat(target).catch(() => undefined);
  // Ruling 1056: caller-pinned overwrite leaf must still be this inode.
  if (expectedLeaf !== undefined) {
    if (before === undefined) {
      return {
        ok: false,
        refusal:
          `HZ_PRECONDITION_FAILED: write refused: ${resolved} disappeared before write ` +
          `(caller had pinned leaf ${String(expectedLeaf.dev)}:${String(expectedLeaf.ino)}); nothing was written`,
      };
    }
    if (!sameDevIno(before, expectedLeaf)) {
      return {
        ok: false,
        refusal:
          `HZ_PRECONDITION_FAILED: write refused: ${resolved} identity changed before write ` +
          `(expected ${String(expectedLeaf.dev)}:${String(expectedLeaf.ino)}; ` +
          `actual ${String(before.dev)}:${String(before.ino)}); nothing was written`,
      };
    }
  }
  const dirBefore = await stat(dir).catch(() => undefined);
  if (dirBefore === undefined) return { ok: false, refusal: `cannot write ${resolved}: ${dir} is not a directory` };
  // Ruling 1061: caller-pinned parent directory must still be this inode.
  if (expectedParent !== undefined) {
    if (!sameDevIno(dirBefore, expectedParent)) {
      return {
        ok: false,
        refusal:
          `HZ_PRECONDITION_FAILED: write refused: parent of ${resolved} identity changed before write ` +
          `(expected ${String(expectedParent.dev)}:${String(expectedParent.ino)}; ` +
          `actual ${String(dirBefore.dev)}:${String(dirBefore.ino)}); nothing was written`,
      };
    }
  }

  const tmp = path.join(dir, `.${base}.hz-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  let opened: VerifiedWrite | { refusal: string };
  try {
    // O_EXCL: never adopt a file (or symlink) someone else planted at the temp name.
    opened = await openVerifiedWrite(tmp, ctx, { exclusive: true, expectedReal: tmp });
  } catch (e) {
    return { ok: false, refusal: `could not create a temporary file next to ${resolved}: ${msg(e)}` };
  }
  if ("refusal" in opened) return { ok: false, refusal: opened.refusal };

  let written: Stats;
  let writeFailed = false;
  try {
    await opened.handle.write(content, 0, "utf8");
    // Durability before the rename: a crash after rename must not expose a short file.
    await opened.handle.sync().catch(() => undefined);
    written = await opened.handle.stat();
    if (before !== undefined) {
      // Preserve the mode (an executable script must stay executable) and, when
      // permitted, the owner. Neither can fail the write: the bytes are correct.
      await opened.handle.chmod(before.mode & 0o7777).catch(() => undefined);
      await opened.handle.chown(before.uid, before.gid).catch(() => undefined);
    }
  } catch (e) {
    writeFailed = true;
    throw e;
  } finally {
    await opened.handle.close().catch(() => undefined);
    if (writeFailed) {
      await unlink(tmp).catch(() => undefined);
    }
  }

  // The directory must still be the same directory the temp file was created in,
  // or `rename` would move the file somewhere the guard never classified.
  const dirAfter = await stat(dir).catch(() => undefined);
  if (!sameIdentity(dirBefore, dirAfter)) {
    await unlink(tmp).catch(() => undefined);
    return {
      ok: false,
      refusal: `HZ_PRECONDITION_FAILED: write refused: ${dir} changed while the temporary file was open; nothing was written`,
    };
  }
  if (
    expectedParent !== undefined &&
    (dirAfter === undefined || !sameDevIno(dirAfter, expectedParent))
  ) {
    await unlink(tmp).catch(() => undefined);
    return {
      ok: false,
      refusal:
        `HZ_PRECONDITION_FAILED: write refused: parent of ${resolved} drifted from caller pin ` +
        `while the temporary file was open; nothing was written`,
    };
  }
  // P0-3/1050: overwrite leaf `(dev,ino)` pin (Bun parity with kernel **1000**).
  // Create path (**1051** symlink + **1060** any leaf): refuse a raced create
  // that would be silently replaced by rename.
  {
    const leafNow = await lstat(target).catch(() => undefined);
    if (before !== undefined) {
      if (leafNow === undefined) {
        await unlink(tmp).catch(() => undefined);
        return {
          ok: false,
          refusal: `HZ_PRECONDITION_FAILED: write refused: ${resolved} disappeared while the temporary file was open; nothing was written`,
        };
      }
      if (leafNow.isSymbolicLink()) {
        await unlink(tmp).catch(() => undefined);
        return {
          ok: false,
          refusal: `HZ_PRECONDITION_FAILED: write refused: ${resolved} became a symlink while the temporary file was open; nothing was written`,
        };
      }
      if (!sameIdentity(before, leafNow)) {
        await unlink(tmp).catch(() => undefined);
        return {
          ok: false,
          refusal: `HZ_PRECONDITION_FAILED: write refused: ${resolved} identity changed while the temporary file was open; nothing was written`,
        };
      }
    } else if (leafNow !== undefined) {
      await unlink(tmp).catch(() => undefined);
      if (leafNow.isSymbolicLink()) {
        return {
          ok: false,
          refusal: `HZ_PRECONDITION_FAILED: write refused: ${resolved} appeared as a symlink while the temporary file was open; nothing was written`,
        };
      }
      return {
        ok: false,
        refusal:
          `HZ_PRECONDITION_FAILED: write refused: ${resolved} appeared while the temporary file was open ` +
          `(create path will not clobber a raced leaf); nothing was written`,
      };
    }
  }
  try {
    const maxRenameAttempts = process.platform === "win32" ? 4 : 1;
    for (let attempt = 1; ; attempt += 1) {
      try {
        await rename(tmp, target);
        break;
      } catch (renameErr) {
        const code = (renameErr as NodeJS.ErrnoException | null)?.code;
        if (attempt < maxRenameAttempts && (code === "EPERM" || code === "EBUSY")) {
          await new Promise((r) => setTimeout(r, 25 * attempt));
          continue;
        }
        throw renameErr;
      }
    }
  } catch (e) {
    await unlink(tmp).catch(() => undefined);
    return { ok: false, refusal: `could not replace ${resolved}: ${msg(e)}` };
  }
  await syncDir(dir);

  // Prove the name still resolves to the file we wrote: a swapped path component
  // during the window shows up here as a mismatch, reported rather than hidden.
  const after = await stat(target).catch(() => undefined);
  if (!sameIdentity(written, after)) {
    return {
      ok: false,
      refusal:
        `HZ_PRECONDITION_FAILED: write reported a moved target: ${resolved} no longer names the file just written ` +
        `(a path component changed during the write); verify the destination by hand`,
    };
  }

  const onDisk = await readFile(target).catch(() => undefined);
  if (onDisk === undefined || onDisk.toString("utf8") !== content) {
    return { ok: false, refusal: `verification failed: ${resolved} does not match the intended content` };
  }

  return { ok: true, openedAs: opened.openedAs, bytes: Buffer.byteLength(content, "utf8") };
}
