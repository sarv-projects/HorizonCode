/**
 * Ruling 1211 — MCP list_changed stamp-dir prepare skips ambient Bun mkdir
 * under EffectHost-on (kernel create_dir_all owns the path).
 */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  mcpListChangedStampDir,
  prepareMcpListChangedStampDir,
} from "../../src/core/mcp/index";

describe("MCP list_changed stamp mkdir EffectHost gate (ruling 1211)", () => {
  test("EffectHost-on skips ambient mkdir when stamp dir absent", () => {
    const prev = process.env.HZ_EFFECT_HOST_KERNEL;
    const workspace = mkdtempSync(path.join(tmpdir(), "hz-mcp-stamp-eh-"));
    try {
      process.env.HZ_EFFECT_HOST_KERNEL = "default";
      const stampDir = mcpListChangedStampDir(workspace);
      expect(existsSync(stampDir)).toBe(false);
      expect(prepareMcpListChangedStampDir(workspace)).toBeUndefined();
      expect(existsSync(stampDir)).toBe(false);

      mkdirSync(stampDir, { recursive: true });
      expect(prepareMcpListChangedStampDir(workspace)).toBe(stampDir);
    } finally {
      if (prev === undefined) delete process.env.HZ_EFFECT_HOST_KERNEL;
      else process.env.HZ_EFFECT_HOST_KERNEL = prev;
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  test("EffectHost-off still mkdir for prototype push-wake", () => {
    const prev = process.env.HZ_EFFECT_HOST_KERNEL;
    const workspace = mkdtempSync(path.join(tmpdir(), "hz-mcp-stamp-off-"));
    try {
      delete process.env.HZ_EFFECT_HOST_KERNEL;
      const stampDir = mcpListChangedStampDir(workspace);
      expect(existsSync(stampDir)).toBe(false);
      expect(prepareMcpListChangedStampDir(workspace)).toBe(stampDir);
      expect(existsSync(stampDir)).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.HZ_EFFECT_HOST_KERNEL;
      else process.env.HZ_EFFECT_HOST_KERNEL = prev;
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
