/** `shell` — run one bash command in the workspace. */

import { existsSync } from "node:fs";
import * as path from "node:path";
import type { GuardAction, Tool, ToolContext, ToolResult } from "../contracts";
import { tunnelPermissionError } from "../core/guards/defect-tunnel";
import { kernelStateDir } from "../core/owned-spawn";
import { getExecutionCapability } from "../core/execution-capability";
import { sha256Hex } from "../core/canon";
import { planToolOutputCap, writeSpillFile } from "../core/output-budget";
import { spillDir } from "../core/paths";
import {
  appendBackgroundCapture,
  beginBackgroundCapture,
  clearAutoBackground,
  completeBackgroundCapture,
  noteAutoBackground,
  shellAutoBackgroundMs,
  shellAutoBackgroundNotice,
} from "../core/shell-auto-background";
import { applyNonInteractiveEnv } from "../core/non-interactive-env";
import { shellCompoundRefusal } from "../core/shell-split";
import { invisibleUnicodeError, killProcessTree, resolvePath, resolveRealTarget, scrubEnv, truncate } from "./helpers";
import { formatExecOutputForModel } from "./exec-output-format";
import { matchCriticalBashPattern } from "./bash-hardening";
import { readTool } from "./read";
import { minimiseOutput, type MinimizerFilter } from "../core/output-minimizer";

const MAX_OUTPUT = 30_000;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
/** How long to keep draining output pipes after the direct child has exited. */
const DRAIN_GRACE_MS = 500;
/**
 * How long a terminated command gets to exit on SIGTERM before SIGKILL. Test
 * runners and build tools flush and clean up on SIGTERM; SIGKILL-only denied
 * them that chance (audit finding 10 — `preview` already did SIGTERM first).
 */
const KILL_GRACE_MS = 2000;

/** Programs that need a terminal to be usable at all (NF-074 interception). */
const INTERACTIVE_BLOCKLIST = new Set(["vim", "vi", "nano", "emacs", "pico", "less", "more", "man", "top", "htop", "watch", "tmux", "screen"]);
/** Interpreters that are REPLs when invoked bare (no script argument). */
const REPL_BLOCKLIST = new Set(["python", "python3", "ipython", "node", "irb", "ruby", "ghci", "perl", "php"]);

export type ShellPlan =
  | { action: "run" }
  | { action: "refuse"; reason: string }
  | { action: "intercept-read"; path: string }
  // A rule-table match that suggests a dedicated tool which has no first-class
  // redirect-to path from shell.ts (grep->grep, find->glob). Unlike
  // `intercept-read` (which re-runs the read tool inline), there is no safe way
  // to translate arbitrary `grep`/`find` invocations into a dedicated-tool
  // call, so the plan carries the rule's model-facing `message` and the name of
  // the `tool` to prefer, and the shell tool surfaces that instead of running.
  // This is a NEW ShellPlan variant (not `refuse`) so the message is the rule's
  // own guidance, not the interactive-blocklist refusal wording.
  | { action: "intercept-suggest"; tool: string; message: string };

/**
 * A configurable bash interceptor rule, ported per the internal
 * `BashInterceptorRule` (packages/coding-agent/src/exec/settings.ts). A rule
 * matches when its compiled `pattern`/`flags` regex matches an interception
 * candidate AND `tool` is one of the registry's available tool names; the model
 * then sees `message` naming the dedicated tool to prefer.
 */
export interface BashInterceptorRule {
  readonly pattern: string;
  readonly flags?: string;
  readonly tool: string;
  readonly message: string;
}

/**
 * HorizonCode's default bash interceptor rule table. Ported per the internal
 * DEFAULT_BASH_INTERCEPTOR_RULES but scoped to the dedicated tools this repo
 * actually ships with a path-based equivalent. The `cat`/`head`/`tail` ->
 * `read` rule is deliberately NOT in this table: the existing single-plain-
 * operand cat->read interception (the `intercept-read` path above) owns that
 * behaviour so its quote strip, SHELL_METACHARACTER guard and `cat a b` /
 * `tail -n 5` pass-through all stay byte-stable. Rules here cover only commands
 * with no first-class redirect path, so they resolve to `intercept-suggest`.
 */
export const DEFAULT_BASH_INTERCEPTOR_RULES: readonly BashInterceptorRule[] = [
  {
    pattern: "^\\s*(grep|rg|ripgrep|ag|ack)\\s+",
    tool: "grep",
    message: "Use the `grep` tool instead of grep/rg. It respects ignore rules and returns structured matches.",
  },
  {
    pattern: "^\\s*(find|fd|locate)\\s+.*(-name|-iname|-type|--type|-glob)",
    tool: "glob",
    message: "Use the `glob` tool instead of find/fd. It respects ignore rules and is faster for glob patterns.",
  },
];

/** A compiled interceptor rule; invalid-regex rules are dropped at compile. */
interface CompiledRule {
  readonly rule: BashInterceptorRule;
  readonly regex: RegExp;
}

/** Compile interceptor rules into regexes, skipping any invalid pattern. */
function compileRules(rules: readonly BashInterceptorRule[]): CompiledRule[] {
  const compiled: CompiledRule[] = [];
  for (const rule of rules) {
    try {
      compiled.push({ rule, regex: new RegExp(rule.pattern, rule.flags ?? "") });
    } catch {
      /* skip invalid regex patterns (HorizonCode parity) */
    }
  }
  return compiled;
}

/**
 * Finds the end of a shell word from `start`, respecting single quotes, double
 * quotes and backslash escapes; returns null when the syntax is incomplete (an
 * unterminated quote, or a trailing backslash with nothing to escape). Ported
 * verbatim per the internal skipShellWord.
 */
function skipShellWord(command: string, start: number): number | null {
  let inSingle = false;
  let inDouble = false;
  for (let i = start; i < command.length; i++) {
    const ch = command[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        if (i + 1 >= command.length) return null;
        i++;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 >= command.length) return null;
      i++;
      continue;
    }
    if (ch === " " || ch === "\t") return i;
  }
  return inSingle || inDouble ? null : command.length;
}

/**
 * Removes leading `NAME=value` assignments without interpreting shell syntax,
 * so `FOO=bar grep x` also matches a `grep` rule. Returns null when nothing was
 * stripped (no leading assignment) or the syntax is incomplete. Ported verbatim
 * per the internal withoutLeadingEnvironmentAssignments.
 */
function withoutLeadingEnvironmentAssignments(command: string): string | null {
  let index = 0;
  let foundAssignment = false;
  while (index < command.length) {
    while (command[index] === " " || command[index] === "\t") index++;
    const assignmentStart = index;
    if (!/[A-Za-z_]/.test(command[index] ?? "")) break;
    let nameEnd = index + 1;
    while (/[A-Za-z0-9_]/.test(command[nameEnd] ?? "")) nameEnd++;
    if (command[nameEnd] !== "=") {
      return foundAssignment ? command.slice(assignmentStart).trimStart() : null;
    }
    const wordEnd = skipShellWord(command, nameEnd + 1);
    if (wordEnd === null) return null;
    foundAssignment = true;
    index = wordEnd;
    if (index === command.length) return null;
  }
  if (!foundAssignment) return null;
  const commandWithoutAssignments = command.slice(index).trimStart();
  return commandWithoutAssignments.length > 0 ? commandWithoutAssignments : null;
}

/** A flat shell command segment with the context needed to decide interception. */
interface FlatShellCommandSegment {
  /** Original segment text with quoting and escaping preserved. */
  readonly text: string;
  /**
   * True when this segment consumes the previous stage's stdout via an unquoted
   * `|` or `|&`. Such a stage reads piped stdin, so no path-based dedicated tool
   * (read/grep/glob) can replace it, so it is NOT an interception candidate.
   */
  readonly pipedStdin: boolean;
}

/**
 * Splits a command into flat shell segments, preserving each segment's original
 * text (quoting/escaping intact for regex matching) and flagging segments that
 * receive piped stdin. Ported per the internal extractFlatShellCommandSegments.
 *
 * Declines (returns []) on syntax whose execution context this small scanner
 * cannot determine (heredocs, command substitution, backticks, grouping,
 * malformed quoting); the caller still matches the whole command in that case.
 */
export function extractFlatShellCommandSegments(command: string): FlatShellCommandSegment[] {
  const segments: FlatShellCommandSegment[] = [];
  let segmentStart = 0;
  let inSingle = false;
  let inDouble = false;
  let atWordStart = true;
  let currentPiped = false;

  const pushSegment = (end: number): boolean => {
    const segment = command.slice(segmentStart, end).trim();
    if (segment.length === 0) return false;
    segments.push({ text: segment, pipedStdin: currentPiped });
    return true;
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        if (i + 1 >= command.length) return [];
        i++;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
        continue;
      }
      if (ch === "`" || (ch === "$" && command[i + 1] === "(")) return [];
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      atWordStart = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      atWordStart = false;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 >= command.length) return [];
      i++;
      atWordStart = false;
      continue;
    }
    if (
      ch === "`" ||
      ch === "(" ||
      ch === ")" ||
      (ch === "$" && command[i + 1] === "(") ||
      (ch === "$" && command[i + 1] === "{") ||
      (ch === "<" && command[i + 1] === "<") ||
      ((ch === "{" || ch === "}") && atWordStart && (command[i + 1] === undefined || /[ \t\n;]/.test(command[i + 1] as string)))
    ) {
      return [];
    }
    if (ch === "#" && atWordStart) {
      const pushed = pushSegment(i);
      const newline = command.indexOf("\n", i + 1);
      if (newline === -1) return segments;
      i = newline;
      segmentStart = newline + 1;
      atWordStart = true;
      if (pushed) currentPiped = false;
      continue;
    }
    const isRedirectionOperatorCharacter =
      ch === "|"
        ? command[i - 1] === ">"
        : ch === "&"
          ? command[i - 1] === ">" || command[i - 1] === "<" || command[i + 1] === ">"
          : false;
    if ((ch === "\n" || ch === ";" || ch === "|" || ch === "&") && !isRedirectionOperatorCharacter) {
      const pushed = pushSegment(i);
      const doubled = (ch === "|" || ch === "&") && command[i + 1] === ch;
      const pipeStderr = ch === "|" && command[i + 1] === "&";
      if (doubled || pipeStderr) i++;
      // `|` and `|&` pipe into the next segment; other operators reset it.
      if (pushed || ch !== "\n") currentPiped = ch === "|" && !doubled;
      segmentStart = i + 1;
      atWordStart = true;
      continue;
    }
    atWordStart = ch === " " || ch === "\t";
  }

  if (inSingle || inDouble) return [];
  pushSegment(command.length);
  return segments;
}

/**
 * The interception candidates for a command, ported per HorizonCode:
 * [the whole trimmed command, each flat segment that is NOT piped-stdin, and
 * each such segment with its leading NAME=value env assignments stripped]. A
 * piped-stdin segment (the `grep` in `cat x | grep y`) is excluded: no
 * path-based dedicated tool can replace a stage that reads piped stdin.
 */
export function interceptionCandidates(command: string): string[] {
  const candidates = [command.trim()];
  for (const segment of extractFlatShellCommandSegments(command)) {
    if (segment.pipedStdin) continue;
    candidates.push(segment.text);
    const withoutAssignments = withoutLeadingEnvironmentAssignments(segment.text);
    if (withoutAssignments) candidates.push(withoutAssignments);
  }
  return candidates;
}

/**
 * Run the bash interceptor rule table over a command's interception candidates.
 * A rule fires only when its target `tool` is in `availableTools` (so a rule
 * never steers toward an unregistered tool) and one of the candidates matches
 * its regex. Returns the first matching rule, or null. Ported per the internal
 * checkBashInterception.
 */
export function checkBashInterception(
  command: string,
  availableTools: readonly string[],
  rules: readonly BashInterceptorRule[] = DEFAULT_BASH_INTERCEPTOR_RULES,
): BashInterceptorRule | null {
  const compiled = compileRules(rules);
  const candidates = interceptionCandidates(command);
  for (const { rule, regex } of compiled) {
    if (!availableTools.includes(rule.tool)) continue;
    for (const candidate of candidates) {
      regex.lastIndex = 0; // a global/sticky regex carries state across calls
      if (regex.test(candidate)) return rule;
    }
  }
  return null;
}

/**
 * Tool names the interceptor assumes available when a caller does not thread a
 * registry view in. These are HorizonCode's base path-based tools, so the
 * default-arg call sites (including the existing classifyShellCommand tests)
 * behave as if the real registry is present. Threading an explicit
 * `availableTools` keeps a rule from ever blocking toward an absent tool.
 */
const DEFAULT_AVAILABLE_TOOLS: readonly string[] = ["read", "write", "edit", "grep", "glob", "shell", "todo"];

/** `VAR=…` word, as bash prefixes a command line with. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** Tokens that run another command: the real head is what follows them. */
const WRAPPER = new Set(["env", "command", "builtin", "exec", "nice", "ionice", "nohup", "stdbuf", "timeout"]);
/** `timeout`'s duration argument: `5`, `5s`, `0.5m`, … */
const TIMEOUT_DURATION = /^[0-9]+(?:\.[0-9]+)?[smhd]?$/;
/**
 * Characters that give an operand semantics beyond a literal file name — glob
 * syntax (`* ? [ {`), quoting/expansion (`$ \` " ' \\`) and every shell
 * operator. `cat` is intercepted only for a single plain literal operand.
 */
const SHELL_METACHARACTER = /[*?\[\]{}()<>;&|$`"'\\!#~]/;

/** Strip exactly one layer of matching quotes from an operand token. */
function stripOneQuoteLayer(token: string): string {
  if (token.length >= 2) {
    const first = token[0];
    if ((first === "'" || first === '"') && token[token.length - 1] === first) return token.slice(1, -1);
  }
  return token;
}

/**
 * NF-074(d): dedicated-tool interception and the interactive blocklist, applied
 * BEFORE Guard — an interception narrows (shell.exec → the read tool's own
 * fs.read admission), so there is no widened path. Byte-stable decisions.
 *
 * Wrapper tokens (`env`, `timeout`, `nice`, …) hide the real command from a
 * head-only check, so they are skipped — together with their fixed arguments —
 * before the blocklist, the REPL rules and the `cat` interception are applied
 * to the real head.
 *
 * The configurable bash interceptor rule table (checkBashInterception) runs
 * LAST, around all of the above: it only reaches commands none of the existing
 * paths claimed, and a rule fires only when its target tool is available in
 * `availableTools`, so an absent-tool rule is transparent.
 */
export function classifyShellCommand(
  command: string,
  allowInteractive = false,
  availableTools: readonly string[] = DEFAULT_AVAILABLE_TOOLS,
): ShellPlan {
  if (allowInteractive) return { action: "run" };
  const parts = (typeof command === "string" ? command : "").trim().split(/\s+/).filter((p) => p !== "");
  let i = 0;
  const skipAssignments = (): void => {
    while (i < parts.length && ASSIGNMENT.test(parts[i] as string)) i += 1;
  };
  skipAssignments();
  for (;;) {
    const base = (parts[i] ?? "").split("/").pop() ?? "";
    if (base === "env") {
      i += 1;
      skipAssignments(); // `env VAR=1 cmd`
      continue;
    }
    if (base === "nice") {
      i += 1;
      if (parts[i] === "-n" && i + 1 < parts.length) i += 2; // `nice -n 5 cmd`
      continue;
    }
    if (base === "stdbuf") {
      i += 1;
      while (i < parts.length && /^(?:-[ioeIOE]|--(?:input|output|error))/.test(parts[i] as string)) i += 1;
      continue;
    }
    if (base === "timeout") {
      i += 1;
      while (i < parts.length && (parts[i] as string).startsWith("-")) {
        const flag = parts[i] as string;
        i += 1;
        if (flag === "-s" || flag === "-k") i += 1; // the option's value
      }
      if (i < parts.length && TIMEOUT_DURATION.test(parts[i] as string)) i += 1; // the duration
      continue;
    }
    if (WRAPPER.has(base)) {
      i += 1;
      continue;
    }
    break;
  }
  const head = parts[i] ?? "";
  const base = head.split("/").pop() ?? head;
  const rest = parts.slice(i + 1);
  if (base === "cat" && rest.length === 1 && !(rest[0] as string).startsWith("-")) {
    // One layer of quotes is syntax, not part of the name; globs and other
    // metacharacters make the operand dynamic, so the shell must run it.
    const operand = stripOneQuoteLayer(rest[0] as string);
    if (operand !== "" && !SHELL_METACHARACTER.test(operand)) return { action: "intercept-read", path: operand };
  }
  if (INTERACTIVE_BLOCKLIST.has(base)) return { action: "refuse", reason: `${base} needs a terminal` };
  if (base === "tail" && rest.some((t) => t === "-f" || t === "-F" || /^-[0-9]*[fF]$/.test(t))) {
    return { action: "refuse", reason: "tail -f streams forever" };
  }
  if (REPL_BLOCKLIST.has(base) && rest.every((t) => t.startsWith("-"))) {
    return { action: "refuse", reason: `${base} without a script is an interactive REPL` };
  }
  // The configurable interceptor rule table runs AROUND the existing cat->read,
  // interactive and REPL paths above (which keep their byte-stable behaviour):
  // it only reaches commands none of those claimed. A rule fires only when its
  // target tool is registered, so an absent-tool rule is transparent.
  const matched = checkBashInterception(command, availableTools);
  if (matched) return { action: "intercept-suggest", tool: matched.tool, message: matched.message };
  return { action: "run" };
}

const ANSI_OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_ESC = /\x1b[@-Z\\-_]/g;
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
/**
 * Invisible reordering characters: bidi embeddings and overrides
 * (U+202A–U+202E), bidi isolate controls (U+2066–U+2069) and zero-widths
 * (U+200B–U+200D). They are not ANSI escapes, but they let command output
 * reverse or hide rendered names and paths on a terminal a human is reading
 * (the wave-13 audit finding: `printf 'cleanred\u202EdlroW olleh\u200Btail'`
 * printed cleanly while the model saw the control characters). Script
 * characters are never touched — this is the control set, no more: CJK text and
 * emoji pass through byte-for-byte.
 */
const INVISIBLE_REORDER = /[\u061C\u200B-\u200D\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}]/gu;

let registeredMinimizerFilters: MinimizerFilter[] = [];

export function registerShellMinimizerFilters(filters: readonly MinimizerFilter[]): void {
  registeredMinimizerFilters = [...filters];
}

export function clearShellMinimizerFilters(): void {
  registeredMinimizerFilters = [];
}

export function getRegisteredShellMinimizerFilters(): readonly MinimizerFilter[] {
  return registeredMinimizerFilters;
}

/**
 * NF-074(c): the shell-output minimiser, on by default. Strips ANSI/OSC
 * sequences and control characters, resolves carriage-return progress lines
 * to their final state, trims trailing whitespace and collapses blank runs.
 * Returns the text unchanged (and changed:false) when there is nothing to do.
 *
 * Only a BARE carriage return (`\r`, not followed by `\n`) is a progress
 * overwrite. A CRLF pair is a line ending and survives byte-for-byte: the `\r`
 * is carried through the per-line pass and re-joined as-is. Invisible reordering
 * characters (bidi embeddings/overrides, isolates, zero-widths) are stripped
 * with the other controls; Unicode script characters are kept.
 */
export function minimiseShellOutput(
  raw: string,
  command?: string,
  filters?: readonly MinimizerFilter[],
): { text: string; changed: boolean } {
  let input = typeof raw === "string" ? raw : "";
  const activeFilters = filters ?? registeredMinimizerFilters;
  if (command !== undefined && command !== "" && activeFilters.length > 0) {
    input = minimiseOutput(command, input, activeFilters);
  }
  const lines = input
    .replace(ANSI_OSC, "")
    .replace(ANSI_CSI, "")
    .replace(ANSI_ESC, "")
    .split("\n");
  const text = lines
    .map((line, index) => {
      // A trailing `\r` is the CR of a CRLF when a `\n` followed it (every
      // segment but the last); at the very end of the stream it is a bare CR.
      const crlf = index < lines.length - 1 && line.endsWith("\r");
      let body = crlf ? line.slice(0, -1) : line;
      // Trailing bare CRs only move the cursor back: the visible text stays.
      if (!crlf) body = body.replace(/\r+$/, "");
      const at = body.lastIndexOf("\r");
      const settled = at === -1 ? body : body.slice(at + 1);
      const cleaned = settled.replace(CONTROL, "").replace(INVISIBLE_REORDER, "").replace(/[ \t]+$/, "");
      return crlf ? `${cleaned}\r` : cleaned;
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
  return { text, changed: text !== raw };
}

function fail(error: string): ToolResult {
  // D-5: even a pre-execution failure carries the uniform observation envelope.
  return {
    ok: false,
    output: "",
    error,
    observation: { output: "", returncode: -1, exception_info: error },
  };
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Wait for `p`, giving up after `ms`; returns true when `p` settled in time. */
function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    const done = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    p.then(done, done);
  });
}

function numberOr(value: unknown, fallback: number): number {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * NF-074(b): the loop caps an over-budget tool result and spills its text to
 * `<spill dir>/<sha256(text)>.txt` via `planToolOutputCap` (core/loop.ts, which
 * materialises the spill with `writeSpillFile`). When this tool minimised its
 * output, the model-facing text is the minimised one but the spill must stay
 * the ORIGINAL bytes — so the raw capture is written here first, under the
 * exact path and hash the loop will compute: the spill write is
 * create-exclusive, so the loop cannot replace it. Best effort: a failed write
 * leaves the loop's own (minimised) spill as the fallback.
 */
function spillRawBeforeCap(ctx: ToolContext, modelText: string, raw: string, minimised: boolean): string {
  if (!minimised || raw === modelText) return modelText;
  try {
    // Plan without a spill directory: planToolOutputCap materialises a spill
    // when one is given, which must not happen before the raw bytes are in
    // place. `truncated` marks the over-cap result the loop will spill for.
    const plan = planToolOutputCap(modelText);
    if (!plan.truncated) return modelText; // under the model cap: nothing spills
    const file = path.join(spillDir(ctx.workspace), `${sha256Hex(modelText)}.txt`);
    writeSpillFile({ file, contents: raw });
  } catch {
    /* the loop's own spill remains the fallback */
  }
  return modelText;
}

const WIN_GIT_BASH_CANDIDATES = [
  "C:\\Program Files\\Git\\bin\\bash.exe",
  "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
  "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
  "C:\\Program Files (x86)\\Git\\usr\\bin\\bash.exe",
];

export function resolveShellArgv(command: string, platformOverride?: NodeJS.Platform): string[] {
  const plat = platformOverride ?? process.platform;
  // Use non-login `-c` (not `-lc`): login shells source `/etc/profile` / `~/.bash_profile`
  // (and MSYS2 `/etc/profile` on Git Bash), which can mutate CWD (DEF-20) and slow spawns.
  if (plat !== "win32") return ["bash", "-c", command];
  const envBash = process.env.GIT_BASH_PATH;
  if (envBash && existsSync(envBash)) return [envBash, "-c", command];
  for (const candidate of WIN_GIT_BASH_CANDIDATES) {
    if (existsSync(candidate)) return [candidate, "-c", command];
  }
  const comspec = process.env.COMSPEC || "cmd.exe";
  return [comspec, "/d", "/s", "/c", command];
}

export const shellTool: Tool = {
  guardAction(args) {
    const cmd = typeof args.command === "string" ? args.command : typeof args.cmd === "string" ? args.cmd : "";
    return cmd ? { kind: "shell.exec", target: cmd } : undefined;
  },

  name: "shell",
  description: "Run a bash command in the workspace and return its combined output and exit code.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "Bash command line to run." },
      cwd: { type: "string", description: "Working directory, relative to the workspace (default: workspace)." },
      timeoutMs: { type: "number", description: `Timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}).` },
      stdin: {
        type: "string",
        description:
          "Optional UTF-8 stdin for kernel-routed simple argv (e.g. tee); max 64 KiB. Ignored when the command is not kernel-routed.",
      },
    },
    required: ["command"],
  },

  // NF-072 / R-tools-39: a shell command is serial with every other shell
  // command — one exclusive barrier per call, never overlapping siblings.
  concurrencyClass: "exclusive",

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    try {
      if (typeof args.command !== "string" || args.command.trim() === "") return fail("command is required");
      const command = args.command;
      const invisible = invisibleUnicodeError(command, "a shell command");
      if (invisible !== undefined) return fail(invisible);
      const splitRefusal = shellCompoundRefusal(command);
      if (splitRefusal !== undefined) return fail(splitRefusal);
      if (ctx.signal.aborted) return fail("aborted");

      const cwdTarget =
        typeof args.cwd === "string" && args.cwd !== ""
          ? resolveRealTarget(ctx.cwd, args.cwd, ctx.workspace)
          : undefined;
      const dir = cwdTarget !== undefined ? cwdTarget.real : ctx.cwd;
      const customCwd = cwdTarget !== undefined && dir !== ctx.cwd;
      const timeoutMs = Math.min(numberOr(args.timeoutMs, DEFAULT_TIMEOUT_MS), MAX_TIMEOUT_MS);

      // NF-074(d): interception and the interactive blocklist run before Guard.
      const plan = classifyShellCommand(command, process.env.HZ_ALLOW_INTERACTIVE === "1");
      if (plan.action === "refuse") {
        return fail(`interactive command blocked (interception): ${plan.reason}; set HZ_ALLOW_INTERACTIVE=1 to override`);
      }
      if (plan.action === "intercept-suggest") {
        // A rule-table match with no first-class redirect path: surface the
        // rule's guidance naming the dedicated tool instead of running.
        return fail(`${plan.message}\n\nOriginal command: ${command}`);
      }
      if (plan.action === "intercept-read") {
        // `cat <file>` is the read tool's job: it asks(read) for its own guard,
        // capped output, and the model sees one honest notice.
        const target = typeof args.cwd === "string" && args.cwd !== "" ? resolvePath(dir, plan.path) : plan.path;
        const readResult = await readTool.execute({ path: target }, ctx);
        const notice = `[intercepted: cat ${plan.path} \u2192 read tool]`;
        if (readResult.ok) return { ok: true, output: `${notice}\n${readResult.output}` };
        return { ok: false, output: notice, error: readResult.error ?? "read failed" };
      }

      if (cwdTarget !== undefined && !cwdTarget.inside) {
        const readAction: GuardAction = { kind: "fs.read", target: dir };
        const readDecision = await ctx.guard(readAction);
        if (readDecision.decision === "deny") {
          return fail(`denied by policy${readDecision.reason ? `: ${readDecision.reason}` : ""}`);
        }
        if (readDecision.decision === "ask") {
          const readApproved = await ctx.approve(
            { title: "Access working directory outside workspace", detail: dir, kind: "fs.read" },
            readAction,
          );
          if (!readApproved) return fail("declined by user");
        }
      }

      const action: GuardAction = customCwd
        ? { kind: "shell.exec", target: command, detail: { cwd: dir } }
        : { kind: "shell.exec", target: command };
      const decision = await ctx.guard(action);
      if (decision.decision === "deny") {
        return fail(`denied by policy${decision.reason ? `: ${decision.reason}` : ""}`);
      }
      const criticalMatch = matchCriticalBashPattern(command);
      if (decision.decision === "ask" || (criticalMatch && process.env.HZ_ALLOW_CRITICAL_BASH !== "1")) {
        const detail = customCwd ? `${command} (cwd: ${dir})` : command;
        const title = criticalMatch
          ? `[CRITICAL: ${criticalMatch.reason}] Run shell command`
          : "Run shell command";
        const approved = await ctx.approve({ title, detail, kind: "shell.exec" }, action);
        if (!approved) return fail("declined by user");
      }
      if (ctx.signal.aborted) return fail("aborted");

      const startedAt = Date.now();
      let proc: any;
      try {
        // NF-071: the single spawn path. A foreground command gets its ledger row
        // but no owner-death supervisor — its whole lifecycle (timeout kill,
        // abort, drain grace) is handled below, on this process's turn.
        proc = (
          await getExecutionCapability().spawnOwned(resolveShellArgv(command), {
            stateDir: kernelStateDir(ctx.workspace),
            label: "shell",
            cwd: dir,
            env: applyNonInteractiveEnv(scrubEnv()),
            stdio: { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
            // Own process group on POSIX so `kill` reaches the whole tree; on Windows,
            // `detached: true` drops piped stdout/stderr under Bun.spawn.
            detached: process.platform !== "win32",
            longLived: false,
            // The worktree bootstrap is the one controlled command that must
            // create a sibling outside the workspace fence; it is still guard-
            // approved and receipted. Every model-issued shell stays wrapped.
            sandboxWrap: ctx.sandboxMode === "danger-full-access"
              ? false
              : ctx.permissionMode === "full-auto"
                ? "required"
                : "auto",
            sandboxMode: ctx.sandboxMode ?? "workspace-write",
            kernel: ctx.kernel,
          })
        ).proc;
      } catch (e) {
        tunnelPermissionError(e);
        return fail(`failed to start command: ${msg(e)}`);
      }

      let out = "";
      let captureTruncated = false;
      let timedOut = false;
      let aborted = false;
      const decoder = new TextDecoder();

      /** SIGKILL to the child's process tree (POSIX process group or Windows taskkill /T /F). */
      const hardKill = (): void => {
        killProcessTree(proc.pid, "SIGKILL");
        try {
          proc.kill(9);
        } catch {
          /* already gone */
        }
      };

      /**
       * Terminate the tree the way `preview` does: SIGTERM to the process tree
       * first so a test runner, coverage writer or package manager can flush and
       * clean up, then SIGKILL if it is still alive after the grace period.
       * SIGKILL immediately (the previous behaviour) allowed no cleanup at all.
       */
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      const kill = (): void => {
        killProcessTree(proc.pid, "SIGTERM");
        graceTimer = setTimeout(hardKill, KILL_GRACE_MS);
        // A pending grace timer must never hold the process open by itself.
        if (typeof (graceTimer as { unref?: () => void }).unref === "function") (graceTimer as { unref: () => void }).unref();
      };

      const autoBgMs = shellAutoBackgroundMs();
      let backgrounded = false;
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeoutMs);
      const onAbort = (): void => {
        aborted = true;
        kill();
      };
      if (ctx.signal.aborted) onAbort();
      else ctx.signal.addEventListener("abort", onAbort, { once: true });

      const backgroundAt =
        autoBgMs !== undefined && autoBgMs < timeoutMs
          ? new Promise<"background">((resolve) => {
              const bg = setTimeout(() => resolve("background"), autoBgMs);
              if (typeof (bg as { unref?: () => void }).unref === "function") (bg as { unref: () => void }).unref();
            })
          : undefined;

      const readers: Array<{ cancel(reason?: unknown): Promise<void> }> = [];
      const pump = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
        const reader = stream.getReader();
        readers.push(reader);
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const piece = decoder.decode(value, { stream: true });
            if (out.length >= MAX_OUTPUT) {
              captureTruncated = true;
            } else {
              out += piece;
            }
            appendBackgroundCapture(proc.pid, piece);
          }
        } catch {
          /* stream closed by a kill */
        }
      };

      const pumps = Promise.all([pump(proc.stdout), pump(proc.stderr)]).then(
        () => {},
        () => {},
      );
      let onAbortExitCap: (() => void) | undefined;
      const abortExitCap = new Promise<void>((resolve) => {
        if (ctx.signal.aborted) resolve();
        else {
          onAbortExitCap = () => resolve();
          ctx.signal.addEventListener("abort", onAbortExitCap, { once: true });
        }
      }).then(async () => {
        if (!(await settlesWithin(proc.exited, KILL_GRACE_MS + 500))) {
          hardKill();
          await settlesWithin(proc.exited, 500);
        }
      });
      try {
        const racers: Array<Promise<unknown>> = [proc.exited, abortExitCap];
        if (backgroundAt !== undefined) racers.push(backgroundAt);
        const raced = await Promise.race(racers);
        if (raced === "background" && !aborted) {
          backgrounded = true;
          clearTimeout(timer);
          if (typeof (proc as { unref?: () => void }).unref === "function") (proc as { unref: () => void }).unref();
          const elapsed = Date.now() - startedAt;
          const logPath = path.join(spillDir(ctx.workspace), `shell-bg-${proc.pid}.log`);
          beginBackgroundCapture({
            pid: proc.pid,
            sessionId: ctx.sessionId,
            command,
            cwd: dir,
            logPath,
            initialOutput: out,
            startedAtMs: startedAt,
          });
          const minimised = minimiseShellOutput(out, command);
          const truncatedBody = truncate(minimised.text, MAX_OUTPUT).replace(/\n+$/, "");
          let body = truncatedBody + shellAutoBackgroundNotice(proc.pid, elapsed);
          // C-7 / 490: record the live background process so a steer arriving
          // now can be admitted at the next step boundary with a clear notice.
          // This is observation only — the child is NOT killed here.
          noteAutoBackground({ pid: proc.pid, backgroundedAtMs: elapsed, notice: body });
          void proc.exited.then(
            () => {
              completeBackgroundCapture(proc.pid, proc.exitCode, proc.signalCode);
              clearAutoBackground(proc.pid);
            },
            () => {
              completeBackgroundCapture(proc.pid, proc.exitCode, proc.signalCode);
              clearAutoBackground(proc.pid);
            },
          );
          ctx.signal.removeEventListener("abort", onAbort);
          return {
            ok: true,
            output: spillRawBeforeCap(
              ctx,
              formatExecOutputForModel({
                exitCode: null,
                wallMs: elapsed,
                body,
                outputTruncated: captureTruncated || truncatedBody.length < minimised.text.length,
              }),
              out,
              minimised.changed,
            ),
            observation: {
              output: out,
              returncode: -1,
              exception_info: "",
              extra: { backgrounded: true, pid: proc.pid, elapsed_ms: elapsed },
            },
          };
        }
        // The pipes normally close as the child exits. A process that outlived it — a
        // background job, or a descendant that escaped the group kill — can keep them
        // open, so the drain wait is bounded and the readers are then dropped.
        if (!(await settlesWithin(pumps, DRAIN_GRACE_MS))) {
          for (const reader of readers) {
            try {
              await reader.cancel();
            } catch {
              /* already closed */
            }
          }
        }
      } finally {
        clearTimeout(timer);
        if (graceTimer !== undefined) clearTimeout(graceTimer);
        ctx.signal.removeEventListener("abort", onAbort);
        if (onAbortExitCap !== undefined) ctx.signal.removeEventListener("abort", onAbortExitCap);
      }

      const minimised = minimiseShellOutput(out, command);
      const flag = minimised.changed
        ? `\n[output minimised: ${Buffer.byteLength(out, "utf8")} \u2192 ${Buffer.byteLength(minimised.text, "utf8")} bytes]`
        : "";
      const truncatedBody = truncate(minimised.text, MAX_OUTPUT).replace(/\n+$/, "");
      const outputTruncated = captureTruncated || truncatedBody.length < minimised.text.length;
      let body = truncatedBody + flag;
      const modelText = (text: string): string => spillRawBeforeCap(ctx, text, out, minimised.changed);
      if (aborted) {
        body += "\n[aborted]";
        return {
          ok: false,
          output: modelText(
            formatExecOutputForModel({
              exitCode: proc.exitCode,
              signalCode: proc.signalCode,
              wallMs: Date.now() - startedAt,
              body,
              outputTruncated,
            }),
          ),
          error: "aborted",
          observation: {
            output: out,
            returncode: proc.exitCode ?? -1,
            exception_info: "aborted",
            extra: { signal: proc.signalCode, aborted: true },
          },
        };
      }
      if (timedOut) {
        body += `\n[timed out after ${timeoutMs}ms]`;
        return {
          ok: false,
          output: modelText(
            formatExecOutputForModel({
              exitCode: proc.exitCode,
              signalCode: proc.signalCode,
              wallMs: Date.now() - startedAt,
              body,
              outputTruncated: true,
            }),
          ),
          error: `timed out after ${timeoutMs}ms`,
          observation: {
            output: out,
            returncode: proc.exitCode ?? -1,
            exception_info: `timed out after ${timeoutMs}ms`,
            extra: { exception_type: "Timeout", timeout_ms: timeoutMs, signal: proc.signalCode },
          },
        };
      }

      const formatted = formatExecOutputForModel({
        exitCode: proc.exitCode,
        signalCode: proc.signalCode,
        wallMs: Date.now() - startedAt,
        body,
        outputTruncated,
      });
      return {
        ok: true,
        output: modelText(formatted),
        observation: {
          output: out,
          returncode: proc.exitCode ?? (proc.signalCode ? -1 : 0),
          exception_info: "",
          ...(proc.signalCode ? { extra: { signal: proc.signalCode } } : {}),
        },
      };
    } catch (e) {
      tunnelPermissionError(e);
      return fail(msg(e));
    }
  },
};
