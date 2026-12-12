import { describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deleteFileInSandbox } from "../../src/core/effect-host-atomic-delete";
import { renameFileInSandbox } from "../../src/core/effect-host-atomic-rename";
import { writeBytesAtomicInSandbox } from "../../src/core/effect-host-atomic-write";
import { KernelClient } from "../../src/core/kernel";

describe("effect-host atomic write", () => {
  test("writes via temp+rename and leaves no sibling temp", async () => {
    const sandbox = mkdtempSync(path.join(tmpdir(), "hz-eff-atomic-"));
    try {
      const target = path.join(sandbox, "nested/out.txt");
      await writeBytesAtomicInSandbox(sandbox, target, Buffer.from("atomic-283", "utf8"));
      expect(readFileSync(target, "utf8")).toBe("atomic-283");
      const nested = readdirSync(path.join(sandbox, "nested"));
      expect(nested).toEqual(["out.txt"]);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("refuses target outside sandboxRoot", async () => {
    const sandbox = mkdtempSync(path.join(tmpdir(), "hz-eff-atomic-"));
    try {
      const outside = path.join(tmpdir(), `hz-out-${Date.now()}.txt`);
      await expect(writeBytesAtomicInSandbox(sandbox, outside, Buffer.from("x"))).rejects.toMatchObject({
        message: expect.stringMatching(/outside workspace|sandboxRoot/),
      });
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("refuses symlink leaf before follow (1064 Bun LocalKernel)", async () => {
    const sandbox = mkdtempSync(path.join(tmpdir(), "hz-eff-atomic-sym-"));
    try {
      const real = path.join(sandbox, "real.txt");
      writeFileSync(real, "keep");
      const link = path.join(sandbox, "link.txt");
      symlinkSync(real, link);
      await expect(writeBytesAtomicInSandbox(sandbox, link, Buffer.from("new"))).rejects.toMatchObject({
        message: expect.stringMatching(/symlink/),
      });
      expect(readFileSync(real, "utf8")).toBe("keep");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("overwrite still succeeds when leaf present at start", async () => {
    const sandbox = mkdtempSync(path.join(tmpdir(), "hz-eff-atomic-ow-"));
    try {
      const target = path.join(sandbox, "f.txt");
      writeFileSync(target, "old");
      await writeBytesAtomicInSandbox(sandbox, target, Buffer.from("new"));
      expect(readFileSync(target, "utf8")).toBe("new");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("caller expectedLeaf mismatch refuses before rename (1075)", async () => {
    const sandbox = mkdtempSync(path.join(tmpdir(), "hz-eff-atomic-leaf-"));
    try {
      const target = path.join(sandbox, "f.txt");
      writeFileSync(target, "old");
      const st = lstatSync(target);
      await expect(
        writeBytesAtomicInSandbox(sandbox, target, Buffer.from("new"), {
          expectedLeaf: { dev: st.dev, ino: Number(st.ino) === 0 ? 1 : 0 },
        }),
      ).rejects.toMatchObject({
        message: expect.stringMatching(/identity changed|expectedLeaf/),
      });
      expect(readFileSync(target, "utf8")).toBe("old");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("caller expectedLeaf matching pin allows overwrite (1075)", async () => {
    const sandbox = mkdtempSync(path.join(tmpdir(), "hz-eff-atomic-leaf-ok-"));
    try {
      const target = path.join(sandbox, "f.txt");
      writeFileSync(target, "old");
      const st = lstatSync(target);
      await writeBytesAtomicInSandbox(sandbox, target, Buffer.from("new"), {
        expectedLeaf: { dev: st.dev, ino: st.ino },
      });
      expect(readFileSync(target, "utf8")).toBe("new");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("caller expectedParent mismatch refuses before rename (1078)", async () => {
    const sandbox = mkdtempSync(path.join(tmpdir(), "hz-eff-atomic-parent-"));
    try {
      const target = path.join(sandbox, "f.txt");
      writeFileSync(target, "old");
      const parent = lstatSync(sandbox);
      await expect(
        writeBytesAtomicInSandbox(sandbox, target, Buffer.from("new"), {
          expectedParent: { dev: parent.dev, ino: Number(parent.ino) === 0 ? 1 : 0 },
        }),
      ).rejects.toMatchObject({
        message: expect.stringMatching(/expectedParent|parent identity/),
      });
      expect(readFileSync(target, "utf8")).toBe("old");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("delete caller expectedLeaf mismatch refuses (1076)", async () => {
    const sandbox = mkdtempSync(path.join(tmpdir(), "hz-eff-del-leaf-"));
    try {
      const target = path.join(sandbox, "gone.txt");
      writeFileSync(target, "x");
      const st = lstatSync(target);
      await expect(
        deleteFileInSandbox(sandbox, target, {
          expectedLeaf: { dev: st.dev, ino: Number(st.ino) === 0 ? 1 : 0 },
        }),
      ).rejects.toMatchObject({
        message: expect.stringMatching(/expectedLeaf|identity/),
      });
      expect(existsSync(target)).toBe(true);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("rename caller expectedSource mismatch refuses (1076)", async () => {
    const sandbox = mkdtempSync(path.join(tmpdir(), "hz-eff-ren-src-"));
    try {
      const from = path.join(sandbox, "a.txt");
      const to = path.join(sandbox, "b.txt");
      writeFileSync(from, "x");
      const st = lstatSync(from);
      await expect(
        renameFileInSandbox(sandbox, from, to, {
          expectedSource: { dev: st.dev, ino: Number(st.ino) === 0 ? 1 : 0 },
        }),
      ).rejects.toMatchObject({
        message: expect.stringMatching(/expectedSource|identity/),
      });
      expect(existsSync(from)).toBe(true);
      expect(existsSync(to)).toBe(false);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("LocalKernel fs.edit pins leaf at read (1075)", async () => {
    const sandbox = mkdtempSync(path.join(tmpdir(), "hz-eff-lk-edit-"));
    try {
      const target = path.join(sandbox, "edit.txt");
      writeFileSync(target, "hello world\n");
      const kernel = new KernelClient({
        workspace: sandbox,
        stateDir: path.join(sandbox, ".hzcode", "kernel"),
        // Force LocalKernel (no Rust) for this parity slice.
        pinEnv: { HZ_KERNEL_BIN: "/nonexistent/hz-kernel-1075" },
      });
      // LocalKernel mode: start may be local
      const mode = await kernel.start();
      expect(mode === "local" || mode === "untrusted" || mode === "trusted").toBe(true);
      const result = await kernel.executeEffect({
        effectId: `eff-1075-edit-${Date.now().toString(36)}`,
        sandboxRoot: sandbox,
        dispatch: {
          kind: "fs.edit",
          spec: { path: "edit.txt", oldString: "hello", newString: "hola" },
        },
      });
      expect(result.verdict === "settled" || result.verdict === "unknown").toBe(true);
      expect(readFileSync(target, "utf8")).toContain("hola");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("LocalKernel fs.batch overwrite write succeeds with plan-time leaf pin (1077)", async () => {
    const sandbox = mkdtempSync(path.join(tmpdir(), "hz-eff-lk-batch-ow-"));
    try {
      const target = path.join(sandbox, "ow.txt");
      writeFileSync(target, "old-batch\n");
      const kernel = new KernelClient({
        workspace: sandbox,
        stateDir: path.join(sandbox, ".hzcode", "kernel"),
        pinEnv: { HZ_KERNEL_BIN: "/nonexistent/hz-kernel-1077" },
      });
      await kernel.start();
      const result = await kernel.executeEffect({
        effectId: `eff-1077-batch-${Date.now().toString(36)}`,
        sandboxRoot: sandbox,
        dispatch: {
          kind: "fs.batch",
          spec: {
            ops: [{ kind: "fs.write", path: "ow.txt", text: "new-batch\n" }],
          },
        },
      });
      expect(result.verdict === "settled" || result.verdict === "unknown").toBe(true);
      expect(readFileSync(target, "utf8")).toBe("new-batch\n");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
