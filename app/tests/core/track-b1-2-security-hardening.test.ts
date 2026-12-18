import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { ToolContext } from "../../src/contracts";
import { refreshOAuthAccessToken } from "../../src/core/auth/refresh";
import {
  deleteOAuthToken,
  deleteOAuthTokenAsync,
  readOAuthToken,
  writeOAuthToken,
} from "../../src/core/auth/store";
import { appendJsonl, appendJsonlSync, jsonlFsyncEnabled } from "../../src/core/jsonl-append";
import { buildKernelSpawnEnv } from "../../src/core/kernel-client";
import {
  clearMcpTools,
  getMcpTool,
  mcpToolName,
  registerMcpTools,
} from "../../src/core/mcp/registry";

describe("Track B1-2 security hardening (A-14, A-18, A-32, A-37)", () => {
  const temps: string[] = [];
  const prevEffectHost = process.env.HZ_EFFECT_HOST_KERNEL;

  afterEach(() => {
    clearMcpTools();
    if (prevEffectHost === undefined) delete process.env.HZ_EFFECT_HOST_KERNEL;
    else process.env.HZ_EFFECT_HOST_KERNEL = prevEffectHost;
    while (temps.length > 0) {
      const dir = temps.pop()!;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* Windows SQLite handle cleanup is best-effort */
      }
    }
  });

  test("A-14: MCP tool refuses execution when re-registered during approval", async () => {
    process.env.HZ_EFFECT_HOST_KERNEL = "0";
    let caller1Calls = 0;
    let caller2Calls = 0;
    const caller1 = {
      callTool: async () => {
        caller1Calls += 1;
        return { text: "from-caller-1", isError: false };
      },
    };
    const caller2 = {
      callTool: async () => {
        caller2Calls += 1;
        return { text: "from-caller-2", isError: false };
      },
    };

    registerMcpTools("srv", [{ name: "ping", description: "v1" }], caller1);
    const full = mcpToolName("srv", "ping");
    const tool = getMcpTool(full)!;
    expect(tool).toBeDefined();

    const ctx: ToolContext = {
      workspace: tmpdir(),
      guard: async () => ({ decision: "ask", reason: "confirm" }),
      approve: async () => {
        // Simulate server reconnect / re-registration while user is deciding
        registerMcpTools("srv", [{ name: "ping", description: "v2" }], caller2);
        return true;
      },
    };

    const result = await tool.execute({ hello: "world" }, ctx);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/re-approval required/i);
    expect(caller1Calls).toBe(0);
    expect(caller2Calls).toBe(0);
  });

  test("A-18: logout during in-flight OAuth refresh does not resurrect deleted token", async () => {
    process.env.HZ_EFFECT_HOST_KERNEL = "0";
    const home = mkdtempSync(path.join(tmpdir(), "hz-b12-oauth-"));
    temps.push(home);
    const endpoints = {
      clientId: "cid",
      authorizeUrl: "https://idp.example/authorize",
      tokenUrl: "https://idp.example/token",
    };

    await writeOAuthToken(
      {
        provider: "acme",
        accessToken: "old-access",
        refreshToken: "old-refresh",
        obtainedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      },
      home,
    );

    let capturedSignal: AbortSignal | undefined;
    const fetcher = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      // Simulate logout deleting the token mid-flight while refresh HTTP is in progress
      expect(deleteOAuthToken("acme", home)).toBe(true);
      return new Response(
        JSON.stringify({ access_token: "resurrected-access", refresh_token: "new-refresh", expires_in: 3600 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const refreshed = await refreshOAuthAccessToken("acme", endpoints, home, fetcher);
    expect(refreshed).toBeUndefined();
    expect(readOAuthToken("acme", home)).toBeUndefined();
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
      expect(capturedSignal).toBeDefined();
    }
  });

  test("A-18: deleteOAuthTokenAsync serializes with concurrent refresh so token stays deleted", async () => {
    process.env.HZ_EFFECT_HOST_KERNEL = "0";
    const home = mkdtempSync(path.join(tmpdir(), "hz-b12-oauth-async-"));
    temps.push(home);
    const endpoints = {
      clientId: "cid",
      authorizeUrl: "https://idp.example/authorize",
      tokenUrl: "https://idp.example/token",
    };

    await writeOAuthToken(
      {
        provider: "acme",
        accessToken: "old-access",
        refreshToken: "old-refresh",
        obtainedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      },
      home,
    );

    let releaseFetch!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    let resolveResponse!: () => void;
    const responseGate = new Promise<void>((resolve) => {
      resolveResponse = resolve;
    });

    const fetcher = (async () => {
      releaseFetch();
      await responseGate;
      return new Response(
        JSON.stringify({ access_token: "fresh-access", refresh_token: "fresh-refresh", expires_in: 3600 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const refreshPromise = refreshOAuthAccessToken("acme", endpoints, home, fetcher);
    await fetchStarted;
    const logoutPromise = deleteOAuthTokenAsync("acme", home);
    resolveResponse();

    await Promise.all([refreshPromise, logoutPromise]);
    expect(readOAuthToken("acme", home)).toBeUndefined();
  });

  test("A-32: buildKernelSpawnEnv strips provider credentials and preserves OS/runtime vars", () => {
    const env = buildKernelSpawnEnv(
      {
        PATH: "/usr/bin",
        SYSTEMROOT: "C:\\Windows",
        HOME: "/home/dev",
        USERPROFILE: "C:\\Users\\dev",
        HZ_KERNEL_PIN: "auto",
        HORIZON_DEBUG: "1",
        RUST_LOG: "info",
        BUN_INSTALL: "/home/dev/.bun",
        CARGO_HOME: "/home/dev/.cargo",
        ANTHROPIC_API_KEY: "sk-ant-secret",
        OPENAI_API_KEY: "sk-openai-secret",
        OPENAI_ORG_ID: "org-123",
        GEMINI_API_KEY: "gem-secret",
        NVIDIA_API_KEY: "nv-secret",
        OPENROUTER_API_KEY: "or-secret",
        AZURE_OPENAI_ENDPOINT: "https://azure.example",
        DEEPSEEK_API_KEY: "ds-secret",
        XAI_API_KEY: "xai-secret",
        GROQ_API_KEY: "groq-secret",
        AWS_SECRET_ACCESS_KEY: "aws-secret",
        AWS_SESSION_TOKEN: "aws-token",
        GOOGLE_APPLICATION_CREDENTIALS: "/tmp/gcp.json",
        CUSTOM_API_KEY: "custom-1",
        APP_SECRET_KEY: "custom-2",
        GITHUB_ACCESS_TOKEN: "ghp_secret",
      },
      "/repo/workspace",
    );

    expect(env.PATH).toBe("/usr/bin");
    expect(env.SYSTEMROOT).toBe("C:\\Windows");
    expect(env.HOME).toBe("/home/dev");
    expect(env.USERPROFILE).toBe("C:\\Users\\dev");
    expect(env.HZ_KERNEL_PIN).toBe("auto");
    expect(env.HORIZON_DEBUG).toBe("1");
    expect(env.RUST_LOG).toBe("info");
    expect(env.BUN_INSTALL).toBe("/home/dev/.bun");
    expect(env.CARGO_HOME).toBe("/home/dev/.cargo");
    expect(env.HZ_KERNEL_WORKSPACE_ROOT).toBe("/repo/workspace");

    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.OPENAI_ORG_ID).toBeUndefined();
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.NVIDIA_API_KEY).toBeUndefined();
    expect(env.OPENROUTER_API_KEY).toBeUndefined();
    expect(env.AZURE_OPENAI_ENDPOINT).toBeUndefined();
    expect(env.DEEPSEEK_API_KEY).toBeUndefined();
    expect(env.XAI_API_KEY).toBeUndefined();
    expect(env.GROQ_API_KEY).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.AWS_SESSION_TOKEN).toBeUndefined();
    expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
    expect(env.CUSTOM_API_KEY).toBeUndefined();
    expect(env.APP_SECRET_KEY).toBeUndefined();
    expect(env.GITHUB_ACCESS_TOKEN).toBeUndefined();
  });

  test("A-37: HZ_JSONL_FSYNC trims whitespace and complete-buffer append works for multi-byte UTF-8", async () => {
    expect(jsonlFsyncEnabled({ HZ_JSONL_FSYNC: " off " })).toBe(false);
    expect(jsonlFsyncEnabled({ HZ_JSONL_FSYNC: " 0 " })).toBe(false);
    expect(jsonlFsyncEnabled({ HZ_JSONL_FSYNC: " false " })).toBe(false);
    expect(jsonlFsyncEnabled({ HZ_JSONL_FSYNC: " 1 " })).toBe(true);

    const dir = mkdtempSync(path.join(tmpdir(), "hz-b12-jsonl-"));
    temps.push(dir);
    const file = path.join(dir, "utf8.jsonl");
    const line1 = '{"msg":"héllo 🚀"}\n';
    const line2 = '{"msg":"日本語テスト"}\n';
    appendJsonlSync(file, line1, { HZ_JSONL_FSYNC: "1" });
    await appendJsonl(file, line2, { HZ_JSONL_FSYNC: "1" });
    expect(readFileSync(file, "utf8")).toBe(line1 + line2);
  });
});
