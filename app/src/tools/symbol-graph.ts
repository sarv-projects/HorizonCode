/**
 * Lexical exported-symbol adjacency graph (ruling 713 slice).
 *
 * Built from the same per-file facts as `repo_map` (`defs`, `exported`, `refs`).
 * Edges are **lexical** identifier occurrences — not tree-sitter / AST call-graph.
 * Opt-in persistence at `<state>/repo-map/symbol-graph.json` when `HZ_SYMBOL_GRAPH=1`.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { sha256Hex } from "../core/canon";
import type { KernelClient } from "../core/kernel-client";
import * as path from "node:path";
import { withEffectR170BunMutationFenceSyncForStateFile } from "../core/effect-r170-bun-mutation-fence";
import { effectHostKernelMode } from "../core/effect-kernel-mutation-route";
import type { RepoMapFileEntry } from "./repo-map-cache";
import { workspaceStateDir } from "../core/paths";

export const SYMBOL_GRAPH_VERSION = 1;
export const SYMBOL_GRAPH_MAX_BYTES = 2 * 1024 * 1024;
export const SYMBOL_GRAPH_MAX_SYMBOLS = 8_000;
export const SYMBOL_GRAPH_MAX_IMPORTERS_PER_SYMBOL = 300;

export type ExportedSymbolRecord = {
  definePaths: string[];
  importers: string[];
};

export type ExportedSymbolGraph = {
  version: typeof SYMBOL_GRAPH_VERSION;
  symbols: Record<string, ExportedSymbolRecord>;
};

const isUnix = process.platform !== "win32";

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** True when durable symbol-graph build/persist is allowed (`HZ_SYMBOL_GRAPH=1`). */
export function symbolGraphEnabled(): boolean {
  return process.env.HZ_SYMBOL_GRAPH === "1";
}

/** On-disk path: `<state root>/repo-map/symbol-graph.json`. */
export function symbolGraphCachePath(workspace: string): string {
  return path.join(workspaceStateDir(workspace), "repo-map", "symbol-graph.json");
}

function validRecord(value: unknown): value is ExportedSymbolRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Partial<ExportedSymbolRecord>;
  if (!Array.isArray(r.definePaths) || !r.definePaths.every((p) => typeof p === "string")) return false;
  if (!Array.isArray(r.importers) || !r.importers.every((p) => typeof p === "string")) return false;
  return true;
}

/** Build exported-symbol → importer-file adjacency from repo_map index entries. Pure, deterministic. */
export function buildExportedSymbolGraph(
  entries: Map<string, RepoMapFileEntry> | Iterable<[string, RepoMapFileEntry]>,
): ExportedSymbolGraph {
  const exportedDefine = new Map<string, Set<string>>();
  for (const [rel, entry] of entries) {
    for (let i = 0; i < entry.defs.length; i++) {
      if (!entry.exported[i]) continue;
      const name = entry.defs[i];
      const set = exportedDefine.get(name) ?? new Set<string>();
      set.add(rel);
      exportedDefine.set(name, set);
    }
  }

  const importers = new Map<string, Set<string>>();
  for (const [rel, entry] of entries) {
    for (const [ident, count] of Object.entries(entry.refs)) {
      if (count <= 0) continue;
      const defs = exportedDefine.get(ident);
      if (defs === undefined) continue;
      if (defs.has(rel)) continue;
      const set = importers.get(ident) ?? new Set<string>();
      set.add(rel);
      importers.set(ident, set);
    }
  }

  const symbols: Record<string, ExportedSymbolRecord> = {};
  const names = [...exportedDefine.keys()].sort().slice(0, SYMBOL_GRAPH_MAX_SYMBOLS);
  for (const name of names) {
    const definePaths = [...(exportedDefine.get(name) ?? [])].sort();
    let imp = [...(importers.get(name) ?? [])].sort();
    if (imp.length > SYMBOL_GRAPH_MAX_IMPORTERS_PER_SYMBOL) {
      imp = imp.slice(0, SYMBOL_GRAPH_MAX_IMPORTERS_PER_SYMBOL);
    }
    symbols[name] = { definePaths, importers: imp };
  }
  return { version: SYMBOL_GRAPH_VERSION, symbols };
}

/** Importers of an exported symbol, excluding defining paths (query helper). */
export function importersOfSymbol(
  graph: ExportedSymbolGraph,
  symbol: string,
  definingPaths?: ReadonlySet<string>,
): string[] {
  const rec = graph.symbols[symbol];
  if (rec === undefined) return [];
  const skip = definingPaths ?? new Set(rec.definePaths);
  return rec.importers.filter((p) => !skip.has(p));
}

/** Exported symbols defined in `filePath` (sorted, deterministic). */
export function exportsOfFile(graph: ExportedSymbolGraph, filePath: string): string[] {
  const out: string[] = [];
  for (const [name, rec] of Object.entries(graph.symbols)) {
    if (rec.definePaths.includes(filePath)) out.push(name);
  }
  return out.sort();
}

export type FileSymbolReference = {
  symbol: string;
  definePaths: string[];
};

/** Exported symbols from other files that `filePath` lexically references. */
export function referencesOfFile(graph: ExportedSymbolGraph, filePath: string): FileSymbolReference[] {
  const out: FileSymbolReference[] = [];
  for (const [name, rec] of Object.entries(graph.symbols)) {
    if (rec.importers.includes(filePath) && !rec.definePaths.includes(filePath)) {
      out.push({ symbol: name, definePaths: [...rec.definePaths] });
    }
  }
  return out.sort((a, b) => a.symbol.localeCompare(b.symbol));
}

export type SymbolSearchHit = {
  symbol: string;
  definePaths: string[];
  importers: string[];
  score: number;
};

/** Ranked symbol search (exact > prefix > substring, tie-broken by importer fan-in). */
export function searchSymbols(
  graph: ExportedSymbolGraph,
  query: string,
  limit = 20,
): SymbolSearchHit[] {
  const q = query.trim();
  if (q === "") return [];
  const qLower = q.toLowerCase();
  const hits: SymbolSearchHit[] = [];
  for (const [symbol, rec] of Object.entries(graph.symbols)) {
    const sLower = symbol.toLowerCase();
    let base = 0;
    if (symbol === q) base = 100;
    else if (sLower === qLower) base = 90;
    else if (symbol.startsWith(q)) base = 70;
    else if (sLower.startsWith(qLower)) base = 60;
    else if (sLower.includes(qLower)) base = 40;
    else continue;
    const fanBoost = Math.min(20, rec.importers.length);
    hits.push({
      symbol,
      definePaths: [...rec.definePaths],
      importers: [...rec.importers],
      score: base + fanBoost,
    });
  }
  hits.sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));
  return hits.slice(0, Math.max(1, limit));
}

export type SymbolBlastRadius = {
  symbol: string;
  definePaths: string[];
  directImporters: string[];
  transitiveFiles: string[];
  totalFiles: number;
};

/**
 * Compute bounded transitive blast radius of editing an exported symbol by
 * walking defining files -> importers -> symbols exported by those importers.
 */
export function symbolBlastRadius(
  graph: ExportedSymbolGraph,
  symbol: string,
  maxDepth = 3,
): SymbolBlastRadius {
  const rec = graph.symbols[symbol];
  if (rec === undefined) {
    return { symbol, definePaths: [], directImporters: [], transitiveFiles: [], totalFiles: 0 };
  }
  const depthLimit = Math.max(1, Math.min(maxDepth, 8));
  const defineSet = new Set(rec.definePaths);
  const directImporters = rec.importers.filter((p) => !defineSet.has(p));
  const visited = new Set<string>([...rec.definePaths, ...directImporters]);
  const transitive = new Set<string>();

  const exportsByFile = new Map<string, string[]>();
  for (const [symName, symRec] of Object.entries(graph.symbols)) {
    for (const defPath of symRec.definePaths) {
      const list = exportsByFile.get(defPath) ?? [];
      list.push(symName);
      exportsByFile.set(defPath, list);
    }
  }

  let frontier = [...directImporters];
  for (let depth = 1; depth < depthLimit && frontier.length > 0; depth++) {
    const next: string[] = [];
    for (const file of frontier) {
      for (const symName of exportsByFile.get(file) ?? []) {
        const symRec = graph.symbols[symName];
        if (!symRec) continue;
        for (const imp of symRec.importers) {
          if (visited.has(imp)) continue;
          visited.add(imp);
          transitive.add(imp);
          next.push(imp);
        }
      }
    }
    frontier = next;
  }

  const transitiveFiles = [...transitive].sort();
  return {
    symbol,
    definePaths: [...rec.definePaths],
    directImporters: [...directImporters].sort(),
    transitiveFiles,
    totalFiles: directImporters.length + transitiveFiles.length,
  };
}

/** Render a bounded symbol-graph slice for tool output. */
export function renderSymbolGraphSection(
  graph: ExportedSymbolGraph,
  opts?: { query?: string; maxSymbols?: number; maxImporters?: number },
): string {
  const maxSymbols = Math.max(1, Math.min(opts?.maxSymbols ?? 24, SYMBOL_GRAPH_MAX_SYMBOLS));
  const maxImporters = Math.max(1, Math.min(opts?.maxImporters ?? 12, SYMBOL_GRAPH_MAX_IMPORTERS_PER_SYMBOL));
  const lines = ["[symbol_graph: lexical exported adjacency, not AST call-graph]"];
  const query = opts?.query?.trim();
  const names =
    query !== undefined && query !== ""
      ? graph.symbols[query] !== undefined
        ? [query]
        : []
      : Object.keys(graph.symbols).sort().slice(0, maxSymbols);
  if (names.length === 0) {
    lines.push(query ? `(no exported symbol ${JSON.stringify(query)})` : "(empty)");
    return lines.join("\n");
  }
  for (const name of names) {
    const rec = graph.symbols[name];
    const defs = rec.definePaths.join(", ");
    const imp = rec.importers.slice(0, maxImporters);
    const impTail = rec.importers.length > imp.length ? `, …+${rec.importers.length - imp.length}` : "";
    lines.push(
      `${name} (${defs}) ← ${imp.length > 0 ? imp.join(", ") + impTail : "(no cross-file lexical refs)"}`,
    );
  }
  if (query === undefined && Object.keys(graph.symbols).length > names.length) {
    lines.push(`(capped at ${maxSymbols} symbols; pass symbolGraphQuery to narrow)`);
  }
  return lines.join("\n");
}

export type SymbolGraphLoad =
  | { kind: "valid"; graph: ExportedSymbolGraph }
  | { kind: "missing" }
  | { kind: "invalid"; reason: string };

export function loadSymbolGraphFile(file: string): SymbolGraphLoad {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return { kind: "missing" };
    return { kind: "invalid", reason: `unreadable (${msg(e)})` };
  }
  if (Buffer.byteLength(raw, "utf8") > SYMBOL_GRAPH_MAX_BYTES) {
    return { kind: "invalid", reason: `over the ${SYMBOL_GRAPH_MAX_BYTES} byte cap` };
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (e) {
    return { kind: "invalid", reason: `not JSON (${msg(e)})` };
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { kind: "invalid", reason: "not a graph object" };
  }
  const g = value as { version?: unknown; symbols?: unknown };
  if (g.version !== SYMBOL_GRAPH_VERSION) {
    return { kind: "invalid", reason: `unsupported version ${JSON.stringify(g.version ?? null)}` };
  }
  if (g.symbols === null || typeof g.symbols !== "object" || Array.isArray(g.symbols)) {
    return { kind: "invalid", reason: "symbols is not an object" };
  }
  for (const [key, rec] of Object.entries(g.symbols as Record<string, unknown>)) {
    if (!validRecord(rec)) return { kind: "invalid", reason: `symbol ${JSON.stringify(key)} malformed` };
  }
  return { kind: "valid", graph: { version: SYMBOL_GRAPH_VERSION, symbols: g.symbols as Record<string, ExportedSymbolRecord> } };
}

export function loadSymbolGraph(workspace: string): ExportedSymbolGraph | undefined {
  const loaded = loadSymbolGraphFile(symbolGraphCachePath(workspace));
  return loaded.kind === "valid" ? loaded.graph : undefined;
}

export interface SymbolGraphSave {
  ok: boolean;
  written: boolean;
  reason?: string;
}

/**
 * Kernel route registration (ruling 1383): set by createRuntime when a
 * KernelClient exists. Sync saves delegate to a serialized async CAS chain
 * (best-effort cache semantics mirror repo-map-cache ruling 1382).
 */
let symbolRoute: { kernel: KernelClient; workspace: string } | undefined;
let symbolWriteChain: Promise<void> = Promise.resolve();

export function setSymbolGraphRoute(kernel: KernelClient, workspace: string): void {
  symbolRoute = { kernel, workspace };
}

export function clearSymbolGraphRouteForTests(): void {
  symbolRoute = undefined;
}

/** Drain pending routed symbol-graph writes (tests / shutdown). */
export function flushSymbolGraphWrites(): Promise<void> {
  return symbolWriteChain;
}

function trustedSymbolRoute(): { kernel: KernelClient; workspace: string } | undefined {
  return symbolRoute !== undefined && symbolRoute.kernel.mode === "trusted" && effectHostKernelMode(process.env) !== "off"
    ? symbolRoute
    : undefined;
}

/** Kernel-routed symbol-graph save (ruling 1383, closes 1194 symbol OPEN). */
export async function saveSymbolGraphGuarded(
  kernel: KernelClient,
  workspace: string,
  file: string,
  graph: ExportedSymbolGraph,
): Promise<SymbolGraphSave> {
  const dir = path.dirname(file);
  try {
    mkdirSync(dir, { recursive: true });
    if (isUnix) chmodSync(dir, 0o700);
  } catch (e) {
    return { ok: false, written: false, reason: `mkdir (${msg(e)})` };
  }
  const body = JSON.stringify(graph);
  if (Buffer.byteLength(body, "utf8") > SYMBOL_GRAPH_MAX_BYTES) {
    return { ok: false, written: false, reason: "serialized graph over byte cap" };
  }
  const rel = path.relative(path.resolve(workspace), path.resolve(file));
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    return { ok: false, written: false, reason: "[effect-host-kernel] saveSymbolGraphGuarded refused: cache outside workspace" };
  }
  try {
    const current = existsSync(file) ? readFileSync(file, "utf8") : "";
    const result = await kernel.executeEffect({
      effectId: `symbol-graph-${randomBytes(8).toString("hex")}`,
      sandboxRoot: workspace,
      dispatch: {
        kind: "fs.write",
        spec: {
          path: rel,
          text: body,
          expectedPreimageDigest: existsSync(file) ? sha256Hex(current) : null,
        },
      },
    });
    if (result.verdict !== "settled") {
      return { ok: false, written: false, reason: `write (kernel write not settled: ${result.verdict})` };
    }
    if (isUnix) {
      try { chmodSync(file, 0o600); } catch { /* best effort */ }
    }
    return { ok: true, written: true };
  } catch (e) {
    return { ok: false, written: false, reason: `write (${msg(e)})` };
  }
}
/** Atomic save; failures are reported, never thrown. */
export function saveSymbolGraph(file: string, graph: ExportedSymbolGraph): SymbolGraphSave {
  const dir = path.dirname(file);
  try {
    mkdirSync(dir, { recursive: true });
    if (isUnix) chmodSync(dir, 0o700);
  } catch (e) {
    return { ok: false, written: false, reason: `mkdir (${msg(e)})` };
  }
  const body = JSON.stringify(graph);
  if (Buffer.byteLength(body, "utf8") > SYMBOL_GRAPH_MAX_BYTES) {
    return { ok: false, written: false, reason: "serialized graph over byte cap" };
  }
  // Ruling 1383: trusted registered kernel lands via serialized CAS chain.
  const symRouteNow = trustedSymbolRoute();
  if (symRouteNow !== undefined) {
    const k = symRouteNow.kernel;
    const ws = symRouteNow.workspace;
    const f = file;
    const g = graph;
    symbolWriteChain = symbolWriteChain.then(async () => {
      try {
        await saveSymbolGraphGuarded(k, ws, f, g);
      } catch {
        /* best effort: prior graph stays; next build rewrites */
      }
    });
    return { ok: true, written: true };
  }
  // Ruling 1194: under EffectHost-on refuse ambient Bun symbol-graph write (OwnerLog route OPEN).
  if (effectHostKernelMode(process.env) !== "off") {
    return {
      ok: false,
      written: false,
      reason: "[effect-host-kernel] saveSymbolGraph refused: ambient Bun write blocked under EffectHost",
    };
  }
  const tmp = path.join(dir, `.symbol-graph-${randomBytes(8).toString("hex")}.tmp`);
  try {
    return withEffectR170BunMutationFenceSyncForStateFile(file, () => {
      writeFileSync(tmp, body, "utf8");
      if (isUnix) chmodSync(tmp, 0o600);
      renameSync(tmp, file);
      if (isUnix) chmodSync(file, 0o600);
      return { ok: true, written: true };
    });
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* best-effort */
    }
    return { ok: false, written: false, reason: `write (${msg(e)})` };
  }
}

/** Skip rewrite when bytes unchanged (best-effort). */
export function saveSymbolGraphIfChanged(file: string, graph: ExportedSymbolGraph): SymbolGraphSave {
  const body = JSON.stringify(graph);
  try {
    const prev = readFileSync(file, "utf8");
    if (prev === body) {
      const st = statSync(file);
      if (isUnix && (st.mode & 0o777) !== 0o600) chmodSync(file, 0o600);
      return { ok: true, written: false };
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") {
      /* continue to write */
    }
  }
  return saveSymbolGraph(file, graph);
}