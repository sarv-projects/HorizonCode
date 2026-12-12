/**
 * Sandboxed file delete for EffectHost local kernel fallback (ruling 296).
 * Leaf/parent (dev,ino) pin before unlink mirrors kernel 1066; optional caller
 * pins (1076) mirror kernel expected_leaf/expected_parent.
 */

import { unlink } from "node:fs/promises";
import path from "node:path";
import { lstatSync, realpathSync } from "node:fs";

function normalizeForCompare(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function realPathInsideRoot(realRoot: string, candidate: string): boolean {
  const nr = normalizeForCompare(realRoot);
  const nc = normalizeForCompare(candidate);
  const rootPrefix = nr.endsWith(path.sep) ? nr : `${nr}${path.sep}`;
  return nc === nr || nc.startsWith(rootPrefix);
}

export type DeletePins = {
  expectedLeaf?: { dev: number; ino: number };
  expectedParent?: { dev: number; ino: number };
};

/** Remove an existing regular file inside `sandboxRoot`. */
export async function deleteFileInSandbox(
  sandboxRoot: string,
  resolved: string,
  pins?: DeletePins,
): Promise<void> {
  let realRoot: string;
  try {
    realRoot = realpathSync(path.resolve(sandboxRoot));
  } catch {
    throw new Error("HZ_PRECONDITION_FAILED: fs.delete sandboxRoot could not be resolved");
  }
  const absTarget = path.resolve(resolved);
  let realParent: string;
  try {
    realParent = realpathSync(path.dirname(absTarget));
  } catch {
    throw new Error("HZ_PRECONDITION_FAILED: fs.delete target parent could not be resolved");
  }
  if (!realPathInsideRoot(realRoot, realParent)) {
    throw new Error("HZ_PRECONDITION_FAILED: fs.delete target must resolve inside sandboxRoot");
  }
  const safeTarget = path.join(realParent, path.basename(absTarget));
  const parentMeta = lstatSync(realParent);
  if (parentMeta.isSymbolicLink() || !parentMeta.isDirectory()) {
    throw new Error(
      "HZ_PRECONDITION_FAILED: fs.delete parent must be a real directory (O_NOFOLLOW)",
    );
  }
  const parentIdentity = { dev: parentMeta.dev, ino: parentMeta.ino };
  if (pins?.expectedParent !== undefined) {
    if (
      parentIdentity.dev !== pins.expectedParent.dev ||
      parentIdentity.ino !== pins.expectedParent.ino
    ) {
      throw new Error(
        "HZ_PRECONDITION_FAILED: fs.delete refused: parent identity does not match caller expectedParent",
      );
    }
  }
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(safeTarget);
  } catch {
    throw new Error("HZ_PRECONDITION_FAILED: effect.execute fs.delete requires an existing file");
  }
  if (st.isSymbolicLink()) {
    throw new Error(
      "HZ_PRECONDITION_FAILED: effect.execute fs.delete refuses symlink (O_NOFOLLOW)",
    );
  }
  if (!st.isFile()) {
    throw new Error("HZ_PRECONDITION_FAILED: effect.execute fs.delete requires an existing file");
  }
  // P0-3/1066 Bun LocalKernel: pin leaf + parent before unlink.
  const leafIdentity = { dev: st.dev, ino: st.ino };
  if (pins?.expectedLeaf !== undefined) {
    if (leafIdentity.dev !== pins.expectedLeaf.dev || leafIdentity.ino !== pins.expectedLeaf.ino) {
      throw new Error(
        "HZ_PRECONDITION_FAILED: fs.delete refused: leaf identity does not match caller expectedLeaf",
      );
    }
  }
  const parentNow = lstatSync(realParent);
  if (
    parentNow.isSymbolicLink() ||
    !parentNow.isDirectory() ||
    parentNow.dev !== parentIdentity.dev ||
    parentNow.ino !== parentIdentity.ino
  ) {
    throw new Error(
      "HZ_PRECONDITION_FAILED: fs.delete refused: parent identity changed before delete",
    );
  }
  const leafNow = lstatSync(safeTarget);
  if (
    leafNow.isSymbolicLink() ||
    !leafNow.isFile() ||
    leafNow.dev !== leafIdentity.dev ||
    leafNow.ino !== leafIdentity.ino
  ) {
    throw new Error(
      "HZ_PRECONDITION_FAILED: fs.delete refused: leaf identity changed before delete",
    );
  }
  await unlink(safeTarget);
}
