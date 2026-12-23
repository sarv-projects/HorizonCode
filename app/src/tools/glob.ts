/** `glob` — find files by pattern. */

import { statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { GuardAction, Tool, ToolContext, ToolResult } from "../contracts";
import { tunnelPermissionError } from "../core/guards/defect-tunnel";
import { kernelStateDir } from "../core/owned-spawn";
import { relPath, resolveRealTarget } from "./helpers";
import { gitIgnoredPaths } from "./ignore";
import { SOURCE_SKIP_DIRS } from "../core/source-skip";

const MAX_RESULTS = 300;
const MAX_COLLECT = 5000;
const MAX_SCANNED = 50_000;
export const SHALLOW_DEPTH = 2;
const SKIP_DIRS = SOURCE_SKIP_DIRS;

/**
 * Pass 25/43 root_guard: returns true when `dirPath` is a filesystem root,
 * user home directory, or top-level OS directory where unbounded recursive
 * globbing would crawl millions of files.
 */
export function isBroadRoot(dirPath: string): boolean {
  const resolved = path.resolve(dirPath);
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) return true;
  const norm = resolved.replace(/[\\/]+$/, "").toLowerCase();
  const home = os.homedir().replace(/[\\/]+$/, "").toLowerCase();
  if (home && norm === home) return true;
  if (process.platform === "win32") {
    const sysRoots = ["c:\\windows", "c:\\users", "c:\\program files", "c:\\program files (x86)"];
    if (sysRoots.includes(norm)) return true;
  } else {
    const unixRoots = ["/usr", "/var", "/etc", "/opt", "/home", "/users", "/library", "/system"];
    if (unixRoots.includes(norm)) return true;
  }
  return false;
}

function relDepth(rel: string): number {
  const parts = rel.split(/[\\/]/).filter(Boolean);
  return Math.max(0, parts.length - 1);
}

/** True when any path segment is a directory we never descend into. */
function skipPath(rel: string): boolean {
  for (const segment of rel.split(/[\\/]/)) {
    const key = process.platform === "win32" ? segment.toLowerCase() : segment;
    if (SKIP_DIRS.has(key)) return true;
  }
  return false;
}

function fail(error: string): ToolResult {
  return { ok: false, output: "", error };
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function checkAccess(ctx: ToolContext, resolved: string, rel: string): Promise<string | null> {
  const action: GuardAction = { kind: "fs.read", target: resolved };
  const decision = await ctx.guard(action);
  if (decision.decision === "deny") {
    return `denied by policy${decision.reason ? `: ${decision.reason}` : ""}`;
  }
  if (decision.decision === "ask") {
    const ok = await ctx.approve({ title: `Glob ${rel}`, detail: resolved, kind: "fs.read" }, action);
    if (!ok) return "declined by user";
  }
  return null;
}

export const globTool: Tool = {
  name: "glob",
  description: "Find files matching a glob pattern, newest-agnostic name order.",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Glob pattern, e.g. '**/*.ts' or 'src/*.md'." },
      path: { type: "string", description: "Directory to search from (default: workspace)." },
    },
    required: ["pattern"],
  },

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    try {
      if (ctx.signal.aborted) return fail("aborted");
      if (typeof args.pattern !== "string" || args.pattern === "") return fail("pattern is required");
      let pattern = args.pattern.replace(/\\/g, "/");
      // A slash-less pattern is meant recursively: '*.ts' -> '**/*.ts'.
      if (!pattern.includes("/") && !pattern.startsWith("**")) pattern = `**/${pattern}`;

      // D-1: guard and walk the REAL root. A directory symlink inside the
      // workspace must not hide an outside tree behind an "inside" spelling.
      const target = resolveRealTarget(
        ctx.cwd,
        typeof args.path === "string" && args.path !== "" ? args.path : ".",
        ctx.workspace,
      );
      const root = target.real;
      const rootRel = relPath(ctx.cwd, root);

      const denied = await checkAccess(ctx, root, rootRel);
      if (denied) return fail(denied);

      try {
        statSync(root);
      } catch {
        return fail(`path not found: ${rootRel}`);
      }

      let glob: Bun.Glob;
      try {
        glob = new Bun.Glob(pattern);
      } catch {
        return fail(`invalid pattern: ${pattern}`);
      }

      const broadRoot = isBroadRoot(root);
      const rawExclude = typeof args.exclude === "string" ? args.exclude.trim() : "";
      const excludePattern = (rawExclude.startsWith("!") ? rawExclude.slice(1) : rawExclude).replace(/\\/g, "/");
      let excludeGlob: Bun.Glob | null = null;
      if (excludePattern) {
        try {
          excludeGlob = new Bun.Glob(excludePattern);
        } catch {
          return fail(`invalid exclude pattern: ${excludePattern}`);
        }
      }

      const found: string[] = [];
      let scanned = 0;
      let depthCappedCount = 0;
      // Why the walk stopped, if it did: an incomplete scan reported as a complete
      // file list is worse than a slow one (audit finding 8).
      let stoppedBy: "scanned" | "collected" | undefined;
      let usedRustFastPath = false;
      if (ctx.kernelFastGlob && !broadRoot && !excludeGlob && !pattern.includes("{") && !pattern.includes("!")) {
        const fast = await ctx.kernelFastGlob({ root, pattern, maxResults: MAX_COLLECT });
        if (fast) {
          usedRustFastPath = true;
          for (const rel of fast.matches) {
            if (skipPath(rel)) continue;
            if (broadRoot && relDepth(rel) > SHALLOW_DEPTH) {
              depthCappedCount += 1;
              continue;
            }
            if (excludeGlob && excludeGlob.match(rel.replace(/\\/g, "/"))) continue;
            found.push(rel);
          }
          if (fast.truncated) stoppedBy = "collected";
        }
      }
      if (!usedRustFastPath) try {
        const scan = glob.scanSync({ cwd: root, onlyFiles: true, dot: false, followSymlinks: false });
        for (const rel of scan) {
          if (ctx.signal.aborted) return fail("aborted");
          if (++scanned > MAX_SCANNED) {
            stoppedBy = "scanned";
            break;
          }
          if (skipPath(rel)) continue;
          if (broadRoot && relDepth(rel) > SHALLOW_DEPTH) {
            depthCappedCount += 1;
            continue;
          }
          if (excludeGlob && excludeGlob.match(rel.replace(/\\/g, "/"))) continue;
          found.push(rel);
          if (found.length >= MAX_COLLECT) {
            stoppedBy = "collected";
            break;
          }
        }
      } catch (e) {
        tunnelPermissionError(e);
        return fail(msg(e));
      }

      if (found.length === 0 && stoppedBy === undefined) return { ok: true, output: "No files matched." };

      // Git's own ignore rules, the same ones grep obeys (audit: the two tools
      // disagreed about what the repository contains). One batch call; a
      // non-repo or a missing git filters nothing.
      const absolutes = found.map((p) => path.resolve(root, p));
      const ignored = await gitIgnoredPaths(ctx.cwd, absolutes, kernelStateDir(ctx.workspace));
      const visible = found.filter((_, i) => !ignored.has(absolutes[i] as string));
      if (visible.length === 0 && stoppedBy === undefined) return { ok: true, output: "No files matched." };

      const paths = visible.map((p) => relPath(ctx.cwd, path.resolve(root, p)).replace(/\\/g, "/")).sort();
      const shown = paths.slice(0, MAX_RESULTS);
      const notices: string[] = [];
      if (paths.length > MAX_RESULTS) notices.push(`[truncated: first ${MAX_RESULTS} of ${paths.length} paths shown]`);
      if (broadRoot && depthCappedCount > 0) {
        notices.push(
          `[shallow-root-guard: depth capped at ${SHALLOW_DEPTH} for broad root ${rootRel}; ${depthCappedCount} deeper match(es) skipped]`,
        );
      }
      if (stoppedBy === "scanned") {
        notices.push(
          `[incomplete: the walk stopped after ${MAX_SCANNED} entries; this list is NOT exhaustive — narrow the pattern or the path]`,
        );
      }
      if (stoppedBy === "collected") {
        notices.push(
          `[incomplete: the walk stopped after collecting ${MAX_COLLECT} matches; this list is NOT exhaustive — narrow the pattern or the path]`,
        );
      }
      const body = shown.join("\n");
      return { ok: true, output: notices.length === 0 ? body : `${body}\n${notices.join("\n")}` };
    } catch (e) {
      tunnelPermissionError(e);
      return fail(msg(e));
    }
  },
};
