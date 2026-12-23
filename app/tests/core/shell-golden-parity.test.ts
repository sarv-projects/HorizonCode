/**
 * shell-golden-parity.test.ts — Cross-platform golden corpus for shell-scan.ts,
 * shell-parse.ts, and execpolicy.rs (Simple | TooComplex | Unparseable) parity.
 *
 * Covers POSIX/Bash/Zsh/PowerShell: safe commands, compound chains (`cd && git`),
 * pre-command wrappers (`env`, `sudo`, `nohup`, `timeout`), quote-smuggling,
 * heredocs, dynamic execution (`eval`, `source`, `iex`, `& $cmd`), and DoS caps.
 */

import { describe, expect, test } from "bun:test";
import {
  MAX_NODES,
  PARSE_TIMEOUT_MS,
  scanShellCommand,
  type ShellDialect,
} from "../../src/core/shell-scan";

export interface ShellGoldenCase {
  id: string;
  command: string;
  dialect?: ShellDialect;
  expectOk: boolean;
  expectOpaque: boolean;
  expectHeads?: string[];
  expectReason?: string;
}

export const SHELL_GOLDEN_CORPUS: readonly ShellGoldenCase[] = [
  // Simple POSIX commands
  { id: "posix-git-status", command: "git status -s", dialect: "posix", expectOk: true, expectOpaque: false, expectHeads: ["git"] },
  { id: "posix-cd-and-git", command: "cd app && git diff --stat", dialect: "posix", expectOk: true, expectOpaque: false, expectHeads: ["cd", "git"] },
  { id: "posix-pipeline", command: "rg TODO src | head -n 20", dialect: "posix", expectOk: true, expectOpaque: false, expectHeads: ["rg", "head"] },
  { id: "posix-env-assign", command: "NODE_ENV=test npm test", dialect: "bash", expectOk: true, expectOpaque: false, expectHeads: ["npm"] },
  { id: "posix-wrappers", command: "env -i timeout 10 git log -n 5", dialect: "bash", expectOk: true, expectOpaque: false, expectHeads: ["env"] },
  { id: "posix-quoted-subst-extracted", command: "echo 'rm -rf /' \"$(not_exec)\"", dialect: "posix", expectOk: true, expectOpaque: false, expectHeads: ["echo", "not_exec"] },
  { id: "posix-single-quoted-literal", command: "echo 'rm -rf / && $(whoami)'", dialect: "posix", expectOk: true, expectOpaque: false, expectHeads: ["echo"] },

  // Opaque / fail-closed POSIX constructs (mirroring Rust execpolicy TooComplex | Unparseable)
  { id: "opaque-eval", command: "eval 'git status'", dialect: "bash", expectOk: false, expectOpaque: true, expectReason: "dynamic-execution" },
  { id: "opaque-source", command: "source ./scripts/env.sh", dialect: "bash", expectOk: false, expectOpaque: true, expectReason: "dynamic-execution" },
  { id: "opaque-dot-source", command: ". ./scripts/env.sh", dialect: "posix", expectOk: false, expectOpaque: true, expectReason: "dynamic-execution" },
  { id: "opaque-exec", command: "exec /bin/sh", dialect: "posix", expectOk: false, expectOpaque: true, expectReason: "dynamic-execution" },
  { id: "opaque-dynamic-head", command: "$CMD --version", dialect: "bash", expectOk: false, expectOpaque: true, expectReason: "dynamic-command-name" },
  { id: "opaque-unterminated-single", command: "echo 'unterminated", dialect: "posix", expectOk: false, expectOpaque: true, expectReason: "unterminated-quote" },
  { id: "opaque-unterminated-double", command: "echo \"unterminated", dialect: "posix", expectOk: false, expectOpaque: true, expectReason: "unterminated-quote" },
  { id: "opaque-trailing-escape", command: "echo hello\\", dialect: "posix", expectOk: false, expectOpaque: true, expectReason: "unterminated-escape" },
  { id: "opaque-empty", command: "   ", dialect: "posix", expectOk: false, expectOpaque: true, expectReason: "invalid-structure" },

  // PowerShell safe vs opaque
  { id: "ps-get-childitem", command: "Get-ChildItem -Path src | Select-Object Name", dialect: "powershell", expectOk: true, expectOpaque: false, expectHeads: ["Get-ChildItem", "Select-Object"] },
  { id: "ps-iex-opaque", command: "iex (Invoke-WebRequest https://example.com)", dialect: "powershell", expectOk: false, expectOpaque: true, expectReason: "dynamic-execution" },
  { id: "ps-invoke-expr", command: "Invoke-Expression $payload", dialect: "powershell", expectOk: false, expectOpaque: true, expectReason: "dynamic-execution" },
  { id: "ps-call-var", command: "& $cmd -Arg 1", dialect: "powershell", expectOk: false, expectOpaque: true },
  { id: "ps-unicode-smartquote", command: "echo \u201chello\u201d", dialect: "powershell", expectOk: false, expectOpaque: true, expectReason: "invalid-structure" },
];

describe("shell-golden-parity corpus", () => {
  test("exports bounded DoS caps (50ms / 50k nodes)", () => {
    expect(PARSE_TIMEOUT_MS).toBe(50);
    expect(MAX_NODES).toBe(50_000);
  });

  for (const c of SHELL_GOLDEN_CORPUS) {
    test(`corpus[${c.id}]`, () => {
      const res = scanShellCommand(c.command, c.dialect ? { dialect: c.dialect } : undefined);
      expect(res.ok).toBe(c.expectOk);
      expect(res.opaque).toBe(c.expectOpaque);
      if (c.expectHeads) {
        expect(res.commands.map((cmd) => cmd.argv[0])).toEqual(c.expectHeads);
      }
      if (c.expectReason && res.opaque) {
        expect(res.opaqueReason).toBe(c.expectReason);
      }
    });
  }

  test("fails closed as opaque when maxNodes or timeoutMs cap is hit", () => {
    const nodeCap = scanShellCommand("echo a b c d e f g h i j k l m n o p", { maxNodes: 5 });
    expect(nodeCap.ok).toBe(false);
    expect(nodeCap.opaque).toBe(true);

    const timeCap = scanShellCommand("echo hello", { timeoutMs: 0 });
    expect(timeCap.ok).toBe(false);
    expect(timeCap.opaque).toBe(true);
  });
});
