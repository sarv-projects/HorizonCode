/**
 * sandbox-violation-decode.test.ts — violation→grant decode (ruling **1281**,
 * Grok `command::violation::decode` reduced): turn a sandbox denial into a
 * disposition (grantable / refused / unknown) plus the narrowest grant that
 * would actually lift it. Decode never proposes danger-full-access and never
 * proposes a grant the widened mode would still refuse.
 */
import { describe, expect, test } from "bun:test";
import {
  decodeSandboxUnavailable,
  decodeSandboxViolation,
  formatSandboxViolationDecode,
} from "../../src/core/sandbox-violation-decode";

const WS = "/repo/ws";

describe("sandbox violation decode (1281)", () => {
  test("write denied under read-only inside workspace is grantable via workspace-write", () => {
    const d = decodeSandboxViolation({
      mode: "read-only",
      capability: "write",
      target: "/repo/ws/src/a.ts",
      workspaceRoot: WS,
    });
    expect(d.disposition).toBe("grantable");
    expect(d.grant?.kind).toBe("fs.write");
    expect(d.grant?.pattern).toBe("/repo/ws/src/a.ts");
    expect(d.escalation?.sandbox_permissions).toBe("workspace-write");
    expect(d.escalation?.justification.length).toBeGreaterThan(0);
  });

  test("write denied outside workspace is refused (widening would not grant it)", () => {
    const d = decodeSandboxViolation({
      mode: "read-only",
      capability: "write",
      target: "/etc/passwd",
      workspaceRoot: WS,
    });
    expect(d.disposition).toBe("refused");
    expect(d.grant).toBeUndefined();
    expect(d.reason).toContain("outside");
  });

  test("write denied under workspace-write outside workspace stays refused", () => {
    const d = decodeSandboxViolation({
      mode: "workspace-write",
      capability: "write",
      target: "/tmp/x.txt",
      workspaceRoot: WS,
    });
    expect(d.disposition).toBe("refused");
  });

  test("protected targets under .git refuse even inside the workspace", () => {
    const d = decodeSandboxViolation({
      mode: "read-only",
      capability: "write",
      target: "/repo/ws/.git/hooks/pre-commit",
      workspaceRoot: WS,
    });
    expect(d.disposition).toBe("refused");
    expect(d.reason).toContain("protected");
  });

  test("inconsistent denials decode unknown (inside ws already writable)", () => {
    const d = decodeSandboxViolation({
      mode: "workspace-write",
      capability: "write",
      target: "/repo/ws/src/a.ts",
      workspaceRoot: WS,
    });
    expect(d.disposition).toBe("unknown");
  });

  test("missing target decodes unknown", () => {
    const d = decodeSandboxViolation({ mode: "read-only", capability: "write", workspaceRoot: WS });
    expect(d.disposition).toBe("unknown");
  });

  test("network and env capabilities are not mode-grantable", () => {
    expect(
      decodeSandboxViolation({ mode: "read-only", capability: "network", target: "api.example.com", workspaceRoot: WS })
        .disposition,
    ).toBe("refused");
    expect(
      decodeSandboxViolation({ mode: "workspace-write", capability: "env", target: "PATH", workspaceRoot: WS })
        .disposition,
    ).toBe("refused");
  });

  test("danger-full-access has no boundary to widen", () => {
    const d = decodeSandboxViolation({
      mode: "danger-full-access",
      capability: "write",
      target: "/repo/ws/src/a.ts",
      workspaceRoot: WS,
    });
    expect(d.disposition).toBe("refused");
    expect(d.reason).toContain("danger-full-access");
  });

  test("read denials are not widened by decode", () => {
    const d = decodeSandboxViolation({
      mode: "read-only",
      capability: "read",
      target: "/etc/passwd",
      workspaceRoot: WS,
    });
    expect(d.disposition).toBe("refused");
  });

  test("format renders denial marker, grant line, and escalation hint only when grantable", () => {
    const grantable = decodeSandboxViolation({
      mode: "read-only",
      capability: "write",
      target: "/repo/ws/src/a.ts",
      workspaceRoot: WS,
    });
    const text = formatSandboxViolationDecode(grantable);
    expect(text).toContain("[sandbox: file access denied under read-only mode]");
    expect(text).toContain("fs.write");
    expect(text).toContain("escalation available");

    const refused = decodeSandboxViolation({
      mode: "read-only",
      capability: "write",
      target: "/etc/passwd",
      workspaceRoot: WS,
    });
    const refusedText = formatSandboxViolationDecode(refused);
    expect(refusedText).toContain("[sandbox: file access denied under read-only mode]");
    expect(refusedText).not.toContain("escalation available");
    expect(refusedText).toContain("outside");
  });

  test("unavailable confinement decodes refused (widening is not a grant)", () => {
    const d = decodeSandboxUnavailable("workspace-write", "no landlock on this host");
    expect(d.disposition).toBe("refused");
    expect(d.mode).toBe("workspace-write");
    expect(d.grant).toBeUndefined();
    expect(d.escalation).toBeUndefined();
    expect(d.reason).toContain("unavailable");
    expect(d.reason).toContain("no landlock on this host");
    const text = formatSandboxViolationDecode(d);
    expect(text).toContain("[sandbox: file access denied under workspace-write mode]");
    expect(text).not.toContain("escalation available");
  });

  test("windows-style separators normalize for containment and protection", () => {
    const d = decodeSandboxViolation({
      mode: "read-only",
      capability: "write",
      target: "C:\\repo\\ws\\src\\a.ts",
      workspaceRoot: "C:\\repo\\ws",
    });
    expect(d.disposition).toBe("grantable");
    const p = decodeSandboxViolation({
      mode: "read-only",
      capability: "write",
      target: "C:\\repo\\ws\\.git\\config",
      workspaceRoot: "C:\\repo\\ws",
    });
    expect(p.disposition).toBe("refused");
    expect(p.reason).toContain("protected");
  });
});
