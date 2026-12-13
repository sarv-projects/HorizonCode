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

function fakeKernel(verdict: "settled" | "unknown" = "settled") {
  const effects: Array<Record<string, unknown>> = [];
  const kernel = {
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
  return { kernel, effects };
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

  test("empty message refuses locally", async () => {
    const { workspace, resolved, content } = workspaceWithAgentFile();
    const preview = agentOnlyPreview(workspace, resolved, content);
    const { kernel, effects } = fakeKernel();
    const out = await tryKernelSelectiveCommitRoute(kernel, workspace, "s1", "sel-4", preview, "  ");
    expect(out.ok).toBe(false);
    expect(effects).toEqual([]);
  });
});
