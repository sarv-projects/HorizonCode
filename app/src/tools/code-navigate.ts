/**
 * `code_navigate` — definition / reference lookup over the workspace.
 *
 * Steal (ruling **1400**) from the handed-over workspace's `navigate_symbol`
 * (`hz-codeintel`): go-to-definition and find-references were the one code
 * intelligence capability our tree lacked. The backend here is deliberately
 * the SAME lexical surface `repo_map` ranks — per-language declaration
 * patterns plus word-boundary occurrences — because app/ carries no parser
 * dependency. That is stated in the output footer; it is not an LSP call.
 *
 * Read-only: one `fs.read` admission on the walk root (mirrors grep.ts) and no
 * writes, so the tool is `shared` for batch admission.
 */

import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { GuardAction, Tool, ToolContext, ToolResult } from "../contracts";
import { tunnelPermissionError } from "../core/guards/defect-tunnel";
import { SOURCE_SKIP_DIRS } from "../core/source-skip";
import { definitionSites } from "./repo-map";
import { isBinary, relPath, resolveRealTarget } from "./helpers";

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_CANDIDATES = 50_000;
const MAX_DEFINITIONS = 50;
const MAX_REFERENCES = 200;

export type NavigateOp = "definition" | "references";

export interface NavigateHit {
  path: string;
  line: number;
  text: string;
  exported?: boolean;
}

function fail(error: string): ToolResult {
  return { ok: false, output: "", error };
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

function lineOf(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((starts[mid] as number) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function lineText(text: string, starts: number[], line: number): string {
  const from = starts[line - 1] ?? 0;
  const to = starts[line] ?? text.length;
  return text.slice(from, to).replace(/\r?\n$/, "").trim();
}

function symbolPattern(symbol: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9_$])${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_$])`, "g");
}

function makeGlob(globFilter: string | undefined): ((rel: string) => boolean) | null {
  if (!globFilter) return null;
  let matcher: Bun.Glob;
  try {
    matcher = new Bun.Glob(globFilter);
  } catch {
    return null;
  }
  return (rel) => matcher.match(rel) || matcher.match(path.basename(rel));
}

/** Walk under SOURCE_SKIP_DIRS; returns absolute file paths. */
function collectFiles(root: string, globMatch: ((rel: string) => boolean) | null, cwd: string, signal: AbortSignal | undefined): { files: string[]; capped: boolean; rootIsFile: boolean } {
  const files: string[] = [];
  let capped = false;
  let rootIsFile = false;
  try {
    const st = lstatSync(root);
    if (st.isSymbolicLink()) return { files, capped, rootIsFile };
    rootIsFile = st.isFile();
  } catch {
    return { files, capped, rootIsFile };
  }
  if (rootIsFile) {
    files.push(root);
    return { files, capped, rootIsFile };
  }
  const walk = (dir: string): void => {
    if (capped || signal?.aborted) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (signal?.aborted) return;
      if (entry.isSymbolicLink()) continue;
      if (files.length >= MAX_CANDIDATES) {
        capped = true;
        return;
      }
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SOURCE_SKIP_DIRS.has(entry.name)) continue;
        walk(abs);
      } else if (entry.isFile()) {
        if (globMatch !== null && !globMatch(relPath(cwd, abs))) continue;
        files.push(abs);
      }
    }
  };
  walk(root);
  return { files, capped, rootIsFile };
}

export interface NavigateResult {
  definitions: NavigateHit[];
  references: NavigateHit[];
  capped: boolean;
}

/**
 * Pure scan: definitions whose name equals `symbol`, and word-boundary
 * occurrences that are NOT on a declaration line for it. Exported for tests.
 */
export function navigateWorkspace(
  root: string,
  cwd: string,
  symbol: string,
  opts: { glob?: string; signal?: AbortSignal } = {},
): NavigateResult {
  const globMatch = makeGlob(opts.glob);
  const { files, capped } = collectFiles(root, globMatch, cwd, opts.signal);
  const occurrence = symbolPattern(symbol);
  const definitions: NavigateHit[] = [];
  const references: NavigateHit[] = [];
  for (const abs of files) {
    if (opts.signal?.aborted) break;
    let buf: Buffer;
    try {
      buf = readFileSync(abs);
    } catch {
      continue;
    }
    if (buf.length > MAX_FILE_BYTES || isBinary(buf)) continue;
    const text = buf.toString("utf8");
    if (!text.includes(symbol)) continue;
    const rel = relPath(cwd, abs);
    const starts = lineStarts(text);
    const sites = definitionSites(text, path.extname(abs));
    const declLines = new Map<number, boolean>();
    for (const site of sites) if (site.name === symbol) declLines.set(site.line, site.exported);
    const re = new RegExp(occurrence.source, occurrence.flags);
    const seenLines = new Set<number>();
    for (const match of text.matchAll(re)) {
      const line = lineOf(starts, match.index ?? 0);
      if (seenLines.has(line)) continue;
      seenLines.add(line);
      const hit: NavigateHit = { path: rel, line, text: lineText(text, starts, line) };
      const exported = declLines.get(line);
      if (exported !== undefined) {
        definitions.push({ ...hit, exported });
        if (definitions.length >= MAX_DEFINITIONS) break;
      } else {
        references.push(hit);
        if (references.length >= MAX_REFERENCES) break;
      }
    }
    if (definitions.length >= MAX_DEFINITIONS && references.length >= MAX_REFERENCES) break;
  }
  const byPath = (a: NavigateHit, b: NavigateHit): number => (a.path !== b.path ? (a.path < b.path ? -1 : 1) : a.line - b.line);
  definitions.sort(byPath);
  references.sort(byPath);
  return { definitions, references, capped };
}

function renderHits(label: string, hits: NavigateHit[]): string[] {
  if (hits.length === 0) return [];
  return [`${label} (${hits.length}):`, ...hits.map((h) => `${h.path}:${h.line}: ${h.text}`)];
}

export const codeNavigateTool: Tool = {
  name: "code_navigate",
  description:
    "Find a symbol's definitions or its references across the workspace. op:'definition' returns declaration sites; op:'references' returns word-boundary uses (declaration lines excluded). Lexical scan over the same per-language patterns repo_map uses — not an LSP/database lookup.",
  parameters: {
    type: "object",
    properties: {
      op: { type: "string", enum: ["definition", "references"], description: "The lookup (default: definition)." },
      symbol: { type: "string", description: "The identifier to find, e.g. 'buildRepoMap'." },
      glob: { type: "string", description: "Only scan files matching this glob, e.g. '*.ts'." },
    },
    required: ["symbol"],
  },
  // Read-only: navigation is shared (same posture as lsp diagnostics).
  concurrencyClass: "shared",

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    try {
      const symbol = typeof args.symbol === "string" ? args.symbol.trim() : "";
      if (symbol === "") return fail("symbol is required");
      const op: NavigateOp = args.op === "references" ? "references" : "definition";
      const globFilter = typeof args.glob === "string" && args.glob !== "" ? args.glob : undefined;

      const root = resolveRealTarget(ctx.cwd, ".", ctx.workspace).real;
      const action: GuardAction = { kind: "fs.read", target: root };
      const decision = await ctx.guard(action);
      if (decision.decision === "deny") return fail(`denied by policy${decision.reason ? `: ${decision.reason}` : ""}`);
      if (decision.decision === "ask") {
        const ok = await ctx.approve({ title: `Navigate ${symbol}`, detail: root, kind: "fs.read" }, action);
        if (!ok) return fail("declined by user");
      }

      const result = navigateWorkspace(root, ctx.cwd, symbol, { ...(globFilter !== undefined ? { glob: globFilter } : {}), signal: ctx.signal });
      const lines: string[] = [];
      if (op === "definition") lines.push(...renderHits("definitions", result.definitions));
      else lines.push(...renderHits("references", result.references));
      if (lines.length === 0) {
        const noun = op === "definition" ? "definitions" : "references";
        return { ok: true, output: `no ${noun} found for "${symbol}"` };
      }
      const notes = [`[code_navigate: lexical word-boundary scan; not an LSP call${result.capped ? `; stopped after ${MAX_CANDIDATES} files` : ""}]`];
      if (result.definitions.length >= MAX_DEFINITIONS) notes.push(`[truncated: first ${MAX_DEFINITIONS} definitions]`);
      if (result.references.length >= MAX_REFERENCES) notes.push(`[truncated: first ${MAX_REFERENCES} references]`);
      return { ok: true, output: `${lines.join("\n")}\n${notes.join("\n")}` };
    } catch (e) {
      tunnelPermissionError(e);
      return fail(msg(e));
    }
  },
};