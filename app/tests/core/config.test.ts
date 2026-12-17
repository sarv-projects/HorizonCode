/**
 * config.test.ts — settings precedence: environment > the user config file >
 * defaults. The file is `~/.config/horizon/config.json` (canonical) or
 * `~/.hzcode/config.json` when that tree exists (legacy, honoured in place —
 * see paths.ts and state-paths.test.ts).
 *
 * `loadConfig` takes the env and the config path explicitly, which is exactly how
 * production calls it; the tests write a config file into a temp HOME, install
 * that HOME in process.env (saved and restored) and never read the real one.
 * Note: Bun resolves os.homedir() once at start-up, so a temp HOME is passed in
 * as defaultConfigPath(home) rather than relied on through the implicit default.
 */

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import {
  DEFAULT_MODELS,
  defaultConfigPath,
  describeConfig,
  loadConfig,
  lspServersForFile,
  missingKey,
  parseLspConfig,
  readConfigFile,
} from "../../src/core/config";
import { cleanupTemps, restoreEnv, setEnv, snapshotEnv, tempDir, type EnvSnapshot } from "./helpers";

let envBackup: EnvSnapshot;

/** A temp HOME, optionally holding the user config file (canonical-first). */
function homeWithConfig(contents?: string): { home: string; file: string } {
  const home = tempDir("hz-home-");
  const file = defaultConfigPath(home);
  if (contents !== undefined) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, contents);
  }
  return { home, file };
}

/** Nothing about the ambient environment may leak into a config assertion. */
function cleanEnv(): void {
  setEnv({
    HZ_PROVIDER: undefined,
    HZ_MODEL: undefined,
    HZ_BASE_URL: undefined,
    HZ_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
    OPENAI_API_KEY: undefined,
    HZ_NO_COMMITTED_SNAPSHOT: "1",
  });
}

beforeAll(() => {
  envBackup = snapshotEnv();
});

afterAll(() => {
  restoreEnv(envBackup);
  cleanupTemps();
});

test("zero configuration defaults to openai and reports a missing key", () => {
  cleanEnv();
  const { file } = homeWithConfig();
  const config = loadConfig({}, file);

  expect(config.provider).toBe("openai");
  expect(config.model).toBe(DEFAULT_MODELS.openai);
  expect(config.baseUrl).toBe("https://api.openai.com");
  expect(config.apiKey).toBeUndefined();
  expect(config.sources).toEqual({ provider: "default", model: "default", baseUrl: "default", apiKey: "none" });
  expect(missingKey(config)).toBe("OPENAI_API_KEY");
  expect(describeConfig(config)).toBe(`openai \u00b7 ${DEFAULT_MODELS.openai}`);
  expect(readConfigFile(file)).toEqual({});
  // Blank environment values are the same as absent ones.
  expect(loadConfig({ HZ_PROVIDER: "", HZ_MODEL: "   " }, file).sources.provider).toBe("default");
});

test("the user config file (~/.config/horizon/config.json) supplies provider and model", () => {
  cleanEnv();
  const { file } = homeWithConfig(JSON.stringify({ provider: "anthropic", model: "claude-test" }));
  const config = loadConfig({}, file);

  expect(config.provider).toBe("anthropic");
  expect(config.model).toBe("claude-test");
  expect(config.baseUrl).toBe("https://api.anthropic.com");
  expect(config.sources).toEqual({ provider: "file", model: "file", baseUrl: "default", apiKey: "none" });
  expect(config.apiKey).toBeUndefined();
  expect(missingKey(config)).toBe("ANTHROPIC_API_KEY");
});

test("HZ_PROVIDER and HZ_MODEL override the config file", () => {
  cleanEnv();
  const { file } = homeWithConfig(
    JSON.stringify({ provider: "anthropic", model: "claude-test", baseUrl: "https://file.example" }),
  );
  const config = loadConfig({ HZ_PROVIDER: "openai", HZ_MODEL: "gpt-test" }, file);

  expect(config.provider).toBe("openai");
  expect(config.model).toBe("gpt-test");
  expect(config.sources.provider).toBe("env");
  expect(config.sources.model).toBe("env");
  // No HZ_BASE_URL: the file's endpoint is still the one in force.
  expect(config.baseUrl).toBe("https://file.example");
  expect(config.sources.baseUrl).toBe("file");

  // With no baseUrl anywhere the provider default applies.
  const defaults = homeWithConfig(JSON.stringify({ provider: "openai" }));
  expect(loadConfig({}, defaults.file).baseUrl).toBe("https://api.openai.com");
  expect(loadConfig({ HZ_BASE_URL: "https://env.example" }, defaults.file).baseUrl).toBe("https://env.example");
  expect(loadConfig({ HZ_BASE_URL: "https://env.example" }, defaults.file).sources.baseUrl).toBe("env");
});

test("API keys: provider-specific env beats generic HZ_API_KEY (1269)", () => {
  cleanEnv();
  const { file } = homeWithConfig(JSON.stringify({ provider: "anthropic" }));
  const cfg = loadConfig({ ANTHROPIC_API_KEY: "ant-specific", HZ_API_KEY: "generic-hz" }, file);
  expect(cfg.provider).toBe("anthropic");
  expect(cfg.apiKey).toBe("ant-specific");
});

test("API keys: OPENAI_BASE_URL honored for openai provider (1269)", () => {
  cleanEnv();
  const { file } = homeWithConfig();
  const cfg = loadConfig(
    { OPENAI_API_KEY: "sk-x", OPENAI_BASE_URL: "https://api.groq.com/openai/v1" },
    file,
  );
  expect(cfg.provider).toBe("openai");
  expect(cfg.baseUrl).toBe("https://api.groq.com/openai/v1");
});

test("API keys: lone gsk_ key does not select openai (1269)", () => {
  cleanEnv();
  const { file } = homeWithConfig();
  const cfg = loadConfig({ OPENAI_API_KEY: "gsk_lone" }, file);
  expect(cfg.provider).toBe("openai");
});

test("API keys: HZ_API_KEY beats the file, the file beats nothing", () => {
  cleanEnv();
  const { file } = homeWithConfig(JSON.stringify({ provider: "openai", apiKey: "file-key" }));

  const fromFile = loadConfig({}, file);
  expect(fromFile.apiKey).toBe("file-key");
  expect(fromFile.sources.apiKey).toBe("file");
  expect(missingKey(fromFile)).toBeNull();

  const fromEnv = loadConfig({ HZ_API_KEY: "env-key" }, file);
  expect(fromEnv.apiKey).toBe("env-key");
  expect(fromEnv.sources.apiKey).toBe("env");
});

test("a provider key in the environment is a detection, never an override", () => {
  cleanEnv();
  const { file } = homeWithConfig();
  const floor = { HZ_NO_COMMITTED_SNAPSHOT: "1" } as const;

  const detected = loadConfig({ ...floor, ANTHROPIC_API_KEY: "sk-ant-detected" }, file);
  expect(detected.provider).toBe("anthropic");
  expect(detected.sources.provider).toBe("detected");
  expect(detected.model).toBe(DEFAULT_MODELS.anthropic);
  expect(detected.apiKey).toBe("sk-ant-detected");
  expect(detected.sources.apiKey).toBe("env");
  expect(missingKey(detected)).toBeNull();

  expect(loadConfig({ ...floor, OPENAI_API_KEY: "sk-openai" }, file).provider).toBe("openai");
  // Smart key detection: Groq keys (gsk_*) without a custom base URL do not usurp a valid NVIDIA key
  expect(loadConfig({ ...floor, OPENAI_API_KEY: "gsk_something", NVIDIA_API_KEY: "nvapi-test" }, file).provider).toBe("nvidia");
  // An explicit provider always wins over a detected key.
  expect(loadConfig({ ...floor, ANTHROPIC_API_KEY: "sk-ant", HZ_PROVIDER: "mock" }, file).provider).toBe("mock");

  // The file wins over detection, and the other provider's key does not leak in.
  const withFile = homeWithConfig(JSON.stringify({ provider: "openai" }));
  const config = loadConfig({ ...floor, ANTHROPIC_API_KEY: "sk-ant-detected" }, withFile.file);
  expect(config.provider).toBe("openai");
  expect(config.sources.provider).toBe("file");
  expect(config.apiKey).toBeUndefined();
  expect(config.sources.apiKey).toBe("none");
  expect(missingKey(config)).toBe("OPENAI_API_KEY");
});

test("a malformed or wrong-shaped config file is treated as absent", () => {
  cleanEnv();
  const broken = homeWithConfig("{ not json at all");
  expect(readConfigFile(broken.file)).toEqual({});
  expect(loadConfig({}, broken.file).provider).toBe("openai");

  const list = homeWithConfig("[1, 2, 3]");
  expect(readConfigFile(list.file)).toEqual({});
  expect(loadConfig({}, list.file).provider).toBe("openai");

  const nonsense = homeWithConfig(JSON.stringify({ provider: "bogus", model: "   " }));
  // Unknown ids pass through for openai-compatible resolution; only invalid JSON is absent.
  expect(loadConfig({}, nonsense.file).provider).toBe("bogus");
  expect(loadConfig({}, nonsense.file).model).toBe(DEFAULT_MODELS.openai);

  const trimmed = homeWithConfig(JSON.stringify({ provider: "MOCK", model: " custom ", apiKey: "  spaced  " }));
  const config = loadConfig({}, trimmed.file);
  expect(config.provider).toBe("mock");
  expect(config.model).toBe("custom");
  expect(config.apiKey).toBe("spaced");

  // A directory where the file should be is not a crash either.
  expect(readConfigFile(tempDir("hz-home-dir-"))).toEqual({});
});

test("the config path follows HOME (temp HOME installed, real one restored)", () => {
  cleanEnv();

  const home = tempDir("hz-home-env-");
  const file = path.join(home, ".config", "horizon", "config.json");
  expect(defaultConfigPath(home)).toBe(file);

  setEnv({ HOME: home });
  expect(process.env.HOME).toBe(home);
  expect(defaultConfigPath(process.env.HOME)).toBe(file);

  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ provider: "openai", model: "gpt-from-home" }));
  const config = loadConfig(process.env, defaultConfigPath(process.env.HOME));
  expect(config.provider).toBe("openai");
  expect(config.model).toBe("gpt-from-home");
  expect(config.sources.provider).toBe("file");

  // A home that already has the legacy tree keeps its config in place.
  const legacyHome = tempDir("hz-home-env-legacy-");
  mkdirSync(path.join(legacyHome, ".hzcode"), { recursive: true });
  expect(defaultConfigPath(legacyHome)).toBe(path.join(legacyHome, ".hzcode", "config.json"));
});

test("HZ_MAX_* budget variables parse; 0 means unlimited and junk is ignored", () => {
  const { file } = homeWithConfig();
  expect(loadConfig({}, file).budget).toBeUndefined();

  const parsed = loadConfig({ HZ_MAX_STEPS: "7", HZ_MAX_TOKENS: "1200", HZ_MAX_WALL_MS: "30000" }, file);
  expect(parsed.budget).toEqual({ maxSteps: 7, maxTokens: 1200, maxWallMs: 30000 });

  // 0 is not "no budget written", it is the explicit unlimited ceiling.
  expect(loadConfig({ HZ_MAX_STEPS: "0" }, file).budget).toEqual({ maxSteps: 0 });

  // Nonsense and negatives are ignored, never widened or crashed on.
  expect(loadConfig({ HZ_MAX_STEPS: "nonsense" }, file).budget).toBeUndefined();
  expect(loadConfig({ HZ_MAX_STEPS: "-3" }, file).budget).toBeUndefined();
});

test("the mcp section lives in the user config only; malformed servers are skipped and named", () => {
  cleanEnv();
  // No `mcp` key: nothing to start, and no invented default servers.
  expect(loadConfig({}, homeWithConfig().file).mcp).toBeUndefined();

  const { file } = homeWithConfig(
    JSON.stringify({
      mcp: {
        servers: [
          { id: "files", command: "bun", args: ["run", "server.ts"], env: { LOG_LEVEL: "debug" }, cwd: "/tmp" },
          // The next four are malformed in different ways; the last duplicates the first.
          { id: "Bad Id", command: "bun" },
          { id: "no-command" },
          { id: "bad-args", command: "bun", args: "run" },
          { id: "bad-env", command: "bun", env: { LOG_LEVEL: 1 } },
          { id: "files", command: "bun" },
        ],
      },
    }),
  );
  const config = loadConfig({}, file);
  // docs/09 §4.7 v1: ONLY user-config servers are eligible — no env, no
  // workspace path exists for MCP, so a cloned repo cannot name a program.
  expect(config.mcp?.servers).toEqual([
    { id: "files", command: "bun", args: ["run", "server.ts"], env: { LOG_LEVEL: "debug" }, cwd: "/tmp" },
  ]);
  expect(config.mcp?.rejected.length).toBe(5);
  const rejected = config.mcp?.rejected.join("\n") ?? "";
  expect(rejected).toContain("must match [a-z0-9-]");
  expect(rejected).toContain("command must be a non-empty string");
  expect(rejected).toContain("args must be an array of strings");
  expect(rejected).toContain("env.LOG_LEVEL must be a string");
  expect(rejected).toContain("duplicates server id");

  // A wrong-shaped section is a refusal list, never a crash.
  const wrongShape = homeWithConfig(JSON.stringify({ mcp: { servers: "one" } }));
  expect(loadConfig({}, wrongShape.file).mcp).toEqual({ servers: [], rejected: ["mcp.servers must be an array"] });
  const notAnObject = homeWithConfig(JSON.stringify({ mcp: [1, 2] }));
  expect(loadConfig({}, notAnObject.file).mcp?.rejected.length).toBe(1);
});

test("the lsp section is default-off and lives in the user config only", () => {
  cleanEnv();
  // No `lsp` key: default OFF, nothing configured, no invented servers.
  expect(loadConfig({}, homeWithConfig().file).lsp).toBeUndefined();
  // An lsp section with no servers is also undefined (nothing usable).
  expect(parseLspConfig(undefined)).toBeUndefined();
  expect(parseLspConfig({})).toBeUndefined();
});

test("parseLspConfig accepts well-formed servers and skips/names malformed ones", () => {
  cleanEnv();
  const { file } = homeWithConfig(
    JSON.stringify({
      lsp: {
        servers: [
          {
            id: "ts",
            command: "typescript-language-server",
            args: ["--stdio"],
            env: { NODE_ENV: "production" },
            // Mixed case and a leading dot are normalized to dotless lowercase.
            extensions: ["TS", ".tsx"],
            rootMarkers: ["tsconfig.json"],
          },
          { id: "Bad Id", command: "x", extensions: ["go"] },
          { id: "no-command", extensions: ["rs"] },
          { id: "bad-args", command: "x", args: "nope", extensions: ["py"] },
          { id: "bad-env", command: "x", env: { K: 1 }, extensions: ["py"] },
          { id: "no-ext", command: "x" },
          { id: "empty-ext", command: "x", extensions: [] },
          { id: "ts", command: "x", extensions: ["ts"] },
        ],
      },
    }),
  );
  const config = loadConfig({}, file);
  expect(config.lsp?.servers).toEqual([
    {
      id: "ts",
      command: "typescript-language-server",
      args: ["--stdio"],
      env: { NODE_ENV: "production" },
      extensions: ["ts", "tsx"],
      rootMarkers: ["tsconfig.json"],
    },
  ]);
  expect(config.lsp?.rejected.length).toBe(7);
  const rejected = config.lsp?.rejected.join("\n") ?? "";
  expect(rejected).toContain("must match [a-z0-9-]");
  expect(rejected).toContain("command must be a non-empty string");
  expect(rejected).toContain("args must be an array of strings");
  expect(rejected).toContain("env.K must be a string");
  expect(rejected).toContain("extensions must be a non-empty array of strings");
  expect(rejected).toContain("duplicates server id");

  // A wrong-shaped section is a refusal list, never a crash.
  const wrongShape = homeWithConfig(JSON.stringify({ lsp: { servers: "one" } }));
  expect(loadConfig({}, wrongShape.file).lsp).toEqual({ servers: [], rejected: ["lsp.servers must be an array"] });
  const notAnObject = homeWithConfig(JSON.stringify({ lsp: [1, 2] }));
  expect(loadConfig({}, notAnObject.file).lsp?.rejected.length).toBe(1);
});

test("lspServersForFile selects by dotless lowercased extension", () => {
  const config = parseLspConfig({
    servers: [
      { id: "ts", command: "tsserver", extensions: ["ts", "tsx"] },
      { id: "rust", command: "rust-analyzer", extensions: ["rs"] },
    ],
  });
  expect(config).toBeDefined();
  expect(lspServersForFile(config, "/work/src/a.ts").map((s) => s.id)).toEqual(["ts"]);
  // Case-insensitive on the file extension too.
  expect(lspServersForFile(config, "/work/src/App.TSX").map((s) => s.id)).toEqual(["ts"]);
  expect(lspServersForFile(config, "/work/lib.rs").map((s) => s.id)).toEqual(["rust"]);
  // Unconfigured extension and no-extension files select nothing.
  expect(lspServersForFile(config, "/work/README.md")).toEqual([]);
  expect(lspServersForFile(config, "/work/Makefile")).toEqual([]);
  // An undefined config (lsp off) selects nothing.
  expect(lspServersForFile(undefined, "/work/src/a.ts")).toEqual([]);
});
