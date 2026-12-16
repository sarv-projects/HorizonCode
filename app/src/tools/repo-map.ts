/** `repo_map` — a token-budgeted structural map of the repository (docs/09 §4.2, B-1).
 *
 * Algorithm (the HorizonCode-derived design, internal design spec §2 B-1, docs/09-tools.md §4.2):
 * a dependency-free def/ref graph over the workspace text — definitions by
 * per-language patterns, references by whole-identifier occurrence — scored by
 * personalised PageRank (damping 0.85) where focus files carry the
 * personalisation mass and edges out of focus files and out of idents
 * defined in focus files carry the HorizonCode multipliers (10x / 50x). The render
 * is cut to the token budget by binary search over the ranked file list.
 *
 * Reduced form, stated: no tree-sitter (no dependency; patterns are lexical),
 * and the per-file extraction facts are cached in two layers that never change
 * the rendered map — a bounded in-process memo (absolute path keyed,
 * `size:mtimeMs` stamped) and a persistent index at
 * `<state root>/repo-map/index.json` (./repo-map-cache.ts; an entry is reused
 * while `(size, mtimeMs)` both match the stored pair). The staleness residual:
 * a file rewritten with identical size inside the same mtime millisecond is
 * served stale; the durable compare-and-swap for that window belongs with the
 * effect host (NF-016). `tokens` is the runtime's bytes/4 estimate — the same
 * estimate the output-budget fit uses, never an accounting claim. The stats line
 * carries this call's `cache: r reused, p parsed` counts.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { GuardAction, Tool, ToolContext, ToolResult } from "../contracts";
import { tunnelPermissionError } from "../core/guards/defect-tunnel";
import { estimateTokens } from "../core/output-budget";
import { isBinary, relPath, resolvePath, resolveRealTarget } from "./helpers";
import {
  loadRepoMapIndex,
  lookupRepoMapEntry,
  mergeRepoMapEntries,
  repoMapCachePath,
  resetRepoMapIndexStats,
  saveRepoMapIndex,
  type RepoMapFileEntry,
  type RepoMapIndexLoad,
} from "./repo-map-cache";
import {
  buildExportedSymbolGraph,
  renderSymbolGraphSection,
  saveSymbolGraphIfChanged,
  symbolGraphCachePath,
  symbolGraphEnabled,
} from "./symbol-graph";
import { buildRepoMapWithLadder, effectiveRepoMapBudget } from "./repo-map-ladder";
import { conversationIdentsForSession, sessionHasFilesInContext } from "./repo-map-context";
import {
  cochangeCachePath,
  cochangesEnabled,
  cochangeWorkspaceTrusted,
  computeCochangeBonuses,
} from "./repo-map-cochanges";
import { kernelStateDir } from "../core/owned-spawn";
import { loadConfig } from "../core/config";
import { sha256Hex } from "../core/canon";
import { SOURCE_SKIP_DIRS } from "../core/source-skip";

export const DEFAULT_MAX_TOKENS = 4_000;
export const HARD_MAX_TOKENS = 16_000;
const MAX_FILES = 3_000;
const MAX_FILE_BYTES = 1024 * 1024;
/** Per-file scan facts kept in the process-wide memo; a little above MAX_FILES
 * so one session holds a full tree plus headroom for a second root. */
const MAX_CACHE_ENTRIES = 4_096;
const MAX_DEFS_PER_FILE = 12;
const DAMPING = 0.85;
const ITERATIONS = 30;
const FOCUS_EDGE_MULTIPLIER = 10;
const FOCUS_IDENT_MULTIPLIER = 50;
/** HorizonCode steals (ruling **1271**): prompt-mentioned idents boost their definers. */
const MENTIONED_IDENT_MULTIPLIER = 10;
/** Idents defined in more files than this are discounted (HorizonCode >5 definers). */
const MANY_DEFINERS_THRESHOLD = 5;
const MANY_DEFINERS_MULTIPLIER = 0.1;

/**
 * HorizonCode ident-shape weight (`repomap.py` ranking): long snake_case/camelCase
 * identifiers are distinctive references (x10); leading-underscore idents
 * are likely private/noise (x0.1); everything else neutral.
 */
export function identShapeMultiplier(ident: string): number {
  if (ident.startsWith("_")) return 0.1;
  if (ident.length >= 8 && (ident.includes("_") || /[a-z][A-Z]/.test(ident))) return 10;
  return 1;
}

/** Directory names never walked (ruling **1400**): the shared source-walk set.
 * `.hz` (canonical) and `.hzcode` (legacy) hold runtime state, not source. */
const SKIP_DIRS = SOURCE_SKIP_DIRS;

const IDENT_RE = /[A-Za-z_$][\w$]*/g;

/** Definition patterns per extension family; first capture group is the name.
 * Exported/`pub` declarations come first so a file's capped def list leads
 * with its public surface, then the module-local declarations (line order
 * within each group). */
const DEF_PATTERNS: Record<string, { exported: RegExp[]; local: RegExp[] }> = {
  ts: {
    exported: [
      /(?:^|\W)export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm,
      /(?:^|\W)export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/gm,
      /(?:^|\W)export\s+(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm,
      /(?:^|\W)export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/gm,
    ],
    local: [
      /(?:^|\W)(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm,
      /(?:^|\W)(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/gm,
      /(?:^|\W)(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm,
      /(?:^|\W)(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/gm,
    ],
  },
  py: { exported: [], local: [/^\s*(?:async\s+)?def\s+(\w+)/gm, /^\s*class\s+(\w+)/gm] },
  rs: {
    exported: [
      /(?:^|\W)pub(?:\([^)]*\))?\s+(?:async\s+)?fn\s+(\w+)/gm,
      /(?:^|\W)pub(?:\([^)]*\))?\s+(?:struct|enum|trait|type)\s+(\w+)/gm,
    ],
    local: [/(?:^|\W)(?:async\s+)?fn\s+(\w+)/gm, /(?:^|\W)(?:struct|enum|trait|type)\s+(\w+)/gm],
  },
  go: { exported: [], local: [/^\s*func\s+(?:\([^)]*\)\s*)?(\w+)/gm, /^\s*type\s+(\w+)/gm] },
  generic: {
    exported: [],
    local: [/\bclass\s+(\w+)/g, /\bdef\s+(\w+)/g, /\bfunction\s+(\w+)/g],
  },
};

const LANGUAGE_OF: Record<string, keyof typeof DEF_PATTERNS> = {
  ".ts": "ts", ".tsx": "ts", ".js": "ts", ".jsx": "ts", ".mjs": "ts", ".cjs": "ts",
  ".py": "py",
  ".rs": "rs",
  ".go": "go",
  ".java": "generic", ".kt": "generic", ".cs": "generic", ".rb": "generic", ".php": "generic",
  ".c": "generic", ".h": "generic", ".cc": "generic", ".cpp": "generic", ".hpp": "generic",
};

interface FileInfo extends RepoFileScan {
  rel: string;
}

interface RankedFile {
  rel: string;
  defs: string[];
  rank: number;
}

function fail(error: string): ToolResult {
  return { ok: false, output: "", error };
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Test-looking paths are excluded unless the caller asks for them. */
export function isTestPath(rel: string): boolean {
  const base = path.basename(rel);
  return (
    /\.(test|spec)\.[^.]+$/.test(base) ||
    /^test_/.test(base) ||
    /_test\.[^.]+$/.test(base) ||
    /(^|\/)tests?\//.test(rel)
  );
}

/** Definitions of one file's text, with a parallel exported flag: exported/`pub`
 * declarations come first, then module locals (line order within each group),
 * deduped. */
function extractDefsWithFlags(text: string, ext: string): { defs: string[]; exported: boolean[] } {
  const patterns = DEF_PATTERNS[LANGUAGE_OF[ext] ?? "generic"] ?? { exported: [], local: [] };
  const seen = new Set<string>();
  const defs: string[] = [];
  const exported: boolean[] = [];
  for (const [isExported, group] of [
    [true, patterns.exported],
    [false, patterns.local],
  ] as const) {
    for (const pattern of group) {
      const re = new RegExp(pattern.source, pattern.flags);
      for (const match of text.matchAll(re)) {
        const name = match[1];
        if (name && !seen.has(name)) {
          seen.add(name);
          defs.push(name);
          exported.push(isExported);
        }
      }
    }
  }
  return { defs, exported };
}

/** Definitions of one file's text: exported/`pub` surface first, then locals
 * (line order within each group), deduped. */
export function extractDefs(text: string, ext: string): string[] {
  return extractDefsWithFlags(text, ext).defs;
}

/** Lexical def surface (exported vs local flags) for repo_map-adjacent callers (e.g. Eng Brain critic). */
export function lexicalSymbolSurface(text: string, ext: string): { defs: string[]; exported: boolean[] } {
  return extractDefsWithFlags(text, ext);
}

export interface DefinitionSite {
  name: string;
  /** 1-based line of the declared name. */
  line: number;
  exported: boolean;
}

/** Start offsets of every line, for offset -> line lookups. */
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

/**
 * Line-numbered definition sites for one file (ruling **1400**, steal: the
 * handed-over workspace's `navigate_symbol` return shape). Uses the same
 * per-language patterns as `extractDefs`, so a site is a declaration the map
 * would render — a lexical declaration finder, not a tree-sitter binder.
 */
export function definitionSites(text: string, ext: string): DefinitionSite[] {
  const patterns = DEF_PATTERNS[LANGUAGE_OF[ext] ?? "generic"];
  if (patterns === undefined) return [];
  const starts = lineStarts(text);
  const seen = new Set<string>();
  const out: DefinitionSite[] = [];
  for (const [exported, group] of [
    [true, patterns.exported],
    [false, patterns.local],
  ] as const) {
    for (const pattern of group) {
      const re = new RegExp(pattern.source, pattern.flags);
      for (const match of text.matchAll(re)) {
        const name = match[1];
        if (name === undefined) continue;
        const offset = (match.index ?? 0) + match[0].indexOf(name);
        const line = lineOf(starts, offset);
        const key = `${name}:${line}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ name, line, exported });
      }
    }
  }
  out.sort((a, b) => (a.line !== b.line ? a.line - b.line : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return out;
}

/** Whole-identifier occurrence counts for one file's text. */
export function countIdents(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const match of text.matchAll(new RegExp(IDENT_RE.source, "g"))) {
    counts.set(match[0], (counts.get(match[0]) ?? 0) + 1);
  }
  return counts;
}

/** What one file's text contributes to the map scan. Pure, deterministic. */
export interface RepoFileScan {
  defs: string[];
  /** Parallel to `defs`: true when the def matched an exported/`pub` pattern. */
  exported: boolean[];
  tokenCounts: Map<string, number>;
}

/** One file's text, as the extraction phase reads it (defs + flags + counts). */
function scanText(text: string, ext: string): RepoFileScan {
  const { defs, exported } = extractDefsWithFlags(text, ext);
  return { defs, exported, tokenCounts: countIdents(text) };
}

/** One scan as the persisted entry (./repo-map-cache.ts): the exact facts, plus the file's stamp. */
function entryOf(stat: { size: number; mtimeMs: number }, facts: RepoFileScan): RepoMapFileEntry {
  return {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    defs: facts.defs,
    exported: facts.exported,
    refs: Object.fromEntries(facts.tokenCounts),
  };
}

/** A persisted entry as the in-process scan shape (entry ref order is irrelevant). */
function scanOf(entry: RepoMapFileEntry): RepoFileScan {
  return { defs: entry.defs, exported: entry.exported, tokenCounts: new Map(Object.entries(entry.refs)) };
}

/**
 * Size+mtime of a file, the trust contract for a cached scan: exactly the
 * stamp LocalKernel's `fileStamp`/`tailOf` uses. A changed stamp is never
 * reused, so a write by this or any other process is noticed without a
 * restart.
 */
function fileStat(abs: string): { size: number; mtimeMs: number } | undefined {
  try {
    const stat = statSync(abs);
    return { size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return undefined;
  }
}

/**
 * Bounded, in-process memoisation of the per-file pure work (`extractDefs` +
 * `countIdents`), keyed by the absolute path so two workspaces can never
 * cross-contaminate, and trusted only while the file's `size:mtimeMs` stamp
 * matches. Pure memoisation: the stored facts were computed by the very same
 * functions a cold scan calls, so a warm call renders identical bytes.
 *
 * Bound: 4096 entries with LRU eviction (a hit moves the entry to the
 * most-recent end; inserting past the bound drops the least recently used).
 * A complete walk of a root prunes the entries under that root it did not
 * see — a deleted or moved file's facts are dropped instead of lingering.
 */
export class RepoFileScanCache {
  readonly max: number;
  hits = 0;
  misses = 0;
  private readonly entries = new Map<string, { stamp: string } & RepoFileScan>();

  constructor(max = MAX_CACHE_ENTRIES) {
    this.max = Number.isFinite(max) && max >= 1 ? Math.floor(max) : MAX_CACHE_ENTRIES;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Facts for `abs`, but only under the exact stamp a prior scan stored. */
  get(abs: string, stamp: string): RepoFileScan | undefined {
    const entry = this.entries.get(abs);
    if (entry === undefined || entry.stamp !== stamp) {
      this.misses++;
      if (entry !== undefined) this.entries.delete(abs); // a changed stamp is never reused
      return undefined;
    }
    this.hits++;
    this.entries.delete(abs); // refresh recency: eviction is LRU, not FIFO
    this.entries.set(abs, entry);
    return entry;
  }

  set(abs: string, stamp: string, facts: RepoFileScan): void {
    this.entries.delete(abs);
    this.entries.set(abs, { stamp, defs: facts.defs, exported: facts.exported, tokenCounts: facts.tokenCounts });
    while (this.entries.size > this.max) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  /** Drop cached entries under `root` that a complete walk did not see. */
  pruneUnder(root: string, seen: ReadonlySet<string>): number {
    const prefix = root.endsWith(path.sep) ? root : root + path.sep;
    let dropped = 0;
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix) && !seen.has(key)) {
        this.entries.delete(key);
        dropped++;
      }
    }
    return dropped;
  }

  clear(): void {
    this.entries.clear();
  }
}

const repoFileScanCache = new RepoFileScanCache();

/** Test/diagnostic introspection into the process-wide scan cache. */
export function repoMapCacheStats(): { size: number; max: number; hits: number; misses: number } {
  return {
    size: repoFileScanCache.size,
    max: repoFileScanCache.max,
    hits: repoFileScanCache.hits,
    misses: repoFileScanCache.misses,
  };
}

/**
 * Ruling **1400** — graph/rank memo. The scan memo above stops re-reading
 * source, but the edge build and 30 PageRank sweeps still ran on every call
 * (measured: 3.6 s warm on this repo). A rank result is a pure function of the
 * per-file facts (rel + size:mtime stamp), the focus set, mentioned idents and
 * the optional co-change bonuses, so the same fingerprint may reuse it. Small
 * LRU: normal sessions alternate at most a focus/no-focus pair.
 */
const RANK_CACHE_MAX = 4;
const rankCache = new Map<string, Map<string, number>>();

function rankCacheGet(key: string): Map<string, number> | undefined {
  const hit = rankCache.get(key);
  if (hit === undefined) return undefined;
  rankCache.delete(key);
  rankCache.set(key, hit);
  return hit;
}

function rankCacheSet(key: string, ranks: Map<string, number>): void {
  rankCache.set(key, ranks);
  while (rankCache.size > RANK_CACHE_MAX) {
    const oldest = rankCache.keys().next().value as string;
    rankCache.delete(oldest);
  }
}

/** Empty the process-wide scan cache and zero its counters, the persistent
 * index's counters included (tests: cold-start a measurement). The index file
 * on disk is untouched. */
export function resetRepoMapCache(): void {
  repoFileScanCache.clear();
  repoFileScanCache.hits = 0;
  repoFileScanCache.misses = 0;
  rankCache.clear();
  resetRepoMapIndexStats();
}

/**
 * Personalised PageRank over the file graph. `edges` maps from-file to a map
 * of to-file weights; `personalization` holds non-negative weights (files not
 * present share the remainder evenly). Pure and deterministic: ties resolve
 * on the input order, so callers sort first.
 *
 * Ruling **1400** — typed-array kernel. The Map-of-Maps walk did 30 sweeps of
 * ~885k edge lookups on this repo (measured 2.5 s of the 3.6 s warm build).
 * The adjacency is compiled once into flat arrays; every accumulation keeps
 * the Map insertion order, so the floating-point sums (and therefore the
 * rendered bytes) are identical to the Map implementation.
 */
export function rankFiles(
  files: string[],
  edges: Map<string, Map<string, number>>,
  personalization?: Map<string, number>,
): Map<string, number> {
  const n = files.length;
  const ranks = new Map<string, number>();
  if (n === 0) return ranks;

  const at = new Map<string, number>();
  for (let i = 0; i < n; i++) at.set(files[i] as string, i);

  const teleport = new Float64Array(n);
  let teleportTotal = 0;
  for (let i = 0; i < n; i++) {
    const w = personalization?.get(files[i] as string) ?? 0;
    teleport[i] = w;
    teleportTotal += w;
  }
  if (teleportTotal <= 0) {
    teleport.fill(1 / n);
  } else {
    // Files beyond the named focus share a small remaining mass so the walk
    // still escapes dangling nodes.
    for (let i = 0; i < n; i++) teleport[i] = (0.9 * (teleport[i] as number)) / teleportTotal + 0.1 / n;
  }

  const outWeight = new Float64Array(n);
  const targets: Int32Array[] = new Array(n);
  const weights: Float64Array[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const outgoing = edges.get(files[i] as string);
    if (outgoing === undefined || outgoing.size === 0) {
      outWeight[i] = 0;
      targets[i] = new Int32Array(0);
      weights[i] = new Float64Array(0);
      continue;
    }
    let total = 0;
    for (const w of outgoing.values()) total += w;
    outWeight[i] = total;
    const tg = new Int32Array(outgoing.size);
    const wt = new Float64Array(outgoing.size);
    let k = 0;
    for (const [to, w] of outgoing) {
      // A target outside `files` never reaches the result (the old Map
      // implementation accumulated it in a scratch map that was never read).
      const j = at.get(to);
      if (j === undefined) continue;
      tg[k] = j;
      wt[k] = w;
      k++;
    }
    targets[i] = k === tg.length ? tg : tg.slice(0, k);
    weights[i] = k === wt.length ? wt : wt.slice(0, k);
  }

  let rank = new Float64Array(n).fill(1 / n);
  for (let iter = 0; iter < ITERATIONS; iter++) {
    const next = new Float64Array(n);
    for (let i = 0; i < n; i++) next[i] = (1 - DAMPING) * (teleport[i] as number);
    let danglingMass = 0;
    for (let i = 0; i < n; i++) {
      const out = outWeight[i] as number;
      const r = rank[i] as number;
      if (out <= 0) {
        danglingMass += r;
        continue;
      }
      const tg = targets[i] as Int32Array;
      const wt = weights[i] as Float64Array;
      // Same association order as the Map implementation:
      // (DAMPING * rank) * (w / out), so the bits match.
      const base = DAMPING * r;
      for (let k = 0; k < tg.length; k++) {
        const j = tg[k] as number;
        next[j] = (next[j] as number) + base * ((wt[k] as number) / out);
      }
    }
    // Dangling mass redistributes by the teleport distribution.
    if (danglingMass > 0) {
      const spill = DAMPING * danglingMass;
      for (let i = 0; i < n; i++) next[i] = (next[i] as number) + spill * (teleport[i] as number);
    }
    rank = next;
  }
  for (let i = 0; i < n; i++) ranks.set(files[i] as string, rank[i] as number);
  return ranks;
}
/** Render the top-`count` ranked files as the map body. Monotonic in count. */
export function renderMap(ranked: RankedFile[], count: number): string {
  const lines: string[] = [];
  for (const file of ranked.slice(0, count)) {
    lines.push(`${file.rel}:`);
    for (const def of file.defs.slice(0, MAX_DEFS_PER_FILE)) lines.push(`  \u22ee ${def}`);
  }
  return lines.join("\n");
}

export interface FlatSymbol {
  rel: string;
  def: string;
}

/** Flatten ranked files into definition rows (rank order, all defs per file). */
export function flattenRepoMapSymbols(ranked: RankedFile[]): FlatSymbol[] {
  const out: FlatSymbol[] = [];
  for (const file of ranked) for (const def of file.defs) out.push({ rel: file.rel, def });
  return out;
}

/** Render a symbol slice (regroups by file path). */
export function renderSymbols(symbols: FlatSymbol[]): string {
  const lines: string[] = [];
  let cur = "";
  for (const s of symbols) {
    if (s.rel !== cur) {
      lines.push(`${s.rel}:`);
      cur = s.rel;
    }
    lines.push(`  \u22ee ${s.def}`);
  }
  return lines.join("\n");
}

/** Binary search how many symbols fit the token budget. */
export function pickSymbolsByBudget(symbols: FlatSymbol[], budgetTokens: number): { count: number; tokens: number } {
  let lo = 0;
  let hi = symbols.length;
  let best = 0;
  let bestTokens = 0;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const text = renderSymbols(symbols.slice(0, mid));
    const tokens = estimateTokens(text);
    if (tokens <= budgetTokens || mid === 0) {
      best = mid;
      bestTokens = tokens;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return { count: best, tokens: bestTokens };
}

/** Binary search the largest prefix of `ranked` whose render fits `budget`. */
export function pickByBudget(ranked: RankedFile[], budgetTokens: number): { count: number; tokens: number } {
  let lo = 0;
  let hi = ranked.length;
  let best = 0;
  let bestTokens = 0;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const text = renderMap(ranked, mid);
    const tokens = estimateTokens(text);
    if (tokens <= budgetTokens || mid === 0) {
      best = mid;
      bestTokens = tokens;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return { count: best, tokens: bestTokens };
}

export interface RepoMapOptions {
  root: string;
  cwd: string;
  focus?: string[];
  includeTests?: boolean;
  maxTokens?: number;
  /** Ranked-file offset for paging (internal design spec §8 #13 reduced). */
  fileCursor?: number;
  /** Definition-row offset after `fileCursor` slice (CBM symbol paging reduced). */
  symbolCursor?: number;
  /**
   * Persistent per-file index file (./repo-map-cache.ts, at
   * `<state root>/repo-map/index.json`); absent = the in-process memo only.
   */
  indexFile?: string;
  /**
   * B-2: true when the conversation already has files in context (mentions or
   * tool targets). Suppresses the no-files budget expansion. Default false.
   */
  hasFilesInContext?: boolean;
  /** Model context window (B-2 cap = this minus 4096 padding). */
  contextWindowTokens?: number;
  /**
   * EXPERIMENTAL (HZ_REPO_COCHANGE=1): bounded git co-change bonuses keyed by
   * `pairKey(a,b)`. Computed by the async tool execute path and applied here
   * synchronously; absent or flag off => the lexical map is byte-identical.
   */
  cochangeBonuses?: ReadonlyMap<string, number>;
  /**
   * Identifiers named in the conversation (HorizonCode `get_ident_mentions` reduced,
   * ruling **1271**): edges to their definers carry MENTIONED_IDENT_MULTIPLIER.
   */
  mentionedIdents?: readonly string[];
}

export interface RepoMapResult {
  map: string;
  tokens: number;
  filesIncluded: number;
  filesOmitted: number;
  truncated: boolean;
  /** Pass as `fileCursor` on the next call when present (ranked renderable list). */
  nextFileCursor?: number;
  /** Pass as `symbolCursor` when symbol-level paging truncated the map. */
  nextSymbolCursor?: number;
  /** Files this call served from the memo or the persistent index. */
  cacheReused: number;
  /** Files this call re-extracted from source text. */
  cacheParsed: number;
}

/** Build the map. Deterministic for the same tree and params (byte-stable body; the
 * stats line's cache counts describe how this call obtained its facts). */
export function buildRepoMap(opts: RepoMapOptions): RepoMapResult | { empty: true } {
  const maxTokens = Math.max(64, Math.min(opts.maxTokens ?? DEFAULT_MAX_TOKENS, HARD_MAX_TOKENS));
  const focusSet = new Set(
    (opts.focus ?? [])
      .map((f) => relPath(opts.cwd, resolvePath(opts.cwd, f)))
      .filter((f) => f !== "" && f !== "."),
  );

  const indexFile = opts.indexFile;
  let indexLoad: RepoMapIndexLoad | undefined;
  // The persistent index is read once per call, on first need, so a call whose
  // facts all come from the in-process memo never pays for the read.
  const index = (): RepoMapIndexLoad => (indexLoad ??= loadRepoMapIndex(indexFile as string));

  const infos: FileInfo[] = [];
  /** This walk's per-file entries, keyed by displayed rel path. */
  const walked = new Map<string, RepoMapFileEntry>();
  const seen = new Set<string>();
  /** rel -> size:mtime stamp for every included file (rank-cache fingerprint). */
  const stamps = new Map<string, string>();
  let walkComplete = true;
  let reused = 0;
  let parsed = 0;
  const walk = (dir: string): void => {
    if (infos.length >= MAX_FILES) {
      walkComplete = false;
      return;
    }
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      walkComplete = false;
      return;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (infos.length >= MAX_FILES) {
        walkComplete = false;
        return;
      }
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(abs);
      } else if (entry.isFile()) {
        seen.add(abs);
        const rel = relPath(opts.cwd, abs);
        if (!opts.includeTests && isTestPath(rel)) continue;
        const stat = fileStat(abs);
        if (stat === undefined) continue;
        const stamp = `${stat.size}:${stat.mtimeMs}`;
        stamps.set(rel, stamp);
        const memo = repoFileScanCache.get(abs, stamp);
        if (memo !== undefined) {
          reused++;
          infos.push({ rel, ...memo });
          if (indexFile !== undefined) walked.set(rel, entryOf(stat, memo));
          continue;
        }
        if (indexFile !== undefined) {
          const hit = lookupRepoMapEntry(index().entries, rel, stat);
          if (hit !== undefined) {
            reused++;
            const scan = scanOf(hit);
            repoFileScanCache.set(abs, stamp, scan);
            infos.push({ rel, ...scan });
            walked.set(rel, hit);
            continue;
          }
        }
        let buf: Buffer;
        try {
          buf = readFileSync(abs);
        } catch {
          continue;
        }
        if (buf.length > MAX_FILE_BYTES || isBinary(buf)) continue;
        const text = buf.toString("utf8");
        // Files without definitions still participate as reference sources.
        const scan = scanText(text, path.extname(entry.name));
        parsed++;
        repoFileScanCache.set(abs, stamp, scan);
        infos.push({ rel, ...scan });
        if (indexFile !== undefined) walked.set(rel, entryOf(stat, scan));
      }
    }
  };
  walk(opts.root);
  // Only a complete walk is evidence about what no longer exists: it drops the
  // facts of files under this root it did not see (deleted, moved, filtered).
  if (walkComplete) repoFileScanCache.pruneUnder(opts.root, seen);

  if (indexFile !== undefined && (walkComplete || walked.size > 0)) {
    // The persistent index mirrors this walk: seen entries replace their loaded
    // ones, and a complete walk over the whole scope also drops loaded entries
    // it did not see — a deleted file is pruned from the persistent layer too.
    // A partial walk (the file cap, an unreadable directory) only adds; a write
    // failure leaves the old file in place.
    const loaded = index();
    const rootRel = path.relative(opts.cwd, opts.root);
    const insideCwd = rootRel === "" || (rootRel !== ".." && !rootRel.startsWith(`..${path.sep}`) && !path.isAbsolute(rootRel));
    const dropPrefix = walkComplete && insideCwd ? (rootRel === "" ? "" : `${rootRel}${path.sep}`) : undefined;
    const next = mergeRepoMapEntries(loaded.entries, walked, { dropPrefix });
    saveRepoMapIndex(indexFile, next, { raw: loaded.kind === "valid" ? loaded.raw : undefined });
  }

  if (infos.length === 0) return { empty: true };

  // Ruling **1400**: the rank memo key — every input rankFiles consumes.
  const rankParts: string[] = [`root:${opts.root}`, `tests:${opts.includeTests === true ? 1 : 0}`];
  for (const info of infos) rankParts.push(`${info.rel}\u0000${stamps.get(info.rel) ?? ""}`);
  rankParts.sort();
  rankParts.push(`focus:${[...focusSet].sort().join("\u0001")}`);
  rankParts.push(`mentioned:${[...(opts.mentionedIdents ?? [])].sort().join("\u0001")}`);
  if (opts.cochangeBonuses !== undefined && opts.cochangeBonuses.size > 0) {
    const co = [...opts.cochangeBonuses.entries()].sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)).map(([k, v]) => `${k}=${v}`);
    rankParts.push(`cochange:${co.join("\u0001")}`);
  }
  const rankKey = sha256Hex(rankParts.join("\n"));
  let ranks = rankCacheGet(rankKey);
  if (ranks === undefined) {
    // Def files per ident (ruling **1271**: edges feed EVERY definer, HorizonCode
    // MultiDiGraph-style, instead of first-definer-wins only).
    const defFiles = new Map<string, string[]>();
    for (const info of infos) {
      for (const def of info.defs) {
        const list = defFiles.get(def) ?? [];
        list.push(info.rel);
        defFiles.set(def, list);
      }
    }

    const focusIdents = new Set<string>();
    for (const info of infos) if (focusSet.has(info.rel)) for (const def of info.defs) focusIdents.add(def);
    const mentionedIdents = new Set(opts.mentionedIdents ?? []);

    const allFiles = infos.map((i) => i.rel);
    const edges = new Map<string, Map<string, number>>();
    const addEdge = (from: string, to: string, weight: number): void => {
      const outgoing = edges.get(from) ?? new Map<string, number>();
      outgoing.set(to, (outgoing.get(to) ?? 0) + weight);
      edges.set(from, outgoing);
    };
    for (const from of infos) {
      const fromMultiplier = focusSet.has(from.rel) ? FOCUS_EDGE_MULTIPLIER : 1;
      for (const [ident, count] of from.tokenCounts) {
        const definers = defFiles.get(ident);
        if (definers === undefined) continue;
        const shape =
          identShapeMultiplier(ident) *
          (definers.length > MANY_DEFINERS_THRESHOLD ? MANY_DEFINERS_MULTIPLIER : 1) *
          (mentionedIdents.has(ident) ? MENTIONED_IDENT_MULTIPLIER : 1);
        const base = Math.sqrt(count) * (1 + (focusIdents.has(ident) ? FOCUS_IDENT_MULTIPLIER : 0)) * fromMultiplier * shape;
        for (const to of definers) {
          if (to === from.rel) continue;
          addEdge(from.rel, to, base);
        }
      }
    }

    // EXPERIMENTAL (HZ_REPO_COCHANGE=1): add the bounded git co-change bonus to
    // both directions of each pair. With the flag off (or no bonuses) this block
    // never runs, so the lexical edges above are byte-identical to before.
    if (cochangesEnabled() && opts.cochangeBonuses !== undefined && opts.cochangeBonuses.size > 0) {
      const known = new Set(allFiles);
      for (const [key, bonus] of opts.cochangeBonuses) {
        const sep = key.indexOf("\u0000");
        if (sep <= 0) continue;
        const a = key.slice(0, sep);
        const b = key.slice(sep + 1);
        if (a === b || !known.has(a) || !known.has(b)) continue;
        addEdge(a, b, bonus);
        addEdge(b, a, bonus);
      }
    }

    const personalization = new Map<string, number>();
    for (const file of focusSet) if (allFiles.includes(file)) personalization.set(file, 1);

    ranks = rankFiles(allFiles, edges, personalization.size > 0 ? personalization : undefined);

    rankCacheSet(rankKey, ranks);
  }
  const ranked: RankedFile[] = infos
    .map((info) => ({ rel: info.rel, defs: info.defs, rank: ranks.get(info.rel) ?? 0 }))
    .sort((a, b) => (b.rank !== a.rank ? b.rank - a.rank : a.rel < b.rel ? -1 : 1));

  // Files with nothing to render (no defs) never make the map body.
  const renderable = ranked.filter((f) => f.defs.length > 0);
  const fileCursor = Math.max(0, Math.floor(opts.fileCursor ?? 0));
  const paged = renderable.slice(fileCursor);
  const useSymbolPaging = opts.symbolCursor !== undefined;
  const symbolCursor = Math.max(0, Math.floor(opts.symbolCursor ?? 0));

  let body: string;
  let tokens: number;
  let count: number;
  let budgetOmitted: number;
  let tailOmitted: number;
  let nextFileCursor: number | undefined;
  let nextSymbolCursor: number | undefined;

  if (useSymbolPaging) {
    const symbols = flattenRepoMapSymbols(paged).slice(symbolCursor);
    const picked = pickSymbolsByBudget(symbols, maxTokens);
    count = picked.count;
    tokens = picked.tokens;
    body = renderSymbols(symbols.slice(0, count));
    budgetOmitted = symbols.length - count;
    tailOmitted = 0;
    const tailSym = symbols.length - count;
    nextSymbolCursor = tailSym > 0 ? symbolCursor + count : undefined;
    if (nextSymbolCursor === undefined && fileCursor + paged.length < renderable.length) {
      nextFileCursor = fileCursor + paged.length;
    }
  } else {
    const picked = pickByBudget(paged, maxTokens);
    count = picked.count;
    tokens = picked.tokens;
    body = renderMap(paged, count);
    budgetOmitted = paged.length - count;
    tailOmitted = renderable.length - fileCursor - count;
    nextFileCursor = tailOmitted > 0 ? fileCursor + count : undefined;
  }

  const stats = `[repo_map: ${count} ${useSymbolPaging ? `symbol${count === 1 ? "" : "s"}` : `file${count === 1 ? "" : "s"}`}, ~${tokens} tokens${budgetOmitted > 0 ? `, ${budgetOmitted} omitted by budget` : ""}${fileCursor > 0 ? `, fileCursor ${fileCursor}` : ""}${symbolCursor > 0 ? `, symbolCursor ${symbolCursor}` : ""}${nextFileCursor !== undefined ? `, nextFileCursor ${nextFileCursor}` : ""}${nextSymbolCursor !== undefined ? `, nextSymbolCursor ${nextSymbolCursor}` : ""}, cache: ${reused} reused, ${parsed} parsed]`;
  const marker =
    budgetOmitted > 0 || nextFileCursor !== undefined || nextSymbolCursor !== undefined
      ? `\n[truncated: pass maxTokens (hard ${HARD_MAX_TOKENS}), focus, fileCursor${nextFileCursor !== undefined ? `=${nextFileCursor}` : ""}, or symbolCursor${nextSymbolCursor !== undefined ? `=${nextSymbolCursor}` : ""} for the next slice]`
      : "";

  return {
    map: `${body}\n${stats}${marker}`,
    tokens,
    filesIncluded: count,
    filesOmitted: budgetOmitted + Math.max(0, tailOmitted),
    truncated: budgetOmitted > 0 || nextFileCursor !== undefined || nextSymbolCursor !== undefined,
    nextFileCursor,
    nextSymbolCursor,
    cacheReused: reused,
    cacheParsed: parsed,
  };
}

export const repoMapTool: Tool = {
  name: "repo_map",
  description:
    "Produce a token-budgeted structural map of the repository (top definitions per file, ranked by relevance). For orientation without reading everything.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Subdirectory to map (default: workspace root)." },
      maxTokens: { type: "number", description: `Token budget (default ${DEFAULT_MAX_TOKENS}, hard ${HARD_MAX_TOKENS}).` },
      focus: {
        type: "array",
        items: { type: "string" },
        description: "Files to personalise the ranking toward, e.g. the files under discussion.",
      },
      includeTests: { type: "boolean", description: "Include test-looking paths (default false)." },
      fileCursor: {
        type: "number",
        description: "Ranked-file offset for paging; use nextFileCursor from a prior truncated map.",
      },
      symbolCursor: {
        type: "number",
        description:
          "Definition-row offset (after fileCursor slice) for symbol-level paging; use nextSymbolCursor from a prior truncated map.",
      },
      symbolGraph: {
        type: "boolean",
        description:
          "When true, append a lexical exported-symbol adjacency slice (requires index; persist when HZ_SYMBOL_GRAPH=1).",
      },
      symbolGraphQuery: {
        type: "string",
        description: "Optional exported symbol name to narrow the symbolGraph section.",
      },
      fallbackLadder: {
        type: "boolean",
        description: "When true (default), climb focus → repo → plain max-budget ladder if the map would be empty.",
      },
    },
  },

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    try {
      const rootInput = typeof args.path === "string" && args.path !== "" ? args.path : ".";
      // D-1: guard and scan the REAL root (see glob.ts).
      const root = resolveRealTarget(ctx.cwd, rootInput, ctx.workspace).real;
      const action: GuardAction = { kind: "fs.read", target: root };
      const decision = await ctx.guard(action);
      if (decision.decision === "deny") {
        return fail(`denied by policy${decision.reason ? `: ${decision.reason}` : ""}`);
      }
      if (decision.decision === "ask") {
        const ok = await ctx.approve({ title: `Map ${relPath(ctx.cwd, root)}`, detail: root, kind: "fs.read" }, action);
        if (!ok) return fail("declined by user");
      }

      // Under-admission (ruling 564): the durable index is an fs.write. Deny/ask
      // skip persistence only — the read map still runs.
      const indexPath = repoMapCachePath(ctx.workspace);
      let indexFile: string | undefined = indexPath;
      const cacheWrite: GuardAction = { kind: "fs.write", target: indexPath };
      const cacheDecision = await ctx.guard(cacheWrite);
      if (cacheDecision.decision === "deny") {
        indexFile = undefined;
      } else if (cacheDecision.decision === "ask") {
        const ok = await ctx.approve(
          { title: `Write repo-map cache ${relPath(ctx.cwd, indexPath)}`, detail: indexPath, kind: "fs.write" },
          cacheWrite,
        );
        if (!ok) indexFile = undefined;
      }

      const focus = Array.isArray(args.focus) ? args.focus.filter((f): f is string => typeof f === "string") : undefined;
      const includeTests = args.includeTests === true;
      const maxTokens = typeof args.maxTokens === "number" && args.maxTokens > 0 ? args.maxTokens : undefined;
      const fileCursor = typeof args.fileCursor === "number" && args.fileCursor >= 0 ? Math.floor(args.fileCursor) : undefined;
      const symbolCursor =
        typeof args.symbolCursor === "number" && args.symbolCursor >= 0 ? Math.floor(args.symbolCursor) : undefined;
      const useLadder = args.fallbackLadder !== false;
      // B-2: derive "no files in context" from the session's file-touching tools
      // (read/edit/write/apply_patch), not only from the explicit `focus` arg.
      const hasFilesInContext = sessionHasFilesInContext(ctx.sessionId);
      const signals = { hasFilesInContext, contextWindowTokens: ctx.contextWindowTokens };
      const budget = effectiveRepoMapBudget(focus, maxTokens, signals);

      const mapOpts: RepoMapOptions = {
        root,
        cwd: ctx.cwd,
        focus,
        includeTests,
        maxTokens: budget,
        fileCursor,
        symbolCursor,
        indexFile,
        hasFilesInContext,
        contextWindowTokens: ctx.contextWindowTokens,
        mentionedIdents: conversationIdentsForSession(ctx.sessionId),
      };
      // EXPERIMENTAL (HZ_REPO_COCHANGE=1): compute the bounded git co-change
      // bonuses before the synchronous build. Fail-closed inside the helper
      // (untrusted workspace, missing git, spawn refusal, empty history all
      // yield an empty map); the flag-off path spawns nothing.
      if (cochangesEnabled()) {
        try {
          const trusted = cochangeWorkspaceTrusted(ctx.workspace, loadConfig(process.env).trustedWorkspaceHooks);
          const cochangePath = cochangeCachePath(ctx.workspace);
          let persistCochange = true;
          const cochangeWrite: GuardAction = { kind: "fs.write", target: cochangePath };
          const cochangeDecision = await ctx.guard(cochangeWrite);
          if (cochangeDecision.decision === "deny") {
            persistCochange = false;
          } else if (cochangeDecision.decision === "ask") {
            const ok = await ctx.approve(
              {
                title: `Write repo-map cochange cache ${relPath(ctx.cwd, cochangePath)}`,
                detail: cochangePath,
                kind: "fs.write",
              },
              cochangeWrite,
            );
            if (!ok) persistCochange = false;
          }
          const cochangeBonuses = await computeCochangeBonuses({
            workspace: ctx.workspace,
            stateDir: kernelStateDir(ctx.workspace),
            trusted,
            files: focus,
            persistCache: persistCochange,
          });
          if (cochangeBonuses.size > 0) mapOpts.cochangeBonuses = cochangeBonuses;
        } catch {
          /* co-change is best-effort: never fail a map call */
        }
      }
      const result = useLadder ? buildRepoMapWithLadder(mapOpts) : buildRepoMap(mapOpts);
      if ("empty" in result) return fail("empty workspace");

      let output = result.map;
      const wantSymbolGraph =
        args.symbolGraph === true || (typeof args.symbolGraphQuery === "string" && args.symbolGraphQuery !== "");
      const persistGraph = symbolGraphEnabled();
      if ((wantSymbolGraph || persistGraph) && indexFile !== undefined) {
        const index = loadRepoMapIndex(indexFile);
        if (index.entries.size > 0) {
          const graph = buildExportedSymbolGraph(index.entries);
          if (persistGraph) {
            const graphPath = symbolGraphCachePath(ctx.workspace);
            let persistSymbolGraph = true;
            const graphWrite: GuardAction = { kind: "fs.write", target: graphPath };
            const graphDecision = await ctx.guard(graphWrite);
            if (graphDecision.decision === "deny") {
              persistSymbolGraph = false;
            } else if (graphDecision.decision === "ask") {
              const ok = await ctx.approve(
                {
                  title: `Write symbol-graph cache ${relPath(ctx.cwd, graphPath)}`,
                  detail: graphPath,
                  kind: "fs.write",
                },
                graphWrite,
              );
              if (!ok) persistSymbolGraph = false;
            }
            if (persistSymbolGraph) saveSymbolGraphIfChanged(graphPath, graph);
          }
          if (wantSymbolGraph) {
            const query =
              typeof args.symbolGraphQuery === "string" && args.symbolGraphQuery !== ""
                ? args.symbolGraphQuery
                : undefined;
            output = `${output}\n\n${renderSymbolGraphSection(graph, { query })}`;
          }
        }
      }

      return { ok: true, output };
    } catch (e) {
      tunnelPermissionError(e);
      return fail(msg(e));
    }
  },
};
