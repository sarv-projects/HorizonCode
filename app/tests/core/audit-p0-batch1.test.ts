import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  BEDROCK_STREAM_EXCEPTION_STATUS,
  bedrockConverseUrl,
  signBedrockRequest,
} from "../../src/core/providers/bedrock";
import {
  MAX_MCP_TOOL_NAME_LENGTH,
  mcpToolName,
} from "../../src/core/mcp/registry";
import { agentTool } from "../../src/tools/agent";
import { MAX_SUBAGENT_STEPS } from "../../src/core/subagent";
import { feedMouseBytes } from "../../src/tui/mouse-parse";
import {
  gatherSessionSignal,
  hasSubstantiveContent,
  stripMemoryTags,
} from "../../src/core/memory/auto-dream";
import { rememberMemoryFact, listMemoryFacts } from "../../src/core/memory/store";
import { PiiVault } from "../../src/core/pii-vault";

describe("Audit P0 Batch 1 regression suite", () => {
  test("P0-1: Bedrock SigV4 encodes query params before sorting and maps stream exceptions", () => {
    const fixed = new Date("2026-01-02T03:04:05.000Z");
    const creds = { accessKeyId: "TEST_ACCESS_KEY", secretAccessKey: "TEST_SECRET_KEY" };
    const base = bedrockConverseUrl(
      ["https", "bedrock-runtime.us-east-1.amazonaws.com"].join("://"),
      "test-model",
    );
    // Raw sort puts "a-b" (0x2d) after "a!b" (0x21), whereas RFC3986-encoded sort
    // puts "a%21b" (% = 0x25) before "a-b" (- = 0x2d).
    const h1 = signBedrockRequest({
      url: `${base}?a-b=1&a!b=2`,
      body: "{}",
      region: "us-east-1",
      credentials: creds,
      now: fixed,
    });
    const h2 = signBedrockRequest({
      url: `${base}?a!b=2&a-b=1`,
      body: "{}",
      region: "us-east-1",
      credentials: creds,
      now: fixed,
    });
    expect(h1.authorization).toBe(h2.authorization);
    expect(BEDROCK_STREAM_EXCEPTION_STATUS.throttlingException).toBe(429);
    expect(BEDROCK_STREAM_EXCEPTION_STATUS.internalServerException).toBe(500);
    expect(BEDROCK_STREAM_EXCEPTION_STATUS.serviceUnavailableException).toBe(503);
  });

  test("P0-2: mcpToolName caps length at 64 chars with deterministic hash suffix", () => {
    const short = mcpToolName("git", "status");
    expect(short).toBe("mcp__git__status");
    expect(short.length).toBeLessThanOrEqual(MAX_MCP_TOOL_NAME_LENGTH);

    const longA = mcpToolName(
      "very-long-enterprise-mcp-server-identifier",
      "execute_extremely_verbose_tool_operation_alpha",
    );
    const longB = mcpToolName(
      "very-long-enterprise-mcp-server-identifier",
      "execute_extremely_verbose_tool_operation_beta",
    );
    expect(longA.length).toBeLessThanOrEqual(64);
    expect(longB.length).toBeLessThanOrEqual(64);
    expect(longA).not.toBe(longB);
    expect(longA).toBe(
      mcpToolName(
        "very-long-enterprise-mcp-server-identifier",
        "execute_extremely_verbose_tool_operation_alpha",
      ),
    );
  });

  test("P0-3: agent tool max_steps aligns with MAX_SUBAGENT_STEPS", () => {
    const props = (agentTool.parameters as { properties?: { max_steps?: { description?: string } } }).properties;
    expect(props?.max_steps?.description).toContain(`max ${MAX_SUBAGENT_STEPS}`);
  });

  test("P0-4: mouse-parse recognizes modifier-held SGR release, drag, and wheel events", () => {
    // Shift (4) + release button (3) = 7 with 'M' terminator
    const shiftRelease = feedMouseBytes("\x1b[<7;10;5M").result;
    expect(shiftRelease.events).toHaveLength(1);
    expect(shiftRelease.events[0]?.action).toBe("release");
    expect(shiftRelease.events[0]?.shift).toBe(true);

    // Ctrl (16) + drag (32) + left button (0) = 48
    const ctrlDrag = feedMouseBytes("\x1b[<48;12;6M").result;
    expect(ctrlDrag.events).toHaveLength(1);
    expect(ctrlDrag.events[0]?.action).toBe("move");
    expect(ctrlDrag.events[0]?.ctrl).toBe(true);

    // Ctrl (16) + wheel up (64) = 80
    const ctrlWheel = feedMouseBytes("\x1b[<80;12;6M").result;
    expect(ctrlWheel.events).toHaveLength(1);
    expect(ctrlWheel.events[0]?.action).toBe("wheel");
    expect(ctrlWheel.events[0]?.ctrl).toBe(true);
    expect(ctrlWheel.events[0]?.button).toBe(0);
  });

  test("P0-5: auto-dream strips memory tags and redacts secrets before truncation; store redacts secrets", () => {
    const fakeToken = "sk-ant-api03-" + "A".repeat(48);
    const raw =
      "<workspace-memory>\ndecided: old recalled fact\n</workspace-memory>\n" +
      `decided: use bearer token ${fakeToken}\n`;
    expect(stripMemoryTags(raw)).not.toContain("old recalled fact");
    expect(hasSubstantiveContent("   ---   ")).toBe(false);
    expect(hasSubstantiveContent("ok")).toBe(true);

    const tmp = mkdtempSync(path.join(tmpdir(), "hz-p0-mem-"));
    try {
      const signals = gatherSessionSignal(tmp, {
        turns: [
          {
            sessionId: "s1",
            role: "user",
            content: raw,
            timestampIso: "2026-01-01T00:00:00.000Z",
          },
        ],
      });
      expect(signals.some((s) => s.rawText.includes("old recalled fact"))).toBe(false);
      expect(signals.some((s) => s.rawText.includes("sk-ant-api03-"))).toBe(false);

      const saved = rememberMemoryFact(
        tmp,
        `API key is ${"sk-ant-api03-" + "B".repeat(48)}`,
        "project",
        tmp,
      );
      expect(saved.ok).toBe(true);
      const recalled = listMemoryFacts(tmp, "project", tmp);
      expect(recalled.length).toBeGreaterThan(0);
      expect(recalled.join("\n")).not.toContain("sk-ant-api03-BBBB");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("P0-6: PiiVault preserves untouched thinkingSignature and strips signature when thinking is redacted", () => {
    const vault = new PiiVault();
    const cleanBlock = {
      type: "thinking",
      thinking: "Check the compiler flags first.",
      signature: "sig_opaque_base64_value_12345",
      thinkingSignature: "tsig_opaque_value_67890",
    };
    const untouched = vault.tokenizeValue(cleanBlock);
    expect(untouched.signature).toBe("sig_opaque_base64_value_12345");
    expect(untouched.thinkingSignature).toBe("tsig_opaque_value_67890");

    const piiBlock = {
      type: "thinking",
      thinking: "Contact alice@example.com for details.",
      signature: "sig_should_be_stripped",
      thinkingSignature: "tsig_should_be_stripped",
    };
    const redacted = vault.tokenizeValue(piiBlock);
    expect(redacted.thinking).not.toContain("alice@example.com");
    expect(redacted.signature).toBeUndefined();
    expect(redacted.thinkingSignature).toBeUndefined();
  });
});
