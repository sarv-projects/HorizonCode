/**
 * supersession.ts -- lexical fact supersession overlay + terminal-successor redirect
 * (plan Task 23 + Track D).
 *
 * A newer fact with the same exact lexical key supersedes older ones. Explicit
 * supersession chains (`supersededBy`) resolve to their terminal active successor
 * with a cycle guard and `matched_via` attribution. Dead memories and chains
 * terminating in dead memories are dropped from recall results.
 */

export interface MemoryFactRow {
  id: string;
  content: string;
  storedAtMs: number;
}

export interface SupersessionResult {
  active: MemoryFactRow[];
  supersededIds: string[];
}

export interface SupersessionNode {
  id: string;
  content: string;
  supersededBy?: string | null;
  dead?: boolean;
  storedAtMs?: number;
}

export type SupersessionLookup =
  | ReadonlyMap<string, SupersessionNode>
  | ((id: string) => SupersessionNode | undefined | null);

export interface TerminalSuccessorResolution {
  terminal: SupersessionNode | null;
  /** Original matched memory id when redirected; undefined if already terminal. */
  matched_via?: string;
  /** True when a cycle was detected or `maxDepth` was exceeded. */
  cycleDetected: boolean;
  /** True when dropped (missing, dead, terminates in dead, or cycle). */
  dropped: boolean;
  depth: number;
}

export interface RedirectedMatch<T extends { id: string; score: number }> {
  node: SupersessionNode;
  score: number;
  matched_via?: string;
  originalMatch: T;
}

/** Lowercased prefix before the first `:`, whitespace-normalized. */
export function factKey(content: string): string {
  const raw = typeof content === "string" ? content : "";
  const colon = raw.indexOf(":");
  const prefix = colon >= 0 ? raw.slice(0, colon) : raw;
  return prefix.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Group by exact factKey; keep the most-recent storedAtMs per group (stable
 * id tie-break: lexicographically smaller id wins an exact timestamp tie).
 * Active rows preserve input order; the rest are reported as supersededIds.
 */
export function applySupersession(facts: readonly MemoryFactRow[]): SupersessionResult {
  const groups = new Map<string, MemoryFactRow[]>();
  for (const fact of facts) {
    const key = factKey(fact.content);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [fact]);
    else group.push(fact);
  }

  const winnerIds = new Set<string>();
  for (const group of groups.values()) {
    let winner = group[0]!;
    for (let i = 1; i < group.length; i += 1) {
      const candidate = group[i]!;
      if (
        candidate.storedAtMs > winner.storedAtMs ||
        (candidate.storedAtMs === winner.storedAtMs && candidate.id < winner.id)
      ) {
        winner = candidate;
      }
    }
    winnerIds.add(winner.id);
  }

  const active = facts.filter((fact) => winnerIds.has(fact.id));
  const supersededIds = facts.filter((fact) => !winnerIds.has(fact.id)).map((fact) => fact.id);
  return { active, supersededIds };
}

function lookupNode(lookup: SupersessionLookup, id: string): SupersessionNode | null {
  const node = typeof lookup === "function" ? lookup(id) : lookup.get(id);
  return node ?? null;
}

/**
 * Walk a supersession chain from `id` to its terminal active successor.
 * Enforces a cycle guard (`visited` set + `maxDepth`, default 5).
 * Drops dead memories and any chain terminating in a dead or missing memory.
 */
export function resolveTerminalSuccessor(
  id: string,
  lookup: SupersessionLookup,
  maxDepth = 5,
): TerminalSuccessorResolution {
  const start = lookupNode(lookup, id);
  if (start === null || start.dead === true) {
    return { terminal: null, cycleDetected: false, dropped: true, depth: 0 };
  }

  const limit = Number.isFinite(maxDepth) && maxDepth >= 0 ? Math.floor(maxDepth) : 5;
  const visited = new Set<string>([start.id]);
  let current = start;
  let depth = 0;

  while (current.supersededBy != null && current.supersededBy.trim() !== "") {
    if (depth >= limit) {
      return { terminal: null, cycleDetected: true, dropped: true, depth };
    }
    const nextId = current.supersededBy.trim();
    if (visited.has(nextId)) {
      return { terminal: null, cycleDetected: true, dropped: true, depth };
    }
    const next = lookupNode(lookup, nextId);
    if (next === null || next.dead === true) {
      return { terminal: null, cycleDetected: false, dropped: true, depth: depth + 1 };
    }
    visited.add(next.id);
    current = next;
    depth += 1;
  }

  if (current.dead === true) {
    return { terminal: null, cycleDetected: false, dropped: true, depth };
  }

  return {
    terminal: current,
    ...(current.id !== id ? { matched_via: id } : {}),
    cycleDetected: false,
    dropped: false,
    depth,
  };
}

/**
 * Redirect ranked recall matches to their terminal active successors:
 * - Drops dead memories, cycles, and chains terminating in dead memories.
 * - Annotates redirected hits with `matched_via: originalId`.
 * - Deduplicates when the terminal successor also matched (keeping the highest
 *   score and clearing `matched_via` if the successor matched directly).
 */
export function redirectSupersededMatches<T extends { id: string; score: number }>(
  matches: readonly T[],
  lookup: SupersessionLookup,
  maxDepth = 5,
): Array<RedirectedMatch<T>> {
  const byTerminalId = new Map<string, RedirectedMatch<T>>();
  const order: string[] = [];

  for (const match of matches) {
    const resolved = resolveTerminalSuccessor(match.id, lookup, maxDepth);
    if (resolved.dropped || resolved.terminal === null) continue;

    const termId = resolved.terminal.id;
    const existing = byTerminalId.get(termId);
    if (existing === undefined) {
      byTerminalId.set(termId, {
        node: resolved.terminal,
        score: match.score,
        ...(resolved.matched_via !== undefined ? { matched_via: resolved.matched_via } : {}),
        originalMatch: match,
      });
      order.push(termId);
      continue;
    }

    // Deduplicate: keep highest score; if either match was direct (no matched_via),
    // treat the terminal as directly matched.
    const isDirect = resolved.matched_via === undefined || existing.matched_via === undefined;
    const bestScore = Math.max(existing.score, match.score);
    const bestOriginal = match.score > existing.score ? match : existing.originalMatch;
    byTerminalId.set(termId, {
      node: resolved.terminal,
      score: bestScore,
      ...(!isDirect && existing.matched_via !== undefined ? { matched_via: existing.matched_via } : {}),
      originalMatch: bestOriginal,
    });
  }

  return order
    .map((id) => byTerminalId.get(id)!)
    .sort((a, b) => b.score - a.score || a.node.id.localeCompare(b.node.id));
}
