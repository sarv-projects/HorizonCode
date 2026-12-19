/**
 * external-agent-migration.ts — Discover & import rules, MCP servers, and skills
 * from Claude Code, Codex, and OpenCode into HorizonCode.
 *
 * Non-destructive by default:
 * - Rules: appends clearly delimited sections to `<workspace>/AGENTS.md` (idempotent).
 * - MCP: merges non-conflicting server entries into `~/.config/horizon/config.json`.
 * - Skills: copies `SKILL.md` into `<workspace>/.hz/skills/<name>/SKILL.md` without overwriting existing skills.
 */

import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { userConfigDir } from "./paths";

export type ExternalAgentSource = "claude-code" | "codex" | "opencode";
export type MigrationItemKind = "rules" | "mcp" | "skill";

export interface MigrationMcpServer {
  name: string;
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
}

export interface ExternalMigrationItem {
  id: string;
  source: ExternalAgentSource;
  kind: MigrationItemKind;
  label: string;
  detail: string;
  sourcePath: string;
  /** Rules markdown content (kind === "rules"). */
  rulesContent?: string;
  /** Parsed MCP server entry (kind === "mcp"). */
  mcpServer?: MigrationMcpServer;
  /** Skill folder name + markdown content (kind === "skill"). */
  skillName?: string;
  skillContent?: string;
}

export interface MigrationApplyResult {
  imported: string[];
  skipped: string[];
  errors: string[];
}

function readTextSafe(filePath: string): string | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    const content = readFileSync(filePath, "utf8").trim();
    return content.length > 0 ? content : undefined;
  } catch {
    return undefined;
  }
}

function readJsonSafe(filePath: string): Record<string, unknown> | undefined {
  const txt = readTextSafe(filePath);
  if (!txt) return undefined;
  try {
    const parsed = JSON.parse(txt);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Minimal TOML parser for Codex `[mcp_servers.<name>]` blocks.
 * Handles `command = "..."`, `args = ["...", "..."]`, `url = "..."`, and `[mcp_servers.<name>.env]`.
 */
export function parseCodexMcpToml(tomlText: string): MigrationMcpServer[] {
  const servers = new Map<string, MigrationMcpServer>();
  let currentServer: string | undefined;
  let inEnv = false;

  const parseQuoted = (v: string): string => {
    const t = v.trim();
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
      return t.slice(1, -1);
    }
    return t;
  };

  const stripTomlComment = (raw: string): string => {
    let quote: '"' | "'" | null = null;
    let escaped = false;
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i]!;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (quote === '"' && ch === "\\") {
        escaped = true;
        continue;
      }
      if (quote) {
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "#") {
        return raw.slice(0, i);
      }
    }
    return raw;
  };

  const parseTomlStringArray = (inner: string): string[] => {
    const out: string[] = [];
    let cur = "";
    let quote: '"' | "'" | null = null;
    let escaped = false;
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i]!;
      if (escaped) {
        cur += ch;
        escaped = false;
        continue;
      }
      if (quote === '"' && ch === "\\") {
        escaped = true;
        cur += ch;
        continue;
      }
      if (quote) {
        cur += ch;
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        cur += ch;
      } else if (ch === ",") {
        const val = parseQuoted(cur);
        if (val) out.push(val);
        cur = "";
      } else {
        cur += ch;
      }
    }
    const tail = parseQuoted(cur);
    if (tail) out.push(tail);
    return out;
  };

  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const sec = line.match(/^\[([^\]]+)\]$/);
    if (sec) {
      const section = sec[1]!.trim();
      const envMatch = section.match(/^mcp_servers\.([^.\s]+)\.env$/);
      const srvMatch = section.match(/^mcp_servers\.([^.\s]+)$/);
      if (envMatch) {
        currentServer = parseQuoted(envMatch[1]!);
        inEnv = true;
        if (!servers.has(currentServer)) servers.set(currentServer, { name: currentServer });
      } else if (srvMatch) {
        currentServer = parseQuoted(srvMatch[1]!);
        inEnv = false;
        if (!servers.has(currentServer)) servers.set(currentServer, { name: currentServer });
      } else {
        currentServer = undefined;
        inEnv = false;
      }
      continue;
    }
    if (!currentServer) continue;
    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const key = kv[1]!.trim();
    const val = kv[2]!.trim();
    const entry = servers.get(currentServer)!;
    if (inEnv) {
      entry.env = entry.env ?? {};
      entry.env[key] = parseQuoted(val);
    } else if (key === "command") {
      entry.command = parseQuoted(val);
    } else if (key === "url") {
      entry.url = parseQuoted(val);
    } else if (key === "args" && val.startsWith("[") && val.endsWith("]")) {
      const inner = val.slice(1, -1).trim();
      entry.args = inner ? parseTomlStringArray(inner) : [];
    }
  }
  return [...servers.values()].filter((s) => Boolean(s.command || s.url));
}

function scanSkillsDir(
  dir: string,
  source: ExternalAgentSource,
  out: ExternalMigrationItem[],
  seen: Set<string>,
): void {
  if (!existsSync(dir)) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const skillPath = path.join(dir, e.name, "SKILL.md");
    const content = readTextSafe(skillPath);
    if (!content) continue;
    const id = `${source}:skill:${e.name}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      source,
      kind: "skill",
      label: `Skill: ${e.name}`,
      detail: `${source} · ${skillPath}`,
      sourcePath: skillPath,
      skillName: e.name,
      skillContent: content,
    });
  }
}

function extractMcpFromJsonMap(
  rawMap: unknown,
  source: ExternalAgentSource,
  sourcePath: string,
  out: ExternalMigrationItem[],
  seen: Set<string>,
): void {
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return;
  for (const [name, rawVal] of Object.entries(rawMap as Record<string, unknown>)) {
    if (!rawVal || typeof rawVal !== "object" || Array.isArray(rawVal)) continue;
    const obj = rawVal as Record<string, unknown>;
    let command: string | undefined;
    let args: string[] | undefined;
    let url: string | undefined;
    if (typeof obj.command === "string") {
      command = obj.command;
      if (Array.isArray(obj.args)) args = obj.args.map((a) => String(a));
    } else if (Array.isArray(obj.command) && obj.command.length > 0) {
      // OpenCode format: command: ["npx", "-y", "..."]
      command = String(obj.command[0]);
      args = obj.command.slice(1).map((a) => String(a));
    }
    if (typeof obj.url === "string") url = obj.url;
    if (!command && !url) continue;
    const id = `${source}:mcp:${name}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const envObj =
      obj.env && typeof obj.env === "object" && !Array.isArray(obj.env)
        ? Object.fromEntries(Object.entries(obj.env as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
        : obj.environment && typeof obj.environment === "object" && !Array.isArray(obj.environment)
          ? Object.fromEntries(
              Object.entries(obj.environment as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
            )
          : undefined;
    out.push({
      id,
      source,
      kind: "mcp",
      label: `MCP: ${name}`,
      detail: `${source} · ${command ? [command, ...(args ?? [])].join(" ") : url}`,
      sourcePath,
      mcpServer: { name, ...(command ? { command } : {}), ...(args ? { args } : {}), ...(url ? { url } : {}), ...(envObj ? { env: envObj } : {}) },
    });
  }
}

export function discoverExternalAgentItems(
  workspace: string,
  home: string = homedir(),
): ExternalMigrationItem[] {
  const out: ExternalMigrationItem[] = [];
  const seen = new Set<string>();

  // 1. Claude Code
  const claudeRulesCandidates = [
    path.join(workspace, "CLAUDE.md"),
    path.join(home, ".claude", "CLAUDE.md"),
  ];
  for (const p of claudeRulesCandidates) {
    const content = readTextSafe(p);
    if (content) {
      const scope = p.startsWith(workspace) ? "workspace" : "global";
      const id = `claude-code:rules:${scope}`;
      if (!seen.has(id)) {
        seen.add(id);
        out.push({
          id,
          source: "claude-code",
          kind: "rules",
          label: `Rules: CLAUDE.md (${scope})`,
          detail: `claude-code · ${content.split(/\r?\n/).length} lines`,
          sourcePath: p,
          rulesContent: content,
        });
      }
    }
  }
  for (const mcpPath of [path.join(workspace, ".mcp.json"), path.join(home, ".claude.json")]) {
    const doc = readJsonSafe(mcpPath);
    if (doc?.mcpServers) extractMcpFromJsonMap(doc.mcpServers, "claude-code", mcpPath, out, seen);
  }
  scanSkillsDir(path.join(workspace, ".claude", "skills"), "claude-code", out, seen);
  scanSkillsDir(path.join(home, ".claude", "skills"), "claude-code", out, seen);

  // 2. Codex
  const codexRulesPath = path.join(home, ".codex", "AGENTS.md");
  const codexRules = readTextSafe(codexRulesPath);
  if (codexRules) {
    out.push({
      id: "codex:rules:global",
      source: "codex",
      kind: "rules",
      label: "Rules: ~/.codex/AGENTS.md",
      detail: `codex · ${codexRules.split(/\r?\n/).length} lines`,
      sourcePath: codexRulesPath,
      rulesContent: codexRules,
    });
  }
  const codexConfigPath = path.join(home, ".codex", "config.toml");
  const codexToml = readTextSafe(codexConfigPath);
  if (codexToml) {
    for (const srv of parseCodexMcpToml(codexToml)) {
      const id = `codex:mcp:${srv.name}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        source: "codex",
        kind: "mcp",
        label: `MCP: ${srv.name}`,
        detail: `codex · ${srv.command ? [srv.command, ...(srv.args ?? [])].join(" ") : srv.url}`,
        sourcePath: codexConfigPath,
        mcpServer: srv,
      });
    }
  }
  scanSkillsDir(path.join(workspace, ".codex", "skills"), "codex", out, seen);
  scanSkillsDir(path.join(home, ".codex", "skills"), "codex", out, seen);

  // 3. OpenCode
  const ocConfigDir = path.join(home, ".config", "opencode");
  const ocRulesPath = path.join(ocConfigDir, "AGENTS.md");
  const ocRules = readTextSafe(ocRulesPath);
  if (ocRules) {
    out.push({
      id: "opencode:rules:global",
      source: "opencode",
      kind: "rules",
      label: "Rules: ~/.config/opencode/AGENTS.md",
      detail: `opencode · ${ocRules.split(/\r?\n/).length} lines`,
      sourcePath: ocRulesPath,
      rulesContent: ocRules,
    });
  }
  for (const ocJsonPath of [path.join(workspace, "opencode.json"), path.join(ocConfigDir, "opencode.json")]) {
    const doc = readJsonSafe(ocJsonPath);
    if (doc?.mcp) extractMcpFromJsonMap(doc.mcp, "opencode", ocJsonPath, out, seen);
  }
  scanSkillsDir(path.join(workspace, ".opencode", "skills"), "opencode", out, seen);
  scanSkillsDir(path.join(ocConfigDir, "skills"), "opencode", out, seen);

  return out;
}

export function applyExternalAgentMigration(
  items: readonly ExternalMigrationItem[],
  workspace: string,
  home: string = homedir(),
): MigrationApplyResult {
  const imported: string[] = [];
  const skipped: string[] = [];
  const errors: string[] = [];

  const rulesItems = items.filter((i) => i.kind === "rules" && i.rulesContent);
  const mcpItems = items.filter((i) => i.kind === "mcp" && i.mcpServer);
  const skillItems = items.filter((i) => i.kind === "skill" && i.skillName && i.skillContent);

  // 1. Rules -> <workspace>/AGENTS.md
  if (rulesItems.length > 0) {
    const agentsMdPath = path.join(workspace, "AGENTS.md");
    let current = readTextSafe(agentsMdPath) ?? "";
    let changed = false;
    for (const item of rulesItems) {
      const marker = `<!-- hz-imported:${item.id} -->`;
      if (current.includes(marker)) {
        skipped.push(`${item.label} (already imported)`);
        continue;
      }
      const block = `\n\n${marker}\n## Imported from ${item.source} (${path.basename(item.sourcePath)})\n\n${item.rulesContent!.trim()}\n`;
      current = (current ? current + block : block.trimStart());
      changed = true;
      imported.push(item.label);
    }
    if (changed) {
      try {
        writeFileSync(agentsMdPath, current.endsWith("\n") ? current : current + "\n", "utf8");
      } catch (e) {
        errors.push(`AGENTS.md write failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  // 2. MCP -> ~/.config/horizon/config.json (schema: mcp.servers is McpServerConfig[])
  if (mcpItems.length > 0) {
    const cfgDir = userConfigDir(home);
    const cfgPath = path.join(cfgDir, "config.json");
    try {
      if (!existsSync(cfgDir)) mkdirSync(cfgDir, { recursive: true });
      const doc = readJsonSafe(cfgPath) ?? {};
      const existingMcpObj =
        doc.mcp && typeof doc.mcp === "object" && !Array.isArray(doc.mcp)
          ? (doc.mcp as Record<string, unknown>)
          : {};
      const existingServers: Array<Record<string, unknown>> = Array.isArray(existingMcpObj.servers)
        ? [...(existingMcpObj.servers as Array<Record<string, unknown>>)]
        : [];
      const existingIds = new Set<string>(
        existingServers
          .map((s) => (typeof s?.id === "string" ? s.id.toLowerCase() : ""))
          .filter(Boolean),
      );
      let changed = false;
      for (const item of mcpItems) {
        const srv = item.mcpServer!;
        const slug =
          srv.name
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, "-")
            .replace(/^-+|-+$/g, "") || "mcp-server";
        if (existingIds.has(slug)) {
          skipped.push(`${item.label} (already configured)`);
          continue;
        }
        existingIds.add(slug);
        existingServers.push({
          id: slug,
          ...(srv.command ? { command: srv.command } : {}),
          ...(srv.args ? { args: srv.args } : {}),
          ...(srv.url ? { url: srv.url } : {}),
          ...(srv.env ? { env: srv.env } : {}),
        });
        changed = true;
        imported.push(item.label);
      }
      if (changed) {
        doc.mcp = { servers: existingServers };
        writeFileSync(cfgPath, JSON.stringify(doc, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
        if (process.platform !== "win32") {
          try {
            chmodSync(cfgPath, 0o600);
          } catch {
            // best-effort POSIX permissions
          }
        }
      }
    } catch (e) {
      errors.push(`MCP config write failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // 3. Skills -> <workspace>/.hz/skills/<name>/SKILL.md
  const skillsRoot = path.resolve(workspace, ".hz", "skills");
  for (const item of skillItems) {
    const safeName = item.skillName!.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^\.+/, "");
    const targetDir = path.resolve(skillsRoot, safeName);
    if (!safeName || !targetDir.startsWith(skillsRoot + path.sep)) {
      errors.push(`${item.label}: invalid skill name`);
      continue;
    }
    const targetFile = path.join(targetDir, "SKILL.md");
    if (existsSync(targetFile)) {
      skipped.push(`${item.label} (already exists)`);
      continue;
    }
    try {
      mkdirSync(targetDir, { recursive: true });
      writeFileSync(targetFile, item.skillContent!.endsWith("\n") ? item.skillContent! : item.skillContent! + "\n", "utf8");
      imported.push(item.label);
    } catch (e) {
      errors.push(`${item.label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return { imported, skipped, errors };
}
