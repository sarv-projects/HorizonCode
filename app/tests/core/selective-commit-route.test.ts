/**
 * selective-commit-route.test.ts — TS half of selective commit
 * (ruling **1304**): builds the pinned file set from the 1288 preview and
 * dispatches the kernel `git.commit` effect. The kernel integration test
 * proves the real git behavior; this pins the dispatch contract.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { sha256Hex } from "../../src/contracts";
import { previewSelectiveCommit } from "../../src/core/selective-commit-preview";
import { tryKernelSelectiveCommitRoute } from "../../src/core/selective-commit-route";
import type { KernelClient } from "../../src/core/kernel-client";
import { cleanupTemps, tempDir } from "./helpers";

afterAll(() => {
  cleanupTemps();
});

function workspaceWithAgentFile(): { workspace: string; resolved: string; content: string } {
  const workspace = tempDir("hz-selective-route-");
  const resolved = path.join(workspace, "src", "a.ts");
  mkdirSync(path.dirname(resolved), { recursive: true });
  const content = "line one\nCHANGED\n";
  writeFileSync(resolved, content, "utf8");
  return { workspace, resolved, content };
}

function agentOnlyPreview(workspace: string, resolved: string, content: string) {
  return previewSelectiveCommit(
    [
      {
        at: 1,
        sessionId: "s1",
        path: resolved,
        rel: "src/a.ts",
        before: "line one\nline two\n",
        afterSha256: sha256Hex(content),
        tool: "edit",
      },
    ],
    () => content,
  );
}

function fakeKernel(verdict: "settled" | "unknown" = "settled", decision: "allow" | "ask" | "deny" = "allow") {
  const effects: Array<Record<string, unknown>> = [];
  const leases: Array<Record<string, unknown>> = [];
  const kernel = {
    checkGuard: async () => ({ decision, ...(decision === "deny" ? { reason: "nope" } : {}) }),
    makeLease: async (kind: string, pattern: string) => {
      leases.push({ kind, pattern });
      return { leaseId: "lease-commit-1", kind, pattern, expiry: "2099-01-01T00:00:00.000Z" };
    },
    executeEffect: async (params: Record<string, unknown>) => {
      effects.push(params);
      return {
        verdict,
        effectId: params.effectId,
        phases: ["allow", "execute", "observe"],
        ...(verdict === "settled"
          ? { commitSha: "a".repeat(40), contentDigest: "a".repeat(40), committedFiles: ["src/a.ts"], indexSynced: true }
          : {}),
      };
    },
  } as unknown as KernelClient;
  return { kernel, effects, leases };
}

describe("tryKernelSelectiveCommitRoute (1304)", () => {
  test("dispatches git.commit with pinned digest for agent-only files", async () => {
    const { workspace, resolved, content } = workspaceWithAgentFile();
    const preview = agentOnlyPreview(workspace, resolved, content);
    const { kernel, effects } = fakeKernel();
    const out = await tryKernelSelectiveCommitRoute(kernel, workspace, "s1", "sel-1", preview, "agent change");
    expect(out.ok).toBe(true);
    expect(out.commitSha).toBe("a".repeat(40));
    expect(out.committedFiles).toEqual(["src/a.ts"]);
    expect(effects).toHaveLength(1);
    expect(effects[0]?.sandboxRoot).toBe(workspace);
    expect(effects[0]?.dispatch).toMatchObject({
      kind: "git.commit",
      spec: {
        message: "agent change",
        files: [{ path: "src/a.ts", sha256: sha256Hex(content) }],
      },
    });
  });

  test("mixed/foreign files are excluded; empty would-commit refuses locally", async () => {
    const { workspace, resolved, content } = workspaceWithAgentFile();
    const preview = previewSelectiveCommit(
      [
        {
          at: 1,
          sessionId: "s1",
          path: resolved,
          rel: "src/a.ts",
          before: "line one\n",
          afterSha256: sha256Hex("something else\n"),
          tool: "edit",
        },
      ],
      () => content,
    );
    expect(preview.files[0]?.status).toBe("mixed");
    const { kernel, effects } = fakeKernel();
    const out = await tryKernelSelectiveCommitRoute(kernel, workspace, "s1", "sel-2", preview, "x");
    expect(out.ok).toBe(false);
    expect(out.error).toContain("no agent-only");
    expect(effects).toEqual([]);
  });

  test("unknown verdict surfaces as failure", async () => {
    const { workspace, resolved, content } = workspaceWithAgentFile();
    const preview = agentOnlyPreview(workspace, resolved, content);
    const { kernel } = fakeKernel("unknown");
    const out = await tryKernelSelectiveCommitRoute(kernel, workspace, "s1", "sel-3", preview, "x");
    expect(out.ok).toBe(false);
    expect(out.error).toContain("unknown");
  });

  test("agent-deleted file dispatches a deleted pin without reading disk (1309)", async () => {
    const { workspace, resolved } = workspaceWithAgentFile();
    const preview = previewSelectiveCommit(
      [
        {
          at: 1,
          sessionId: "s1",
          path: resolved,
          rel: "src/a.ts",
          before: "line one\nline two\n",
          afterSha256: sha256Hex(""),
          tool: "write",
        },
      ],
      () => null,
    );
    const { kernel, effects } = fakeKernel();
    const out = await tryKernelSelectiveCommitRoute(kernel, workspace, "s1", "sel-del", preview, "remove a");
    expect(out.ok).toBe(true);
    expect(effects[0]?.dispatch).toMatchObject({
      kind: "git.commit",
      spec: { files: [{ path: "src/a.ts", deleted: true }] },
    });
  });

  test("guard ask + approve mints a lease and dispatches (1315)", async () => {
    const { workspace, resolved, content } = workspaceWithAgentFile();
    const preview = agentOnlyPreview(workspace, resolved, content);
    const { kernel, effects, leases } = fakeKernel("settled", "ask");
    const out = await tryKernelSelectiveCommitRoute(kernel, workspace, "s1", "sel-ask", preview, "x", {
      approve: async () => true,
    });
    expect(out.ok).toBe(true);
    expect(leases).toHaveLength(1);
    expect(effects[0]?.leaseId).toBe("lease-commit-1");
  });

  test("guard ask + decline refuses without dispatching (1315)", async () => {
    const { workspace, resolved, content } = workspaceWithAgentFile();
    const preview = agentOnlyPreview(workspace, resolved, content);
    const { kernel, effects } = fakeKernel("settled", "ask");
    const out = await tryKernelSelectiveCommitRoute(kernel, workspace, "s1", "sel-decline", preview, "x", {
      approve: async () => false,
    });
    expect(out.ok).toBe(false);
    expect(out.error).toContain("declined");
    expect(effects).toEqual([]);
  });

  test("guard deny refuses without dispatching (1315)", async () => {
    const { workspace, resolved, content } = workspaceWithAgentFile();
    const preview = agentOnlyPreview(workspace, resolved, content);
    const { kernel, effects } = fakeKernel("settled", "deny");
    const out = await tryKernelSelectiveCommitRoute(kernel, workspace, "s1", "sel-deny", preview, "x", {
      approve: async () => true,
    });
    expect(out.ok).toBe(false);
    expect(effects).toEqual([]);
  });

  test("kernel throw converts to a typed refusal (1315)", async () => {
    const { workspace, resolved, content } = workspaceWithAgentFile();
    const preview = agentOnlyPreview(workspace, resolved, content);
    const kernel = {
      checkGuard: async () => ({ decision: "allow" }),
      executeEffect: async () => {
        throw new Error("dispatch kind git.commit is unknown");
      },
    } as unknown as KernelClient;
    const out = await tryKernelSelectiveCommitRoute(kernel, workspace, "s1", "sel-throw", preview, "x");
    expect(out.ok).toBe(false);
    expect(out.error).toContain("refused");
  });

  test("empty message refuses locally", async () => {
    const { workspace, resolved, content } = workspaceWithAgentFile();
    const preview = agentOnlyPreview(workspace, resolved, content);
    const { kernel, effects } = fakeKernel();
    const out = await tryKernelSelectiveCommitRoute(kernel, workspace, "s1", "sel-4", preview, "  ");
    expect(out.ok).toBe(false);
    expect(effects).toEqual([]);
  });
});
