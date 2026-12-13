/**
 * commit-slash.test.ts — `/commit` TUI surface for selective commit
 * (ruling **1310**): bare `/commit` previews; `/commit <message>` commits
 * agent-only files through the kernel route.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { sha256Hex } from "../../src/contracts";
import { recordChange } from "../../src/tools/change-journal";
import { runCommitSlashCommand } from "../../src/tui/interactive";
import { cleanupTemps, tempDir } from "../core/helpers";

afterAll(() => {
  cleanupTemps();
});

function setupWorkspace(): { workspace: string; resolved: string; content: string } {
  const workspace = tempDir("hz-commit-slash-");
  const resolved = path.join(workspace, "src", "a.ts");
  mkdirSync(path.dirname(resolved), { recursive: true });
  const content = "line one\nCHANGED\n";
  writeFileSync(resolved, content, "utf8");
  recordChange("s-commit", {
    workspace,
    at: Date.now(),
    sessionId: "s-commit",
    path: resolved,
    rel: "src/a.ts",
    before: "line one\nline two\n",
    afterSha256: sha256Hex(content),
    tool: "edit",
  });
  return { workspace, resolved, content };
}

function fakeRenderer() {
  const notices: string[] = [];
  const renderer = { notice: (m: string) => notices.push(m) } as never;
  return { renderer, notices };
}

function fakeRuntime(kernelClient?: unknown) {
  return { sessionId: "s-commit", kernelClient } as never;
}

describe("/commit slash command (1310)", () => {
  test("bare /commit previews without dispatching", async () => {
    const { workspace } = setupWorkspace();
    const { renderer, notices } = fakeRenderer();
    let dispatched = 0;
    const kernel = {
      executeEffect: async () => {
        dispatched += 1;
        return { verdict: "settled", effectId: "x", phases: [] };
      },
    };
    await runCommitSlashCommand("", fakeRuntime(kernel), renderer, workspace);
    expect(dispatched).toBe(0);
    expect(notices.join("\n")).toContain("would commit: 1");
  });

  test("/commit <message> dispatches git.commit and notices the sha", async () => {
    const { workspace } = setupWorkspace();
    const { renderer, notices } = fakeRenderer();
    const effects: Array<Record<string, unknown>> = [];
    const kernel = {
      checkGuard: async () => ({ decision: "allow" }),
      makeLease: async () => ({ leaseId: "lease-1", kind: "fs.write", pattern: "x", expiry: "2099-01-01T00:00:00.000Z" }),
      executeEffect: async (params: Record<string, unknown>) => {
        effects.push(params);
        return {
          verdict: "settled",
          effectId: params.effectId,
          phases: ["allow", "execute", "observe"],
          commitSha: "b".repeat(40),
          committedFiles: ["src/a.ts"],
          indexSynced: true,
        };
      },
    };
    await runCommitSlashCommand("agent work", fakeRuntime(kernel), renderer, workspace);
    expect(effects).toHaveLength(1);
    expect(effects[0]?.dispatch).toMatchObject({ kind: "git.commit", spec: { message: "agent work" } });
    expect(notices.join("\n")).toContain("b".repeat(12));
  });

  test("/commit <message> without a kernel client refuses readably", async () => {
    const { workspace } = setupWorkspace();
    const { renderer, notices } = fakeRenderer();
    await runCommitSlashCommand("agent work", fakeRuntime(undefined), renderer, workspace);
    expect(notices.join("\n").toLowerCase()).toContain("kernel");
  });
});
