/**
 * Shared directory-skip list for source-walking tools (repo_map, grep, glob,
 * ast_search, symbol surfaces).
 *
 * Steal (ruling **1400**): expanded from the 10-entry list to the wider
 * dependency/artifact set the handed-over Rust workspace and HorizonCode both name.
 * Runtime state (.hz, .hzcode) and vendored trees are never source for ranking
 * or search.
 *
 * This is a name gate, not a path gate: a directory whose *basename* matches
 * is skipped. Tools that need different semantics keep their own list.
 */

export const SOURCE_SKIP_DIRS: ReadonlySet<string> = new Set([
  // runtime state / VCS
  ".git",
  ".hz",
  ".hzcode",
  ".hg",
  ".svn",
  // JS/TS
  "node_modules",
  ".next",
  ".nuxt",
  ".turbo",
  "dist",
  "build",
  "out",
  "coverage",
  // native / general build output
  "target",
  "vendor",
  "deps",
  "site-packages",
  "Pods",
  "DerivedData",
  // python
  "__pycache__",
  ".venv",
  "venv",
  ".tox",
  ".eggs",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  // JVM / native object output
  ".gradle",
  "obj",
]);

/** True when any directory segment of a workspace-relative path is skipped. */
export function inSkippedSourceDir(rel: string): boolean {
  const segments = rel.split(/[\\/]/);
  segments.pop();
  return segments.some((segment) => SOURCE_SKIP_DIRS.has(segment));
}