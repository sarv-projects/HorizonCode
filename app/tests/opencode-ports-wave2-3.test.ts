import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  formatByteSize,
  sliceHeadAndTailUtf8,
  splitUtf8Character,
  sweepSpillDirectory,
} from "../src/core/spill-retention";
import { decideReleaseHighlights } from "../src/tui/release-highlights";
import { createMarkdownStream } from "../src/tui/markdown";
import { renderMermaidBlock } from "../src/tui/markdown-mermaid";
import { resolveShellArgv } from "../src/tools/shell";

describe("OpenCode Wave 2 & 3 ports", () => {
  test("spill-retention: 7-day sweeper deletes stale spill files, keeps fresh and unrelated files", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hz-spill-"));
    try {
      const oldFile = path.join(dir, "tool_0123456789abcdef.txt");
      const freshFile = path.join(dir, "tool_fedcba9876543210.txt");
      const unrelated = path.join(dir, "notes.txt");
      fs.writeFileSync(oldFile, "stale");
      fs.writeFileSync(freshFile, "fresh");
      fs.writeFileSync(unrelated, "keep me");
      const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
      fs.utimesSync(oldFile, tenDaysAgo, tenDaysAgo);
      fs.utimesSync(unrelated, tenDaysAgo, tenDaysAgo);

      const res = sweepSpillDirectory(dir);
      expect(res.removed).toBe(1);
      expect(res.kept).toBe(1);
      expect(fs.existsSync(oldFile)).toBe(false);
      expect(fs.existsSync(freshFile)).toBe(true);
      expect(fs.existsSync(unrelated)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("spill-retention: UTF-8 head+tail slicer never splits multi-byte characters", () => {
    const sample = "🚀".repeat(50);
    const sliced = sliceHeadAndTailUtf8(sample, 40);
    expect(sliced.truncated).toBe(true);
    expect(sliced.head.includes("\uFFFD")).toBe(false);
    expect(sliced.tail.includes("\uFFFD")).toBe(false);
    expect(formatByteSize(sliced.cutBytes)).toContain("bytes");
    const bytes = Buffer.from("a🚀b", "utf8");
    expect(splitUtf8Character(bytes, 3)).toEqual({ start: 1, end: 5 });
  });

  test("release-highlights: zero-nag state machine suppresses first run, dev builds, and repeats", () => {
    expect(
      decideReleaseHighlights({ version: "0.2.0", count: 3, hasHistory: false }),
    ).toBe("record");

    expect(
      decideReleaseHighlights({ version: "0.2.0", count: 3, hasHistory: true, seen: "0.1.0" }),
    ).toBe("show");

    expect(
      decideReleaseHighlights({ version: "0.2.0", count: 3, hasHistory: true, seen: "0.2.0" }),
    ).toBe("none");

    expect(
      decideReleaseHighlights({ version: "0.2.0-dev.1", count: 3, hasHistory: true, seen: "0.1.0" }),
    ).toBe("none");
  });

  test("markdown-mermaid: renders flowchart TD/LR and sequenceDiagram, returns null for unsupported", () => {
    const td = renderMermaidBlock("flowchart TD\n  A[Start] --> B[End]", { width: 80, unicode: true });
    expect(td).not.toBeNull();
    expect(td!.some((l) => l.includes("Start"))).toBe(true);
    expect(td!.some((l) => l.includes("End"))).toBe(true);
    expect(td!.some((l) => l.includes("\u25bc"))).toBe(true);

    const lr = renderMermaidBlock("graph LR\n  A[In] -->|ok| B[Out]", { width: 80, unicode: true });
    expect(lr).not.toBeNull();
    expect(lr!.length).toBe(1);
    expect(lr![0]).toContain("ok");
    expect(lr![0]).toContain("\u25b6");

    const seq = renderMermaidBlock("sequenceDiagram\n  Client->>Server: Ping\n  Server-->>Client: Pong", {
      width: 80,
      unicode: true,
    });
    expect(seq).not.toBeNull();
    expect(seq!.length).toBe(3);
    expect(seq![1]).toContain("\u2500\u2500\u25b6");
    expect(seq![2]).toContain("\u2504\u2504\u25b6");

    expect(renderMermaidBlock('pie\n  "A": 50', { width: 80, unicode: true })).toBeNull();
  });

  test("markdown stream integrates mermaid diagram rendering and inline math", () => {
    const md = createMarkdownStream({ width: 80, level: 0, unicode: true });
    const input = [
      "Price is $19.99 and $E = mc^2$.",
      "",
      "```mermaid",
      "graph LR",
      "  A[One] --> B[Two]",
      "```",
      "",
    ].join("\n");
    const out = md.push(input) + md.end();
    expect(out).toContain("$19.99");
    expect(out).toContain("E = mc\u00b2");
    expect(out).toContain("[ One ]");
    expect(out).toContain("[ Two ]");
    expect(out).toContain("\u25b6");
  });

  test("markdown stream: streamed partial flushes hold at $ so inline math still renders", () => {
    const md = createMarkdownStream({ width: 80, level: 0, unicode: true });
    let out = md.push("The value $x^2$ is ");
    out += md.flushPartial();
    out += md.push("big\n") + md.end();
    expect(out).toContain("x\u00b2");
    expect(out).not.toContain("$x^2$");
  });

  test("DEF-20: resolveShellArgv uses non-login -c on POSIX so CWD never drifts to $HOME", () => {
    const argv = resolveShellArgv("pwd", "linux");
    expect(argv).toEqual(["bash", "-c", "pwd"]);
  });
});
