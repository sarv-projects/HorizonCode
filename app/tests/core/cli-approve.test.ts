/**
 * cli-approve.test.ts — stdin guard-ask approval for CLI verbs
 * (ruling **1313**): TTY prompts default-deny; non-TTY declines silently.
 */
import { describe, expect, test } from "bun:test";
import { makeCliApprove } from "../../src/core/cli-approve";

const REQ = { title: "Write credentials.db", detail: "home config write", kind: "fs.write" as const };

describe("makeCliApprove (1313)", () => {
  test("TTY 'y' approves; prompt names the action", async () => {
    const prompts: string[] = [];
    const approve = makeCliApprove(async (p) => {
      prompts.push(p);
      return "y";
    }, true);
    expect(await approve(REQ)).toBe(true);
    expect(prompts[0]).toContain("Write credentials.db");
    expect(prompts[0]).toContain("[y/N]");
  });

  test("TTY anything-but-y declines (default deny)", async () => {
    for (const answer of ["", "n", "no", "yes please", "Y elephant"]) {
      expect(await makeCliApprove(async () => answer, true)(REQ)).toBe(false);
    }
    expect(await makeCliApprove(async () => "y", true)(REQ)).toBe(true);
    expect(await makeCliApprove(async () => "yes", true)(REQ)).toBe(true);
    expect(await makeCliApprove(async () => "YES", true)(REQ)).toBe(true);
  });

  test("non-TTY declines without reading", async () => {
    let reads = 0;
    const approve = makeCliApprove(async () => {
      reads += 1;
      return "y";
    }, false);
    expect(await approve(REQ)).toBe(false);
    expect(reads).toBe(0);
  });

  test("readline failure declines", async () => {
    const approve = makeCliApprove(async () => {
      throw new Error("closed");
    }, true);
    expect(await approve(REQ)).toBe(false);
  });
});
