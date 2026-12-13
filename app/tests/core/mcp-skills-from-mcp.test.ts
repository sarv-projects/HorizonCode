/**
 * mcp-skills-from-mcp.test.ts — skills-from-MCP read half (ruling **1289**):
 * discover `skill://` resources, read them, and preview them with a digest
 * verdict. Crystallizing (writing) stays the host command's job and remains
 * refused under EffectHost-on (ruling 1185) — preview never writes.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { sha256Hex } from "../../src/contracts";
import { McpClient, type McpResourceInfo } from "../../src/core/mcp/client";
import {
  identifyMcpSkillResources,
  previewMcpSkillResource,
  type McpSkillContentReader,
} from "../../src/core/mcp/skills-from-mcp";
import { cleanupTemps, tempDir } from "./helpers";
import { kernelStateDir } from "../../src/core/owned-spawn";

const BUN = process.execPath || "bun";
const FIXTURE = path.resolve(import.meta.dir, "../fixtures/mcp-echo-server.ts");

afterAll(() => {
  cleanupTemps();
});

describe("identifyMcpSkillResources (1289)", () => {
  test("skill:// scheme matches case-insensitively; other resources do not", () => {
    const resources: McpResourceInfo[] = [
      { uri: "skill://demo/SKILL.md", name: "demo" },
      { uri: "Skill://Other/skill.md", name: "other" },
      { uri: "file:///notes/readme.txt", name: "readme" },
      { uri: "https://example.com/skill.md", name: "web" },
    ];
    const skills = identifyMcpSkillResources(resources);
    expect(skills.map((s) => s.uri)).toEqual(["skill://demo/SKILL.md", "Skill://Other/skill.md"]);
  });
});

describe("previewMcpSkillResource (1289)", () => {
  const claim: McpResourceInfo = {
    uri: "skill://demo/SKILL.md",
    name: "demo",
    description: "Demo skill",
    mimeType: "text/markdown",
  };
  const reader: McpSkillContentReader = async (uri) => {
    expect(uri).toBe("skill://demo/SKILL.md");
    return { uri, mimeType: "text/markdown", text: "# demo skill\n\nDo the demo thing.\n" };
  };

  test("preview binds digest + bytes and states crystallize posture", async () => {
    const preview = await previewMcpSkillResource(claim, reader, {});
    expect(preview.uri).toBe("skill://demo/SKILL.md");
    expect(preview.name).toBe("demo");
    expect(preview.digestSha256).toBe(sha256Hex("# demo skill\n\nDo the demo thing.\n"));
    expect(preview.bytes).toBeGreaterThan(0);
    expect(preview.crystallize).toContain("saveVerifiedSkill");
  });

  test("under EffectHost-on the preview states crystallize is refused", async () => {
    const preview = await previewMcpSkillResource(claim, reader, { HZ_EFFECT_HOST_KERNEL: "1" });
    expect(preview.crystallize).toContain("refused");
    expect(preview.crystallize).toContain("EffectHost");
  });

  test("reader failure propagates as a typed preview error", async () => {
    const failing: McpSkillContentReader = async () => {
      throw new Error("resource not found: skill://demo/SKILL.md");
    };
    await expect(previewMcpSkillResource(claim, failing, {})).rejects.toThrow("resource not found");
  });
});

// The owner-death supervisor spawns `sh`; hosts without it (stock win32)
// cannot connect at all — the mcp-client suite fails there wholesale.
const HAS_SH = ((): boolean => {
  try {
    return spawnSync("sh", ["-c", "true"]).status === 0;
  } catch {
    return false;
  }
})();

describe("McpClient.readResource against the echo fixture (1289)", () => {
  test.skipIf(!HAS_SH)("listResources finds the skill; readResource returns its text", async () => {
    const workspace = tempDir("hz-mcp-skills-");
    const client = new McpClient({
      serverId: "echo-skills",
      command: BUN,
      args: ["run", FIXTURE],
      stateDir: kernelStateDir(workspace),
    });
    try {
      await client.connect();
      const resources = await client.listResources();
      const skills = identifyMcpSkillResources(resources);
      expect(skills).toHaveLength(1);
      const content = await client.readResource("skill://demo/SKILL.md");
      expect(content.text).toContain("demo skill");
      const preview = await previewMcpSkillResource(skills[0]!, (uri) => client.readResource(uri), {});
      expect(preview.digestSha256).toBe(sha256Hex(content.text));
    } finally {
      client.stop();
    }
  });
});
