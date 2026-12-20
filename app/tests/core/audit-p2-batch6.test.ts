import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { compactHistory, closedPrefixIndex } from "../../src/core/compaction";
import {
  exportSessionBundle,
  importSessionBundleAtomic,
  readAndVerifySessionBundle,
  MAX_SESSION_TRANSFER_BYTES,
} from "../../src/core/session-transfer";
import { readTool } from "../../src/tools/read";
import type { ChatMsg } from "../../src/contracts";
import { mockToolContext } from "../tools/helpers";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

describe("Audit P2 Batch 6: integration wiring & session-transfer", () => {
  test("compaction re-exports closedPrefixIndex and avoids orphan tool results", () => {
    const msgs: ChatMsg[] = [
      { role: "user", content: "first task" },
      { role: "assistant", content: "calling tool" },
      { role: "tool", content: "tool output 1" },
      { role: "user", content: "second task" },
      { role: "assistant", content: "done" },
    ];
    expect(closedPrefixIndex(msgs, 2)).toBe(1);
    const res = compactHistory(msgs, { limit: 3 });
    expect(res.compacted).toBe(true);
    expect(res.history[0]?.role).toBe("user");
  });

  test("readTool renders valid .ipynb notebooks cleanly and falls back on malformed JSON", async () => {
    const dir = makeTempDir("hz-batch6-nb-");
    try {
      const nbPath = path.join(dir, "demo.ipynb");
      const notebook = {
        nbformat: 4,
        nbformat_minor: 5,
        metadata: { kernelspec: { language: "python" } },
        cells: [
          { cell_type: "markdown", source: ["# Title\n", "Hello notebook"] },
          { cell_type: "code", execution_count: 1, source: ["print(2 + 2)"], outputs: [{ output_type: "stream", text: ["4\n"] }] },
        ],
      };
      writeFileSync(nbPath, JSON.stringify(notebook, null, 2), "utf8");

      const badPath = path.join(dir, "broken.ipynb");
      writeFileSync(badPath, "{not valid json", "utf8");

      const ctx = mockToolContext({ cwd: dir });
      const okRes = await readTool.execute({ path: "demo.ipynb" }, ctx);
      expect(okRes.ok).toBe(true);
      expect(okRes.output).toContain("--- cell[0] (markdown) ---");
      expect(okRes.output).toContain("print(2 + 2)");

      const fallbackRes = await readTool.execute({ path: "broken.ipynb" }, ctx);
      expect(fallbackRes.ok).toBe(true);
      expect(fallbackRes.output).toContain("{not valid json");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("session-transfer exports, verifies SHA-256, rejects tampering/oversize, and rolls back atomically", async () => {
    expect(MAX_SESSION_TRANSFER_BYTES).toBe(2 * 1024 * 1024 * 1024);
    const dir = makeTempDir("hz-batch6-transfer-");
    try {
      const bundlePath = path.join(dir, "session.bundle.json");
      const targetPath = path.join(dir, "session.jsonl");
      writeFileSync(targetPath, "original-session-content", "utf8");

      const exported = await exportSessionBundle("sess-1", "new-session-payload", bundlePath);
      expect(exported.version).toBe(1);
      expect(exported.sha256).toHaveLength(64);

      const verified = await readAndVerifySessionBundle(bundlePath);
      expect(verified.payload).toBe("new-session-payload");

      // Rollback on post-write failure preserves original file
      await expect(
        importSessionBundleAtomic(bundlePath, targetPath, {
          afterWrite: async () => {
            throw new Error("simulated post-write verification failure");
          },
        }),
      ).rejects.toThrow("simulated post-write verification failure");
      expect(readFileSync(targetPath, "utf8")).toBe("original-session-content");

      // Successful import replaces target cleanly
      await importSessionBundleAtomic(bundlePath, targetPath);
      expect(readFileSync(targetPath, "utf8")).toBe("new-session-payload");

      // Oversize guard
      await expect(
        exportSessionBundle("sess-2", "1234567890", bundlePath, { maxBytes: 5 }),
      ).rejects.toThrow("exceeds max size");

      // Tampered checksum rejected
      const tampered = JSON.parse(readFileSync(bundlePath, "utf8"));
      tampered.payload = "tampered-payload";
      writeFileSync(bundlePath, JSON.stringify(tampered), "utf8");
      await expect(readAndVerifySessionBundle(bundlePath)).rejects.toThrow("checksum mismatch");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
