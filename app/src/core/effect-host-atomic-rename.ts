/**
 * Sandboxed atomic rename for EffectHost local kernel fallback (ruling 297).
 * Optional caller source pin (1076) mirrors kernel expected source identity.
 */

import { rename } from "node:fs/promises";
import path from "node:path";
import { lstatSync, realpathSync, statSync } from "node:fs";

export type RenamePins = {
  expectedSource?: { dev: number; ino: number };
};

function normalizeForCompare(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function realPathInsideRoot(realRoot: string, candidate: string): boolean {
  const nr = normalizeForCompare(realRoot);
  const nc = normalizeForCompare(candidate);
  const rootPrefix = nr.endsWith(path.sep) ? nr : `${nr}${path.sep}`;
  return nc === nr || nc.startsWith(rootPrefix);
}

async function sameDevice(a: string, b: string): Promise<boolean> {
  try {
    return statSync(a).dev === statSync(b).dev;
  } catch {
    return false;
  }
}

/** Rename an existing regular file inside `sandboxRoot` (atomic when same device). */
export async function renameFileInSandbox(
  sandboxRoot: string,
  fromResolved: string,
  toResolved: string,
  pins?: RenamePins,
): Promise<void> {
  let realRoot: string;
  try {
    realRoot = realpathSync(path.resolve(sandboxRoot));
  } catch {
    throw new Error("HZ_PRECONDITION_FAILED: fs.rename sandboxRoot could not be resolved");
  }

  const absFrom = path.resolve(fromResolved);
  const absTo = path.resolve(toResolved);

  let realFromParent: string;
  let realToParent: string;
  try {
    realFromParent = realpathSync(path.dirname(absFrom));
    realToParent = realpathSync(path.dirname(absTo));
  } catch {
    throw new Error("HZ_PRECONDITION_FAILED: fs.rename parent directory could not be resolved");
  }
  if (!realPathInsideRoot(realRoot, realFromParent) || !realPathInsideRoot(realRoot, realToParent)) {
    throw new Error("HZ_PRECONDITION_FAILED: fs.rename paths must resolve inside sandboxRoot");
  }

  const safeFrom = path.join(realFromParent, path.basename(absFrom));
  const safeTo = path.join(realToParent, path.basename(absTo));

  let fromStat: ReturnType<typeof lstatSync>;
  try {
    fromStat = lstatSync(safeFrom);
  } catch {
    throw new Error("HZ_PRECONDITION_FAILED: effect.execute fs.rename requires an existing source file");
  }
  if (fromStat.isSymbolicLink()) {
    let realLeaf: string;
    try {
      realLeaf = realpathSync(safeFrom);
    } catch {
      throw new Error("HZ_PRECONDITION_FAILED: fs.rename refuses dangling or unresolvable source symlink");
    }
    if (!realPathInsideRoot(realRoot, realLeaf)) {
      throw new Error("HZ_PRECONDITION_FAILED: fs.rename refuses source symlink pointing outside sandboxRoot");
    }
    throw new Error("HZ_PRECONDITION_FAILED: effect.execute fs.rename requires a regular source file");
  }
  if (!fromStat.isFile()) {
    throw new Error("HZ_PRECONDITION_FAILED: effect.execute fs.rename requires an existing source file");
  }

  if (!(await sameDevice(safeFrom, realToParent))) {
    throw new Error(
      "HZ_PRECONDITION_FAILED: fs.rename refused: source and destination parent on different devices (cross-device rename)",
    );
  }
  // P0-3/1067 Bun LocalKernel: pin source + dest parent/leaf before rename.
  const sourceIdentity = { dev: fromStat.dev, ino: fromStat.ino };
  if (pins?.expectedSource !== undefined) {
    if (
      sourceIdentity.dev !== pins.expectedSource.dev ||
      sourceIdentity.ino !== pins.expectedSource.ino
    ) {
      throw new Error(
        "HZ_PRECONDITION_FAILED: fs.rename refused: source identity does not match caller expectedSource",
      );
    }
  }
  const destParentMeta = lstatSync(realToParent);
  if (destParentMeta.isSymbolicLink() || !destParentMeta.isDirectory()) {
    throw new Error(
      "HZ_PRECONDITION_FAILED: fs.rename destination parent must be a real directory (O_NOFOLLOW)",
    );
  }
  const destParentIdentity = { dev: destParentMeta.dev, ino: destParentMeta.ino };
  let destLeafIdentity: { dev: number; ino: number } | undefined;
  try {
    const toStat = lstatSync(safeTo);
    if (toStat.isSymbolicLink()) {
      throw new Error(
        "HZ_PRECONDITION_FAILED: effect.execute fs.rename refuses symlink destination (O_NOFOLLOW)",
      );
    }
    if (toStat.isFile()) {
      destLeafIdentity = { dev: toStat.dev, ino: toStat.ino };
    } else {
      throw new Error(
        "HZ_PRECONDITION_FAILED: fs.rename destination must be absent or a regular file",
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
      throw err;
    }
  }
  const sourceNow = lstatSync(safeFrom);
  if (
    sourceNow.isSymbolicLink() ||
    !sourceNow.isFile() ||
    sourceNow.dev !== sourceIdentity.dev ||
    sourceNow.ino !== sourceIdentity.ino
  ) {
    throw new Error(
      "HZ_PRECONDITION_FAILED: fs.rename refused: source identity changed before rename",
    );
  }
  const destParentNow = lstatSync(realToParent);
  if (
    destParentNow.isSymbolicLink() ||
    !destParentNow.isDirectory() ||
    destParentNow.dev !== destParentIdentity.dev ||
    destParentNow.ino !== destParentIdentity.ino
  ) {
    throw new Error(
      "HZ_PRECONDITION_FAILED: fs.rename refused: destination parent identity changed before rename",
    );
  }
  try {
    const toNow = lstatSync(safeTo);
    if (destLeafIdentity === undefined) {
      throw new Error(
        "HZ_PRECONDITION_FAILED: fs.rename destination appeared between pin and commit",
      );
    }
    if (
      toNow.isSymbolicLink() ||
      !toNow.isFile() ||
      toNow.dev !== destLeafIdentity.dev ||
      toNow.ino !== destLeafIdentity.ino
    ) {
      throw new Error(
        "HZ_PRECONDITION_FAILED: fs.rename refused: destination leaf identity changed before rename",
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      if (destLeafIdentity !== undefined) {
        throw new Error(
          "HZ_PRECONDITION_FAILED: fs.rename refused: destination leaf disappeared before rename",
        );
      }
    } else {
      throw err;
    }
  }
  await rename(safeFrom, safeTo);
}
