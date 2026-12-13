/**
 * watch-comments.test.ts — E-5 (ruling **1275**): pure `AI!`/`AI?` comment
 * scan stolen from aider `FileWatcher.get_ai_comments`
 * (`repo_take/aider/aider/watch.py:257`). One-liner comments (`#`, `//`,
 * `--`, `;+`) whose payload starts with the word `ai` or ends with
 * `ai`/`ai!`/`ai?`; `!` requests changes, `?` asks a question, bare `ai`
 * draws attention with no action.
 */
import { describe, expect, test } from "bun:test";
import { extractAiComments, scanAiComments } from "../../src/core/watch-comments";

describe("ai comment scan (aider get_ai_comments, 1275)", () => {
  test("hash comment ending AI! is a change request", () => {
    const r = extractAiComments("# Make a snake game. AI!\n");
    expect(r.action).toBe("!");
    expect(r.comments).toEqual([{ line: 1, comment: "# Make a snake game. AI!", action: "!" }]);
  });

  test("slash comment ending AI? is a question", () => {
    const r = extractAiComments("const x = 1; // what does this do? AI?\n");
    expect(r.action).toBe("?");
    expect(r.comments[0]?.line).toBe(1);
    // Aider-faithful quirk: leftmost `;+` alternative beats the later `//`.
    expect(r.comments[0]?.comment).toBe("; // what does this do? AI?");
  });

  test("trailing comment after code is found mid-line", () => {
    const r = extractAiComments("function factorial(n) // Implement this. AI!\n");
    expect(r.action).toBe("!");
    expect(r.comments).toHaveLength(1);
  });

  test("bare ai at comment start matches with no action", () => {
    const r = extractAiComments("# AI please refactor this module\n");
    expect(r.action).toBeNull();
    expect(r.comments).toHaveLength(1);
    expect(r.comments[0]?.action).toBeNull();
  });

  test("bare ai at comment end matches with no action", () => {
    const r = extractAiComments("x = 1  # AI\n");
    expect(r.action).toBeNull();
    expect(r.comments).toHaveLength(1);
  });

  test("bare ai! comment is a change request, ai? a question", () => {
    expect(extractAiComments("// ai!\n").action).toBe("!");
    expect(extractAiComments("// ai?\n").action).toBe("?");
    expect(extractAiComments("//add factorial() ai!\n").action).toBe("!");
  });

  test("sql-style -- and lisp-style ;; markers count", () => {
    expect(extractAiComments("-- add error handling ai?\n").action).toBe("?");
    expect(extractAiCommentAction(";; tighten this up AI!"), "!");

    function extractAiCommentAction(content: string): string | null {
      return extractAiComments(content + "\n").action;
    }
  });

  test("plain code and words merely containing ai do not match", () => {
    expect(scanAiComments("const ai = 1;\n")).toEqual([]);
    expect(scanAiComments("// he said the algorithm is fine\n")).toEqual([]);
    expect(scanAiComments("plain prose about ai\n")).toEqual([]);
    expect(scanAiComments("")).toEqual([]);
  });

  test("aggregate action is the last action-bearing comment", () => {
    const content = "// first question AI?\nconst a = 1;\n# now change it AI!\n";
    const r = extractAiComments(content);
    expect(r.comments.map((c) => c.line)).toEqual([1, 3]);
    expect(r.action).toBe("!");
    const reversed = extractAiComments("# change it AI!\n// later question AI?\n");
    expect(reversed.action).toBe("?");
  });

  test("case-insensitive markers and payload", () => {
    expect(extractAiComments("# MAKE IT FASTER. ai!\n").action).toBe("!");
    expect(extractAiComments("// Ai?\n").action).toBe("?");
  });
});
