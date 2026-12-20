import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isBroadRoot, SHALLOW_DEPTH, globTool } from "../../src/tools/glob";
import {
  detectChallengeWall,
  detectCharsetFromHtml,
  extractEmbeddedFacts,
  sniffContentKind,
} from "../../src/tools/web-fetch-hardening";
import {
  detectGitOperationKind,
  isLockFile,
  LOCK_FILES,
  topoSortKahn,
} from "../../src/core/git-safety-helpers";
import { mockToolContext } from "../tools/helpers";

describe("Audit P2 Batch 7: glob root_guard, web-fetch hardening, and git safety helpers", () => {
  test("glob: isBroadRoot detects filesystem root & home, and exclude filters matches", async () => {
    expect(SHALLOW_DEPTH).toBe(2);
    expect(isBroadRoot(path.parse(process.cwd()).root)).toBe(true);
    expect(isBroadRoot(os.homedir())).toBe(true);

    const dir = mkdtempSync(path.join(os.tmpdir(), "hz-batch7-glob-"));
    try {
      expect(isBroadRoot(dir)).toBe(false);
      mkdirSync(path.join(dir, "src"), { recursive: true });
      mkdirSync(path.join(dir, "dist"), { recursive: true });
      writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 1;\n");
      writeFileSync(path.join(dir, "dist", "b.ts"), "export const b = 2;\n");

      const ctx = mockToolContext({ cwd: dir });
      const res = await globTool.execute({ pattern: "**/*.ts", exclude: "!dist/**" }, ctx);
      expect(res.ok).toBe(true);
      expect(res.output).toContain("a.ts");
      expect(res.output).not.toContain("b.ts");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("web-fetch-hardening: detects Cloudflare/CAPTCHA walls, sniffs binary/PDF/feeds, prescans charset, and extracts JSON-LD/__NEXT_DATA__", () => {
    const cf = detectChallengeWall(403, { "cf-mitigated": "challenge" }, "<html>Just a moment...</html>");
    expect(cf.blocked).toBe(true);
    expect(cf.vendor).toBe("cloudflare");

    const ok = detectChallengeWall(200, { "content-type": "text/html" }, "<html><body>Hello</body></html>");
    expect(ok.blocked).toBe(false);

    expect(sniffContentKind(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]), "application/octet-stream")).toBe("pdf");
    expect(sniffContentKind(new Uint8Array([0x49, 0x44, 0x33, 0x03]), "application/octet-stream")).toBe("audio");
    expect(sniffContentKind(new TextEncoder().encode("<rss version=\"2.0\"></rss>"), "application/xml")).toBe("feed");

    const cs1 = detectCharsetFromHtml("text/html; charset=ISO-8859-1", new Uint8Array());
    expect(cs1).toBe("windows-1252");
    const cs2 = detectCharsetFromHtml("text/html", new TextEncoder().encode("<meta charset=\"utf-8\">"));
    expect(cs2).toBe("utf-8");

    const html = `<html><head>
      <script type="application/ld+json">{"@type":"Article","headline":"Test"}</script>
      <script id="__NEXT_DATA__">{"props":{"pageProps":{"id":42}}}</script>
    </head></html>`;
    const facts = extractEmbeddedFacts(html);
    expect(facts.jsonLd).toHaveLength(1);
    expect((facts.jsonLd[0] as { headline: string }).headline).toBe("Test");
    expect((facts.nextData as { props: { pageProps: { id: number } } }).props.pageProps.id).toBe(42);
  });

  test("git-safety-helpers: 17 lock files, Kahn topo-sort with cycle detection, and pure-FS git op kind", () => {
    expect(LOCK_FILES.size).toBe(17);
    expect(isLockFile("dir/Cargo.lock")).toBe(true);
    expect(isLockFile("app/bun.lock")).toBe(true);
    expect(isLockFile("src/index.ts")).toBe(false);

    const dag = topoSortKahn(["a", "b", "c"], [["a", "b"], ["b", "c"]]);
    expect(dag.order).toEqual(["a", "b", "c"]);
    expect(dag.cycle).toEqual([]);

    const cyc = topoSortKahn(["x", "y"], [["x", "y"], ["y", "x"]]);
    expect(cyc.order).toEqual([]);
    expect(cyc.cycle).toEqual(["x", "y"]);

    const gitDir = mkdtempSync(path.join(os.tmpdir(), "hz-batch7-gitdir-"));
    try {
      expect(detectGitOperationKind(gitDir)).toBe("none");
      writeFileSync(path.join(gitDir, "MERGE_HEAD"), "deadbeef\n");
      expect(detectGitOperationKind(gitDir)).toBe("merge");
      mkdirSync(path.join(gitDir, "rebase-merge"));
      expect(detectGitOperationKind(gitDir)).toBe("rebase-merge");
    } finally {
      rmSync(gitDir, { recursive: true, force: true });
    }
  });
});
