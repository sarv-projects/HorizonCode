import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  deleteOAuthTokenDb,
  oauthCredentialsDbPath,
  readOAuthTokenDb,
  writeOAuthTokenDb,
} from "../../src/core/auth/credential-db";
import {
  KEYRING_SENTINEL,
  osKeyringStatus,
  setOsKeyringBackendForTest,
  shouldUseOsKeyring,
  type KeyringSecretPayload,
  type OsKeyringBackend,
} from "../../src/core/auth/os-keyring";
import {
  applyExternalAgentMigration,
  discoverExternalAgentItems,
  parseCodexMcpToml,
} from "../../src/core/external-agent-migration";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  setOsKeyringBackendForTest(null);
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore Windows file-lock cleanup race
    }
  }
});

describe("OS Keyring + credential-db integration", () => {
  test("temp-home disables OS keyring by default unless overridden or test backend injected", () => {
    const fakeHome = makeTempDir("hz-kr-home-");
    expect(shouldUseOsKeyring(fakeHome, {})).toBe(false);
    expect(shouldUseOsKeyring(fakeHome, { HZ_OS_KEYRING: "on" })).toBe(true);
    expect(shouldUseOsKeyring(os.homedir(), { HZ_DISABLE_OS_KEYRING: "1" })).toBe(false);
    expect(shouldUseOsKeyring(os.homedir(), { HZ_OS_KEYRING: "off" })).toBe(false);
  });

  test("round-trips OAuth tokens through injected OS keyring backend and stores sentinel in SQLite", () => {
    const fakeHome = makeTempDir("hz-kr-db-");
    const store = new Map<string, KeyringSecretPayload>();
    const backend: OsKeyringBackend = {
      kind: "custom",
      isAvailable: () => true,
      get: (account) => store.get(account),
      set: (account, payload) => {
        store.set(account, payload);
        return true;
      },
      delete: (account) => store.delete(account),
    };
    setOsKeyringBackendForTest(backend);
    expect(osKeyringStatus(fakeHome).active).toBe(true);

    writeOAuthTokenDb(
      {
        provider: "openai",
        accessToken: "sk-oauth-secret-access-1234",
        refreshToken: "rt-secret-refresh-5678",
        tokenType: "Bearer",
        obtainedAt: "2026-12-18T00:00:00.000Z",
        expiresAt: 2_000_000_000_000,
        scope: "read write",
      },
      fakeHome,
    );

    // Keyring should hold the real secret payload
    expect(store.size).toBe(1);
    const storedVal = [...store.values()][0]!;
    expect(storedVal.accessToken).toBe("sk-oauth-secret-access-1234");
    expect(storedVal.refreshToken).toBe("rt-secret-refresh-5678");

    // SQLite raw file should contain the sentinel, not the raw access token
    const dbPath = oauthCredentialsDbPath(fakeHome);
    expect(fs.existsSync(dbPath)).toBe(true);
    const dbRaw = fs.readFileSync(dbPath).toString("latin1");
    expect(dbRaw).toContain(KEYRING_SENTINEL);
    expect(dbRaw).not.toContain("sk-oauth-secret-access-1234");

    // Reading hydrates from keyring
    const loaded = readOAuthTokenDb("openai", fakeHome);
    expect(loaded).toBeDefined();
    expect(loaded?.accessToken).toBe("sk-oauth-secret-access-1234");
    expect(loaded?.refreshToken).toBe("rt-secret-refresh-5678");
    expect(loaded?.obtainedAt).toBe("2026-12-18T00:00:00.000Z");

    // Deleting removes from both keyring and SQLite
    expect(deleteOAuthTokenDb("openai", fakeHome)).toBe(true);
    expect(store.size).toBe(0);
    expect(readOAuthTokenDb("openai", fakeHome)).toBeUndefined();
  });

  test("falls back cleanly to SQLite when keyring write fails", () => {
    const fakeHome = makeTempDir("hz-kr-fallback-");
    const failingBackend: OsKeyringBackend = {
      kind: "custom",
      isAvailable: () => true,
      get: () => undefined,
      set: () => false,
      delete: () => false,
    };
    setOsKeyringBackendForTest(failingBackend);

    writeOAuthTokenDb(
      {
        provider: "anthropic",
        accessToken: "anth-fallback-token",
        tokenType: "Bearer",
        obtainedAt: "2026-12-18T00:00:00.000Z",
      },
      fakeHome,
    );

    const loaded = readOAuthTokenDb("anthropic", fakeHome);
    expect(loaded?.accessToken).toBe("anth-fallback-token");
  });
});

describe("External Agent Migration (/import)", () => {
  test("parses Codex config.toml [mcp_servers.*] sections", () => {
    const toml = `
model = "gpt-5"

[mcp_servers.filesystem]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-filesystem", "."]
enabled = true

[mcp_servers.remote_docs]
url = "https://mcp.example.com/sse"
`;
    const servers = parseCodexMcpToml(toml);
    const fsSrv = servers.find((s) => s.name === "filesystem");
    const docsSrv = servers.find((s) => s.name === "remote_docs");
    expect(fsSrv).toBeDefined();
    expect(fsSrv?.command).toBe("npx");
    expect(fsSrv?.args).toEqual(["-y", "@modelcontextprotocol/server-filesystem", "."]);
    expect(docsSrv?.url).toBe("https://mcp.example.com/sse");
  });

  test("discovers and idempotently migrates Claude Code, Codex, and OpenCode configs", () => {
    const ws = makeTempDir("hz-import-ws-");
    const home = makeTempDir("hz-import-home-");

    // Claude Code rules + MCP + skill
    fs.writeFileSync(path.join(ws, "CLAUDE.md"), "# Claude Rules\nAlways run tests before committing.\n", "utf8");
    fs.writeFileSync(
      path.join(ws, ".mcp.json"),
      JSON.stringify({ mcpServers: { claude_fs: { command: "npx", args: ["-y", "fs-mcp"] } } }),
      "utf8",
    );
    fs.mkdirSync(path.join(ws, ".claude", "skills", "tdd-helper"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".claude", "skills", "tdd-helper", "SKILL.md"), "# TDD Helper\n", "utf8");

    // Codex rules + MCP TOML
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(home, ".codex", "AGENTS.md"), "# Codex Global Rules\nBe concise.\n", "utf8");
    fs.writeFileSync(
      path.join(home, ".codex", "config.toml"),
      `[mcp_servers.codex_git]\ncommand = "uvx"\nargs = ["mcp-server-git"]\n`,
      "utf8",
    );

    // OpenCode MCP + skill
    fs.writeFileSync(
      path.join(ws, "opencode.json"),
      JSON.stringify({ mcp: { oc_docs: { type: "remote", url: "https://docs.example.com/mcp" } } }),
      "utf8",
    );
    fs.mkdirSync(path.join(ws, ".opencode", "skills", "release-notes"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".opencode", "skills", "release-notes", "SKILL.md"), "# Release Notes\n", "utf8");

    const items = discoverExternalAgentItems(ws, home);
    expect(items.length).toBeGreaterThanOrEqual(7);
    expect(items.some((i) => i.source === "claude-code" && i.kind === "rules")).toBe(true);
    expect(items.some((i) => i.source === "claude-code" && i.kind === "mcp")).toBe(true);
    expect(items.some((i) => i.source === "claude-code" && i.kind === "skill")).toBe(true);
    expect(items.some((i) => i.source === "codex" && i.kind === "rules")).toBe(true);
    expect(items.some((i) => i.source === "codex" && i.kind === "mcp")).toBe(true);
    expect(items.some((i) => i.source === "opencode" && i.kind === "mcp")).toBe(true);
    expect(items.some((i) => i.source === "opencode" && i.kind === "skill")).toBe(true);

    // First apply imports everything cleanly
    const first = applyExternalAgentMigration(items, ws, home);
    expect(first.errors).toEqual([]);
    expect(first.imported.length).toBe(items.length);

    // Verify AGENTS.md contains both rule sections
    const agentsMd = fs.readFileSync(path.join(ws, "AGENTS.md"), "utf8");
    expect(agentsMd).toContain("Always run tests before committing.");
    expect(agentsMd).toContain("Be concise.");

    // Verify HorizonCode config.json has all 3 MCP servers merged as schema-valid McpServerConfig[] array
    const hzCfg = JSON.parse(fs.readFileSync(path.join(home, ".config", "horizon", "config.json"), "utf8"));
    const servers = hzCfg.mcp?.servers as Array<{ id: string; command?: string; url?: string }>;
    expect(Array.isArray(servers)).toBe(true);
    expect(servers.find((s) => s.id === "claude-fs")?.command).toBe("npx");
    expect(servers.find((s) => s.id === "codex-git")?.command).toBe("uvx");
    expect(servers.find((s) => s.id === "oc-docs")?.url).toBe("https://docs.example.com/mcp");

    // Verify skills copied into .hz/skills
    expect(fs.existsSync(path.join(ws, ".hz", "skills", "tdd-helper", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(ws, ".hz", "skills", "release-notes", "SKILL.md"))).toBe(true);

    // Second apply is idempotent (skips already-imported items)
    const second = applyExternalAgentMigration(items, ws, home);
    expect(second.errors).toEqual([]);
    expect(second.imported.length).toBe(0);
    expect(second.skipped.length).toBe(items.length);

    // Rejects path-traversal skill names (e.g. "..")
    const traversal = applyExternalAgentMigration(
      [
        {
          id: "evil:skill:..",
          source: "claude-code",
          kind: "skill",
          label: "Skill: ..",
          detail: "evil",
          sourcePath: path.join(ws, "SKILL.md"),
          skillName: "..",
          skillContent: "# Escape\n",
        },
      ],
      ws,
      home,
    );
    expect(traversal.errors.length).toBe(1);
    expect(fs.existsSync(path.join(ws, ".hz", "SKILL.md"))).toBe(false);
  });

  test("parseCodexMcpToml preserves # inside quotes and commas inside args", () => {
    const toml = `
[mcp_servers.quoted]
command = "node" # trailing comment
args = ["--filter", "a,b,c", "tag#v2"]
[mcp_servers.quoted.env]
TOKEN = "abc#123" # real comment
`;
    const servers = parseCodexMcpToml(toml);
    expect(servers.length).toBe(1);
    expect(servers[0]?.args).toEqual(["--filter", "a,b,c", "tag#v2"]);
    expect(servers[0]?.env?.TOKEN).toBe("abc#123");
  });
});
