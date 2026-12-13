/**
 * commit-cli.test.ts — `hzcode commit --agent-only` CLI surface
 * (ruling **1311**): the existing T-16 commit command gains --agent-only
 * (context words = message, kernel git.commit route) and --help. The
 * commit path itself is proven at the route/kernel layers (1304/1308–1310).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { sha256Hex } from "../../src/contracts";
import { recordChange } from "../../src/tools/change-journal";
import { cleanupTemps, tempDir } from "../core/helpers";
import { appSpec, killAllProcesses, runApp } from "./harness";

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
});
