/**
 * commit-cli.test.ts — `hzcode commit --agent-only` CLI surface
 * (ruling **1311**): the existing T-16 commit command gains --agent-only
 * (context words = message, kernel git.commit route) and --help. The
 * commit path itself is proven at the route/kernel layers (1304/1308–1310).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { sha256Hex } from "../../src/contracts";
import { kernelStateDir } from "../../src/core/owned-spawn";
import { recordChange } from "../../src/tools/change-journal";
import { cleanupTemps, tempDir } from "../core/helpers";
import { appSpec, killAllProcesses, runApp } from "./harness";

function gitOk(dir: string, args: string[]): string {
  const out = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  if (out.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${out.stderr}`);
  return out.stdout;
}

afterAll(() => {
  killAllProcesses();
  cleanupTemps();
});

describe("hzcode commit (1311)", () => {
  test("--help prints usage and exits 0", async () => {
    const run = await runApp(appSpec(["commit", "--help"]));
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("hzcode commit");
    expect(run.stdout).toContain("--preview");
    expect(run.stdout).toContain("--agent-only");
  });

  test("bare commit previews agent-only files from the journal", async () => {
    const workspace = tempDir("hz-commit-cli-");
    const resolved = path.join(workspace, "src", "a.ts");
    mkdirSync(path.dirname(resolved), { recursive: true });
    const content = "line one\nCHANGED\n";
    writeFileSync(resolved, content, "utf8");
    recordChange("s-cli-commit", {
      workspace,
      at: Date.now(),
      sessionId: "s-cli-commit",
      path: resolved,
      rel: "src/a.ts",
      before: "line one\nline two\n",
      afterSha256: sha256Hex(content),
      tool: "edit",
    });

    const run = await runApp(appSpec(["commit", "--agent-only", "--workspace", workspace]));
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("would commit: 1");
    expect(run.stdout).toContain("src/a.ts");
  });

  test("--agent-only with a message in a non-git workspace refuses readably", async () => {
    const workspace = tempDir("hz-commit-cli-nogit-");
    const resolved = path.join(workspace, "src", "a.ts");
    mkdirSync(path.dirname(resolved), { recursive: true });
    const content = "line one\nCHANGED\n";
    writeFileSync(resolved, content, "utf8");
    recordChange("s-cli-commit", {
      workspace,
      at: Date.now(),
      sessionId: "s-cli-commit",
      path: resolved,
      rel: "src/a.ts",
      before: "line one\nline two\n",
      afterSha256: sha256Hex(content),
      tool: "edit",
    });

    const run = await runApp(
      appSpec(["commit", "--agent-only", "--workspace", workspace, "agent", "work"]),
    );
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("hzcode: commit:");
  });

  test("--agent-only with a message commits agent files only in a real repo (1312)", async () => {
    const workspace = tempDir("hz-commit-cli-e2e-");
    const aPath = path.join(workspace, "a.txt");
    const bPath = path.join(workspace, "b.txt");
    writeFileSync(aPath, "base-a\n", "utf8");
    writeFileSync(bPath, "base-b\n", "utf8");
    gitOk(workspace, ["init", "-q"]);
    gitOk(workspace, ["config", "user.email", "t@example.test"]);
    gitOk(workspace, ["config", "user.name", "Tester"]);
    gitOk(workspace, ["add", "-A"]);
    gitOk(workspace, ["commit", "-qm", "base"]);

    const agentContent = "agent-a\n";
    writeFileSync(aPath, agentContent, "utf8");
    recordChange("s-cli-commit", {
      workspace,
      at: Date.now(),
      sessionId: "s-cli-commit",
      path: aPath,
      rel: "a.txt",
      before: "base-a\n",
      afterSha256: sha256Hex(agentContent),
      tool: "edit",
    });
    // Foreign edit after the agent change: must NOT be committed.
    writeFileSync(bPath, "foreign-b\n", "utf8");

    const stateDir = kernelStateDir(workspace);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "policy.json"),
      JSON.stringify([{ kind: "fs.write", scope: "*", decision: "allow" }]),
      "utf8",
    );

    const run = await runApp(
      appSpec(["commit", "--agent-only", "--workspace", workspace, "agent", "work"]),
    );
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("committed");
    expect(gitOk(workspace, ["log", "-1", "--format=%s"]).trim()).toBe("agent work");
    expect(gitOk(workspace, ["show", "HEAD:a.txt"]).trim()).toBe("agent-a");
    const status = gitOk(workspace, ["status", "--porcelain"]);
    expect(status).toContain("b.txt");
    expect(status).not.toContain("a.txt");
  });
});
