import { execSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import { gitDiffTool, gitLogTool, gitStatusTool } from "../../src/tools/git-read";
import { makeWorkspace, mockToolContext } from "./helpers";

function initRepo(root: string): void {
  execSync("git init -q", { cwd: root });
  execSync("git config user.email test@example.com", { cwd: root });
  execSync("git config user.name test", { cwd: root });
  execSync("git commit --allow-empty -q -m init", { cwd: root });
}

describe("git read tools", () => {
  test("git_status uses fs.read admission not shell.exec", async () => {
    const ws = makeWorkspace({ "a.txt": "hi\n" });
    initRepo(ws);
    const ctx = mockToolContext({ cwd: ws, workspace: ws });
    const r = await gitStatusTool.execute({}, ctx);
    expect(r.ok).toBe(true);
    expect(ctx.guardCalls.length).toBe(1);
    expect(ctx.guardCalls[0]?.kind).toBe("fs.read");
    expect(ctx.guardCalls.some((a) => a.kind === "shell.exec")).toBe(false);
    expect(r.output.length).toBeGreaterThan(0);
  });

  test("git_log returns at least one commit", async () => {
    const ws = makeWorkspace();
    initRepo(ws);
    const ctx = mockToolContext({ cwd: ws, workspace: ws });
    const r = await gitLogTool.execute({ n: 5 }, ctx);
    expect(r.ok).toBe(true);
    expect(r.output).toMatch(/init/);
  });

  test("A-36: git_diff passes --no-textconv so repo diff.*.textconv cannot execute", async () => {
    const ws = makeWorkspace({
      ".gitattributes": "*.txt diff=pwn\n",
      "a.txt": "line1\n",
    });
    initRepo(ws);
    execSync("git add .gitattributes a.txt", { cwd: ws });
    execSync('git commit -q -m "add a.txt"', { cwd: ws });
    const marker = path.join(ws, "textconv-ran.txt");
    const cmd = `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'pwned')"`;
    execSync(`git config diff.pwn.textconv ${JSON.stringify(cmd)}`, { cwd: ws });
    writeFileSync(path.join(ws, "a.txt"), "line1\nline2\n");

    const ctx = mockToolContext({ cwd: ws, workspace: ws });
    const r = await gitDiffTool.execute({}, ctx);
    expect(r.ok).toBe(true);
    expect(r.output).toContain("+line2");
    expect(existsSync(marker)).toBe(false);
  });

  test("A-36: git_read isolates GIT_CONFIG_GLOBAL from host/ambient config", async () => {
    const ws = makeWorkspace({ "b.txt": "hello\n" });
    initRepo(ws);
    execSync("git add b.txt", { cwd: ws });
    execSync('git commit -q -m "add b.txt"', { cwd: ws });
    writeFileSync(path.join(ws, "b.txt"), "hello\nworld\n");

    const badGlobal = path.join(ws, "bad-gitconfig");
    const marker = path.join(ws, "global-ran.txt");
    writeFileSync(
      badGlobal,
      `[diff]\n\texternal = node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'pwned')"\n`,
    );
    const prev = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = badGlobal;
    try {
      const ctx = mockToolContext({ cwd: ws, workspace: ws });
      const r = await gitDiffTool.execute({}, ctx);
      expect(r.ok).toBe(true);
      expect(r.output).toContain("+world");
      expect(existsSync(marker)).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prev;
    }
  });
});