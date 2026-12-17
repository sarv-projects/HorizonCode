/**
 * `lint` — compiler-grade errors via user lint commands or the LSP path
 * (internal design spec F-1 / F-3 reduced).
 *
 * User `lint.commands` run first (ruling 210); otherwise LSP writethrough with
 * severity `error` only. Failures append marked line-context excerpts (ruling
 * 462): plain ±context PLUS best-effort structural (balanced-delimiter/dedent)
 * windows. True tree-sitter ERROR-node windows remain owner-blocked by the
 * zero-runtime-dependency rule. Ambiguous user catch-all commands are warned
 * about via the parsed config diagnostics.
 */

import { readFile } from "node:fs/promises";
import type { GuardAction, ReceiptInput, Tool, ToolContext, ToolResult } from "../contracts";
import { tunnelPermissionError } from "../core/guards/defect-tunnel";
import { canonicalJson, sha256Hex } from "../core/canon";
import { DiagnosticsLedger } from "../core/diagnostics-ledger";
import { workspaceDiagnostics } from "../core/lsp";
import { invisibleUnicodeError, isBinary, relPath, resolveRealTarget } from "./helpers";
import { defaultConfigPath, loadConfig, type LspConfig } from "../core/config";
import { kernelStateDir } from "../core/owned-spawn";
import { noteLintedPath } from "../core/git-dirty-checkpoint";
import {
  formatLintFindings,
  parseLintOutputLines,
  resolveLintCommand,
  runUserLintCommand,
  substituteLintFile,
  type LintConfig,
} from "../core/lint-commands";
import {
  lintErrorLinesFromFindings,
  lintErrorLinesFromMessages,
  withLintExcerpts,
} from "../core/lint-excerpts";

function fail(error: string): ToolResult {
  return { ok: false, output: "", error };
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const MAX_LEDGERS = 256;
const ledgers = new Map<string, DiagnosticsLedger>();

function ledgerFor(sessionId: string): DiagnosticsLedger {
  let ledger = ledgers.get(sessionId);
  if (ledger === undefined) {
    if (ledgers.size >= MAX_LEDGERS) {
      const oldest = ledgers.keys().next();
      if (!oldest.done) ledgers.delete(oldest.value);
    }
    ledger = new DiagnosticsLedger();
    ledgers.set(sessionId, ledger);
  }
  return ledger;
}

/** @internal test hook — shares override with `lsp` when both are exercised. */
export function clearLintLedgers(): void {
  ledgers.clear();
}

function resolveLspConfig(): LspConfig | undefined {
  return loadConfig().lsp;
}

const ERROR_LINE = /:\d+:\d+ error /;

function compilerErrorsOnly(messages: readonly string[]): string[] {
  return messages.filter((line) => ERROR_LINE.test(line));
}

/** Surface parsed lint-config diagnostics (e.g. ambiguous catch-alls) at run time. */
function lintConfigWarning(config: LintConfig | undefined): string {
  if (config === undefined || config.rejected.length === 0) return "";
  return `${config.rejected.map((why) => `warning: ${why}`).join("\n")}\n`;
}

/**
 * A user-configured lint command is a full shell program, not a pure LSP read.
 * The outer lint admission guards fs.read; this second guard is mandatory
 * before /bin/sh -c runs anything, even if a config claims it is a linter.
 */
export async function admitUserLintCommand(command: string, ctx: ToolContext): Promise<boolean> {
  const action: GuardAction = { kind: "shell.exec", target: command };
  const decision = await ctx.guard(action);
  if (decision.decision === "deny") return false;
  if (decision.decision === "ask") {
    return ctx.approve({ title: "Run lint command", detail: command, kind: "shell.exec" }, action);
  }
  return true;
}

export const lintTool: Tool = {
  name: "lint",
  description:
    "Compiler-grade diagnostics for a file: runs the language-server path and returns only severity error lines (warnings omitted).",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path to lint." },
    },
    required: ["path"],
  },
  concurrencyClass: "exclusive",

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    try {
      if (typeof args.path !== "string" || args.path === "") return fail("path is required");

      const resolved = resolveRealTarget(ctx.cwd, args.path, ctx.workspace).real;
      const rel = relPath(ctx.cwd, resolved);

      // D-1: admit the file on its REAL path before reading it (see lsp.ts).
      const readAction: GuardAction = { kind: "fs.read", target: resolved };
      const readDecision = await ctx.guard(readAction);
      if (readDecision.decision === "deny") {
        return fail(`denied by policy${readDecision.reason ? `: ${readDecision.reason}` : ""}`);
      }
      if (readDecision.decision === "ask") {
        const ok = await ctx.approve({ title: `Read ${rel}`, detail: resolved, kind: "fs.read" }, readAction);
        if (!ok) return fail("declined by user");
      }

      let content: string;
      try {
        const buf = await readFile(resolved);
        if (isBinary(buf)) return fail(`binary file (contains a NUL byte): ${rel}`);
        content = buf.toString("utf8");
      } catch {
        return fail(`file not found: ${rel}`);
      }

      const hz = loadConfig(process.env, defaultConfigPath(process.env.HOME ?? process.env.USERPROFILE));
      const userLint = resolveLintCommand(resolved, hz.lint);
      if (userLint !== undefined) {
        const cmd = substituteLintFile(userLint.command, resolved);
        const invisible = invisibleUnicodeError(cmd, "a lint command");
        if (invisible !== undefined) return fail(invisible);
        if (ctx.signal.aborted) return fail("aborted");
        if (!(await admitUserLintCommand(cmd, ctx))) {
          return fail("HZ_PRECONDITION_FAILED: user lint shell command was denied or declined");
        }
        if (ctx.signal.aborted) return fail("aborted");
        const ran = await runUserLintCommand(cmd, {
          cwd: ctx.cwd,
          stateDir: kernelStateDir(ctx.workspace),
          kernel: ctx.kernel,
        });
        const parsed = parseLintOutputLines(ran.stdout);
        const errors = parsed.filter((row) => /error/i.test(row.message) || ran.exitCode !== 0);
        const findings = errors.length > 0 ? errors : parsed;
        const listed = `${lintConfigWarning(hz.lint)}${formatLintFindings(rel, findings)}`;
        const output = withLintExcerpts(listed, content, lintErrorLinesFromFindings(findings));
        const receipt: ReceiptInput = {
          action: "lint.check",
          tool: "lint",
          argsDigest: sha256Hex(canonicalJson({ path: rel, userLint: true })),
          resultDigest: sha256Hex(output),
        };
        try {
          await ctx.receipt(receipt);
        } catch {
          /* best-effort */
        }
        noteLintedPath(ctx.sessionId, rel);
        return { ok: true, output };
      }

      const config = resolveLspConfig();
      const result = await workspaceDiagnostics({
        absPath: resolved,
        content,
        config,
        ledger: ledgerFor(ctx.sessionId),
        workspace: ctx.workspace,
        cwd: ctx.cwd,
        hooks: {
          guard: (action) => ctx.guard(action),
          approve: (req, action) => ctx.approve(req, action),
        },
        signal: ctx.signal,
      });

      if (result === undefined) {
        noteLintedPath(ctx.sessionId, rel);
        return { ok: true, output: `no language server configured for ${rel} — lint unavailable` };
      }

      const errors = compilerErrorsOnly(result.messages);
      const listed =
        errors.length === 0
          ? `${rel}: no compiler errors`
          : `${rel} (${result.server}): ${errors.length} compiler error(s)\n${errors.join("\n")}`;
      const output =
        errors.length === 0
          ? listed
          : withLintExcerpts(listed, content, lintErrorLinesFromMessages(errors));

      const receipt: ReceiptInput = {
        action: "lint.check",
        tool: "lint",
        argsDigest: sha256Hex(canonicalJson({ path: rel })),
        resultDigest: sha256Hex(output),
      };
      try {
        await ctx.receipt(receipt);
      } catch {
        /* receipt failure must not sink a read-only lint result */
      }

      noteLintedPath(ctx.sessionId, rel);
      return { ok: true, output };
    } catch (e) {
      tunnelPermissionError(e);
      return fail(msg(e));
    }
  },
};
