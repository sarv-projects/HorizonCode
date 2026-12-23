/**
 * path-containment.ts — Canonical cross-platform path containment helpers.
 *
 * Centralizes Windows case-insensitive drive-letter / root-separator handling
 * (`C:\` vs `c:\`, trailing slash normalization) so security-boundary modules
 * (`daemon-server.ts`, `kernel-policy.ts`, `hunk-tracker.ts`) never drift.
 */

import * as path from "node:path";

/** Normalize slashes and strip trailing separators (preserving drive/POSIX roots). */
export function normalizePathSlashes(p: string): string {
  const fwd = p.replace(/\\/g, "/");
  if (/^[A-Za-z]:\/$/.test(fwd) || fwd === "/") return fwd;
  return fwd.replace(/\/+$/, "");
}

function resolveForPlatform(p: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? path.win32.resolve(p) : path.posix.resolve(p);
}

/** True when `target` equals or is lexically inside `root` (case-insensitive on win32). */
export function isPathInsideRoot(
  root: string,
  target: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const r = normalizePathSlashes(resolveForPlatform(root, platform));
  const t = normalizePathSlashes(resolveForPlatform(target, platform));
  const cmpRoot = platform === "win32" ? r.toLowerCase() : r;
  const cmpTarget = platform === "win32" ? t.toLowerCase() : t;
  if (cmpTarget === cmpRoot) return true;
  const prefix = cmpRoot.endsWith("/") ? cmpRoot : `${cmpRoot}/`;
  return cmpTarget.startsWith(prefix);
}

/** Case-insensitive path equality on win32, exact equality on POSIX. */
export function isSamePath(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const na = normalizePathSlashes(resolveForPlatform(a, platform));
  const nb = normalizePathSlashes(resolveForPlatform(b, platform));
  return platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}
