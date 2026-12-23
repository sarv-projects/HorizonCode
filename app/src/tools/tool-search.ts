/**
 * `tool_search` — the Direct meta-tool that discovers Deferred tools
 * (research §1.6, HorizonCode ToolExposure reference).
 *
 * Deferred tools are absent from the default spec list. The model finds one by
 * describing what it needs; this tool scores each Deferred candidate's
 * search_info (name + description + keywords) against the query tokens. A
 * matched tool is recorded in the per-session discovery registry (so it becomes
 * visible in toolSpecs(sessionId) and callable for the rest of the session) and
 * its full spec is returned so the model can call it immediately.
 *
 * The matching is DATA-DRIVEN over search_info — there is no per-tool-id logic
 * here; adding a new Deferred tool needs no change to this file.
 */

import type { Tool, ToolContext, ToolResult } from "../contracts";
import { deferredSearchCandidates, discoverDeferredTools, getTool } from "./index";
import { metricContract } from "../core/metrics";
import { renderToolLoadoutDelta } from "../core/tool-loadout-delta";

/** Split a string into lowercased alphanumeric tokens. */
function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
}

export interface SearchableToolCandidate {
  name: string;
  description: string;
  keywords: readonly string[];
}

/**
 * Field-weighted relevance score for a deferred tool candidate.
 * Hierarchy: exact name (100) > name prefix (50) > name tokens (30/18) >
 * keyword tokens (20/12) > description tokens (8/4). Returns 0 when unmatched.
 */
export function scoreToolCandidate(query: string, candidate: SearchableToolCandidate): number {
  const qNorm = query.trim().toLowerCase();
  if (qNorm === "") return 0;
  const queryTokens = tokenize(qNorm);
  if (queryTokens.length === 0) return 0;

  const nameNorm = candidate.name.toLowerCase();
  const nameTokens = tokenize(candidate.name);
  const keywordTokens = candidate.keywords.flatMap((k) => tokenize(k));
  const descTokens = tokenize(candidate.description);

  let score = 0;
  if (nameNorm === qNorm) score += 100;
  else if (nameNorm.startsWith(qNorm)) score += 50;

  const bestTokenScore = (q: string, tokens: readonly string[], exact: number, partial: number): number => {
    let best = 0;
    for (const h of tokens) {
      if (h === q) return exact;
      if (q.length >= 3 && h.length >= 3 && (h.includes(q) || q.includes(h))) {
        if (partial > best) best = partial;
      }
    }
    return best;
  };

  for (const q of queryTokens) {
    score += bestTokenScore(q, nameTokens, 30, 18);
    score += bestTokenScore(q, keywordTokens, 20, 12);
    score += bestTokenScore(q, descTokens, 8, 4);
  }
  return score;
}

/**
 * H-7/ruling 529 (repo-wide sweep): the "Unlocked N tool(s)" count the
 * `tool_search` result prints is a published number. This parallel surface
 * carries its contract; the tool's human `output` string is unchanged. The
 * population is exactly the matched specs returned in this call, and nothing
 * is excluded — every matched spec that resolved to a tool is counted.
 */
export function toolSearchPublication(specs: readonly { name: string }[]): string[] {
  const anchor = "none — first tool-search unlock in this session (no prior unlock to compare against)";
  const population = `the ${specs.length} deferred tool spec(s) matched and returned in this tool-search call`;
  const excludes = "none — every matched spec that resolved to a registered tool is counted";
  return [
    metricContract({
      metric: "tool search unlocked tools",
      anchor,
      population,
      excludes,
      value: specs.length,
    }),
  ];
}

export type ToolSearchDetail = "name" | "summary" | "schema";

function parseDetailLevel(value: unknown): ToolSearchDetail {
  if (value === "name" || value === "summary" || value === "schema") return value;
  return "schema";
}

function summarizeDescription(description: string): string {
  const lines = description
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(
      (l) =>
        l !== "" &&
        !l.startsWith("=== BEGIN UNTRUSTED MCP DATA ===") &&
        !l.startsWith("=== END UNTRUSTED MCP DATA ===") &&
        !l.startsWith("source: mcp tool "),
    );
  const flat = lines.join(" ").replace(/\s+/g, " ").trim();
  return flat.length > 160 ? `${flat.slice(0, 157)}...` : flat;
}

export const toolSearchTool: Tool = {
  name: "tool_search",
  description:
    "Search for additional (deferred) tools by describing what you need. Matching tools are unlocked " +
    "for the rest of the session and their full specs are returned so you can call them immediately.",
  parameters: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "What you want to do (e.g. 'start a dev server on localhost'). Matched against deferred tool names, descriptions, and keywords.",
      },
      maxResults: {
        type: "number",
        description: "Optional maximum number of top-ranked deferred tools to unlock (1-50).",
      },
    },
    required: ["query"],
  },

  // Always visible: the one entry point for discovering Deferred tools.
  exposure: "direct",

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    try {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      if (query === "") return { ok: false, output: "", error: "query is required" };
      const detail = parseDetailLevel(args.detail);

      const queryTokens = tokenize(query);
      if (queryTokens.length === 0) {
        return { ok: true, output: "No searchable terms in the query; no deferred tools matched." };
      }

      const scored: Array<{ name: string; score: number }> = [];
      for (const candidate of deferredSearchCandidates()) {
        const score = scoreToolCandidate(query, candidate);
        if (score > 0) scored.push({ name: candidate.name, score });
      }
      scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.name.localeCompare(b.name)));
      const rawCap = typeof args.maxResults === "number" && Number.isFinite(args.maxResults) ? Math.floor(args.maxResults) : 0;
      const cap = rawCap > 0 ? Math.min(50, rawCap) : scored.length;
      const matched = scored.slice(0, cap).map((s) => s.name);

      if (matched.length === 0) {
        return { ok: true, output: `No deferred tools matched "${query}".` };
      }

      // Unlock the matched tools for the rest of this session. A prefix-safe
      // system delta announces the loadout change (Group B) — the frozen prompt
      // prefix itself is never rewritten.
      const loadoutDelta = discoverDeferredTools(ctx.sessionId, matched);
      const loadoutNotice = renderToolLoadoutDelta(loadoutDelta);

      // Return the matched specs at the requested detail level ("name" | "summary" | "schema").
      const specs = matched
        .map((name) => getTool(name))
        .filter((t): t is Tool => t !== undefined)
        .map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));

      const formattedSpecs = specs.map((s) => {
        if (detail === "name") return `- ${s.name}`;
        if (detail === "summary") return `- ${s.name}: ${summarizeDescription(s.description)}`;
        return `\n${s.name}: ${s.description}\nparameters: ${JSON.stringify(s.parameters)}`;
      });

      const lines = [
        `Unlocked ${specs.length} tool(s): ${specs.map((s) => s.name).join(", ")}. You can call them now.`,
        ...(loadoutNotice === undefined ? [] : [`\n${loadoutNotice}`]),
        ...formattedSpecs,
      ];
      return { ok: true, output: lines.join("\n") };
    } catch (e) {
      return { ok: false, output: "", error: e instanceof Error ? e.message : String(e) };
    }
  },
};
