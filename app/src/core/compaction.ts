/**
 * compaction.ts — constraint-preserving compaction of the provider view.
 *
 * The loop used to hand the provider `trimHistory(store.history(...))`: past 80
 * messages the oldest turns were sliced off with nothing left behind to say it
 * had happened. That is how a turn-1 constraint — the original task statement, a
 * "do not touch app/src/tools/*.ts" rule — disappeared after ~40 turns while the
 * transcript and the UI both looked complete.
 *
 * This module makes the window boundary explicit instead of silent:
 *
 *   1. PINNED CONSTRAINTS are derived from the transcript itself, never from a
 *      model call and never from a guess: the first user message verbatim, plus
 *      every constraint-shaped line a later user/system turn stated. Derivation
 *      reads the rows on every dispatch, so the block cannot be lost by a crash
 *      (there is no in-memory copy to lose) and cannot be compacted away (it is
 *      rebuilt from the messages that would have to be deleted to lose it).
 *   2. The elided prefix is SUMMARISED and labelled, and the summary is merged
 *      into the surviving window's first user turn. The model can therefore see
 *      that it is reading a compaction, not the whole conversation.
 *   3. The result REPORTS what it dropped (`dropped`, `droppedByRole`) and a
 *      one-line notice for the UI, so a compaction is observable rather than
 *      inferred. Nothing is ever compacted silently.
 *   4. It is a PURE function of (messages, limit). The SQLite transcript is not
 *      rewritten — this is a view. A mid-turn kill loses no compaction state,
 *      because the next dispatch re-derives it from the same rows.
 *
 * Two properties the tests pin:
 *
 *   - Idempotence: at or under the limit the input is returned unchanged and
 *     the same array reference is handed back; a compacted view is at or under
 *     the limit by construction, so composing it again is a no-op and markers
 *     can never nest.
 *   - Replay validity: the window still starts at a user turn (the rule
 *     `trimHistory` documented), and merging into that turn rather than
 *     prepending a new one keeps the user/assistant alternation the providers
 *     expect — one user turn, not two in a row.
 */

import type { ChatMsg } from "../contracts";
import { textFromChatContent } from "./chat-content";
import { pruneToolResultsForCompaction } from "./compaction-pruner";
import type { CompactionHoldBuffer, ElidedSummariser } from "./compaction-hold";
import { summariseElidedWithHold } from "./compaction-hold";
import { estimateTokens, FRAMING_CHARGE_TOKENS } from "./output-budget";
import { sha256Hex } from "./canon";
import { formatContextFragment, parseContextFragments, stripContextFragments } from "./context-fragments";
import {
  GenerationWaitAborted,
  GenerationWaiters,
  nextGeneration,
  type CompactionGeneration,
} from "./compaction-generation";
import {
  progressiveTranscriptView,
  TRANSCRIPT_LADDER,
  type ProgressiveTranscriptView,
  type TranscriptRung,
} from "./compaction-transcript-ladder";
import {
  closedPrefixIndex,
  hasKeepMark,
  IDLE_COMPACTION_CACHE_LEAD_MS,
} from "./compaction-closed-prefix";

export {
  closedPrefixIndex,
  GenerationWaitAborted,
  GenerationWaiters,
  hasKeepMark,
  IDLE_COMPACTION_CACHE_LEAD_MS,
  nextGeneration,
  progressiveTranscriptView,
  TRANSCRIPT_LADDER,
  type CompactionGeneration,
  type ProgressiveTranscriptView,
  type TranscriptRung,
};

/** The headings are contract, not prose: tests and the model both key off them. */
export const PINNED_HEADING = "## Pinned constraints (verbatim, never compacted)";
export const SUMMARY_HEADING = "## Summary of elided turns (compacted)";

/**
 * The audit-trail event type for one compaction. `EventType` is intentionally
 * open (contracts.ts:72, `| string`) and nothing switches on event types, so a
 * new name needs no contract change — but the name may not be implicit: a
 * compaction the log cannot show is the silent slice this module replaces.
 */
export const COMPACTION_EVENT = "session.compaction";

/** Between the injected block and the user's own words, so both stay legible. */
export const COMPACTION_SEPARATOR = "\n\n---\n\n";

/** The task statement is carried verbatim; only an absurd one is cut. */
export const MAX_TASK_STATEMENT_CHARS = 2_000;
/** The pinned block is always sent, so it is bounded: 24 lines, 300 chars each. */
export const MAX_CONSTRAINT_LINES = 24;
export const MAX_CONSTRAINT_LINE_CHARS = 300;
export const MAX_SUMMARY_ECHO_CHARS = 160;
/** Structured-summary caps (T-7): newest entries win, older ones are counted, not listed. */
export const MAX_SUMMARY_FILES = 20;
export const MAX_SUMMARY_COMMANDS = 8;
export const MAX_SUMMARY_SEARCHES = 6;
export const MAX_SUMMARY_TODO_ITEMS = 5;
export const MAX_SUMMARY_COMMAND_CHARS = 120;
export const MAX_SUMMARY_PATH_CHARS = 80;
/** Hard ceiling on the whole summary block, so compaction cannot balloon the window. */
export const MAX_SUMMARY_CHARS = 2_500;

/**
 * Words that mark a line as a standing instruction rather than a passing
 * remark. Deliberately a short, boring list: a false positive costs context on
 * every single dispatch, a false negative costs one constraint, and the task
 * statement (always carried verbatim) catches most of what this misses.
 */
const CONSTRAINT_SIGNALS = ["must", "never", "do not", "don't", "exactly", "required", "constraint", "shall"] as const;

const BULLET = /^\s*(?:[-*+\u2022]|\d+[.)]|>|#{1,6})\s*/;

/** Curly apostrophes are normalised so a pasted "don’t" still matches. */
function normalise(line: string): string {
  return line.replace(/\u2019/g, "'").trim();
}

function isWordBoundary(char: string | undefined): boolean {
  return char === undefined || /[\s():,.;!\-)\]"']/.test(char);
}

/**
 * Does this line read as a standing constraint? Exported because the rule is a
 * judgement call and deserves its own tests rather than coverage by accident.
 */
export function looksLikeConstraint(line: string): boolean {
  const text = normalise(line);
  if (text.length < 8) return false;
  // A question is a request for information, not an instruction to persist.
  if (text.endsWith("?")) return false;
  const lower = text.toLowerCase();
  return CONSTRAINT_SIGNALS.some((signal) => {
    let at = lower.indexOf(signal);
    while (at !== -1) {
      const before = at === 0 ? undefined : lower[at - 1];
      const after = lower[at + signal.length];
      if ((at === 0 || isWordBoundary(before)) && isWordBoundary(after)) return true;
      at = lower.indexOf(signal, at + 1);
    }
    return false;
  });
}

/**
 * Constraint lines inside one message. Fenced code is skipped: a constraint in
 * a code block is usually an example of code, not an instruction to the agent.
 */
export function constraintLines(content: string): string[] {
  const text = typeof content === "string" ? content : "";
  if (text === "") return [];
  const out: string[] = [];
  let inFence = false;
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const line = normalise(raw.replace(BULLET, ""));
    if (line === "") continue;
    const capped = line.length > MAX_CONSTRAINT_LINE_CHARS ? `${line.slice(0, MAX_CONSTRAINT_LINE_CHARS)}…` : line;
    if (looksLikeConstraint(capped)) out.push(capped);
  }
  return out;
}

export interface PinnedConstraints {
  /** The first non-empty user message, verbatim (the original task statement). */
  taskStatement: string | null;
  taskStatementTruncated: boolean;
  /** Every constraint-shaped user/system line, in first-seen order, deduped. */
  constraints: string[];
  /** Matched lines that did not fit MAX_CONSTRAINT_LINES (reported, not hidden). */
  constraintsDropped: number;
  scannedMessages: number;
}

export interface CompactionResult {
  /** What the provider should see. Identity-equal to the input when not compacted. */
  history: ChatMsg[];
  compacted: boolean;
  /** Messages elided from the provider view (still present in the store). */
  dropped: number;
  kept: number;
  /** Approximate tokens removed from the provider view, by the loop's estimator. */
  elidedTokens: number;
  droppedByRole: Record<string, number>;
  /** Populated only when `compacted`; null keeps the no-op path cheap. */
  pinned: PinnedConstraints | null;
  /** The labelled summary text merged into the window ("" when not compacted). */
  summary: string;
  /** One line for the UI ("" when not compacted). */
  notice: string;
  /** True when the summary came from a staged hold buffer (hold-then-swap). */
  holdSwap?: boolean;
  /** Optional monotonic compaction generation identity (V-4) when sessionId is supplied. */
  generation?: CompactionGeneration;
  /** Optional progressive transcript rung (V-9) when ladder compaction is requested. */
  rung?: TranscriptRung;
}

function countByRole(messages: readonly ChatMsg[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const message of messages) {
    const role = typeof message?.role === "string" ? message.role : "unknown";
    counts[role] = (counts[role] ?? 0) + 1;
  }
  return counts;
}

function formatByRole(counts: Record<string, number>): string {
  return Object.keys(counts)
    .sort()
    .map((role) => `${role} ${counts[role]}`)
    .join(" / ");
}

function echo(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX_SUMMARY_ECHO_CHARS ? `${flat.slice(0, MAX_SUMMARY_ECHO_CHARS)}…` : flat;
}

/** One tool call's raw arguments as an object; malformed JSON yields {} (never throws). */
function argsOf(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || raw.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Best-effort path extraction from one tool call's parsed arguments. */
function pathsInArguments(args: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (!/^(?:path|file|file_path|filepath|target|dir|directory)$/i.test(key)) continue;
    if (typeof value === "string" && value.trim() !== "") out.push(value.trim());
  }
  return out;
}

/** What a builtin tool does, for the summary. Anything else is reported by its own name. */
export type SummaryOp = "read" | "edit" | "write" | "delete" | "search" | "shell" | "todo" | "patch" | "undo" | "other";

/** Pure tool-name classifier over the builtin tool names in app/src/tools/. */
export function classifyTool(name: string): SummaryOp {
  switch (name) {
    case "read":
      return "read";
    case "edit":
    case "ast_edit":
      return "edit";
    case "write":
      return "write";
    case "apply_patch":
      return "patch";
    case "undo":
      return "undo";
    case "grep":
    case "glob":
    case "ast_search":
      return "search";
    case "shell":
    case "shell_session":
      return "shell";
    case "todo":
      return "todo";
    default:
      return "other";
  }
}

/** Per-file ops named by an apply_patch envelope's headers (no body parsing). */
function patchOps(input: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  let current = "";
  for (const line of input.split(/\r?\n/)) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (header) {
      current = (header[2] as string).trim();
      const op = header[1] === "Add" ? "write" : header[1] === "Delete" ? "delete" : "edit";
      if (current !== "") out.push([current, op]);
      continue;
    }
    const move = /^\*\*\* Move to: (.+)$/.exec(line);
    if (move && current !== "") {
      const to = (move[1] as string).trim();
      out.push([current, `moved to ${to}`]);
      if (to !== "") out.push([to, "edit"]);
    }
  }
  return out;
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** Long paths keep their tail (the file name is the useful end). */
function clipPath(path: string): string {
  return path.length > MAX_SUMMARY_PATH_CHARS ? `…${path.slice(path.length - MAX_SUMMARY_PATH_CHARS)}` : path;
}

/** The newest `max` entries, with a count of the older ones left out. */
function newest<T>(items: readonly T[], max: number): { shown: T[]; omitted: number } {
  return items.length > max ? { shown: items.slice(items.length - max), omitted: items.length - max } : { shown: [...items], omitted: 0 };
}

interface ElidedActivity {
  tools: string[];
  /** path -> last op, iteration order = order of last touch */
  files: Map<string, string>;
  commands: string[];
  searches: string[];
  todoAdded: string[];
  todoDone: string[];
}

/** Walk the elided tool calls in order. Pure and total: odd rows are skipped. */
function elidedActivity(elided: readonly ChatMsg[]): ElidedActivity {
  const tools = new Set<string>();
  const files = new Map<string, string>();
  const touch = (path: string, op: string): void => {
    files.delete(path);
    files.set(path, op);
  };
  const commands: string[] = [];
  const searches: string[] = [];
  const todoAdded: string[] = [];
  const todoDone: string[] = [];

  for (const message of elided) {
    if (typeof message?.toolName === "string" && message.toolName !== "") tools.add(message.toolName);
    for (const call of message?.toolCalls ?? []) {
      const name = typeof call?.name === "string" ? call.name : "";
      if (name === "") continue;
      tools.add(name);
      const args = argsOf(call?.arguments);
      const op = classifyTool(name);
      switch (op) {
        case "read":
        case "edit":
        case "write":
        case "undo":
          for (const path of pathsInArguments(args)) touch(path, op);
          break;
        case "patch":
          for (const [path, patchOp] of patchOps(str(args.input))) touch(path, patchOp);
          break;
        case "search": {
          const pattern = str(args.pattern) || str(args.pat);
          if (pattern === "") break;
          const where = str(args.path);
          const glob = str(args.glob);
          searches.push(
            `${name} "${clip(pattern, MAX_SUMMARY_COMMAND_CHARS)}"${where !== "" ? ` in ${where}` : ""}${glob !== "" && name !== "glob" ? ` (${glob})` : ""}`,
          );
          break;
        }
        case "shell": {
          // shell_session `write` feeds stdin; only a started command is a command run.
          const command = name === "shell_session" && str(args.mode) !== "start" ? "" : str(args.command);
          if (command !== "") commands.push(clip(command, MAX_SUMMARY_COMMAND_CHARS));
          break;
        }
        case "todo": {
          const action = str(args.action);
          const text = str(args.text);
          if (action === "add" && text !== "") todoAdded.push(clip(text, 60));
          else if (action === "done" && text !== "") todoDone.push(clip(text, 60));
          break;
        }
        default:
          for (const path of pathsInArguments(args)) touch(path, name);
      }
    }
  }
  return { tools: [...tools], files, commands, searches, todoAdded, todoDone };
}

function quotedList(items: readonly string[], max: number): string {
  const { shown, omitted } = newest(items, max);
  return shown.map((item) => `"${item}"`).join(", ") + (omitted > 0 ? ` (+${omitted} earlier)` : "");
}

/**
 * Derive the pinned block from the transcript. Pure, synchronous and total:
 * malformed rows are skipped rather than throwing, because this runs on the
 * dispatch path where a throw would cost the user their turn.
 */
export function pinnedConstraintsFrom(messages: readonly ChatMsg[]): PinnedConstraints {
  const list = Array.isArray(messages) ? messages : [];
  let taskStatement: string | null = null;
  let taskStatementTruncated = false;
  const seen = new Set<string>();
  const constraints: string[] = [];
  let constraintsDropped = 0;
  let scannedMessages = 0;

  for (const message of list) {
    if (message === null || typeof message !== "object") continue;
    scannedMessages += 1;
    const content = textFromChatContent(message.content);
    if (content.trim() === "") continue;

    const isStatementMessage = taskStatement === null && message.role === "user";
    if (isStatementMessage) {
      const trimmed = content.trim();
      if (trimmed.length > MAX_TASK_STATEMENT_CHARS) {
        taskStatement = `${trimmed.slice(0, MAX_TASK_STATEMENT_CHARS)} [truncated at ${MAX_TASK_STATEMENT_CHARS} chars]`;
        taskStatementTruncated = true;
      } else {
        taskStatement = trimmed;
      }
    }

    if (message.role !== "user" && message.role !== "system") continue;
    for (const line of constraintLines(content)) {
      const key = line.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      // The statement itself is pinned verbatim on the system rail (loop.ts
      // `pinnedTaskStatement`), where no history transformation reaches it. So a
      // constraint-shaped line inside the statement MUST become a bullet here:
      // suppressing it (the pre-split rule) would delete the task's own
      // constraints from the provider view, since this block no longer carries
      // the statement. The rail is a second copy, not a replacement for the list.
      if (constraints.length >= MAX_CONSTRAINT_LINES) {
        constraintsDropped += 1;
        continue;
      }
      constraints.push(line);
    }
  }

  return { taskStatement, taskStatementTruncated, constraints, constraintsDropped, scannedMessages };
}

/** Render the block that is prepended to the window. Stable, deterministic text. */
export function renderPinnedBlock(pinned: PinnedConstraints): string {
  const lines = [PINNED_HEADING, ""];
  // One copy, not two: the statement is pinned verbatim on the system rail
  // (loop.ts `pinnedTaskStatement`), out of reach of any history rewriting. This
  // block keeps the constraint bullets and the elision report.
  if (pinned.taskStatement !== null) {
    lines.push("Original task statement: pinned verbatim on the system rail.", "");
  } else {
    lines.push("Original task statement: not present in the visible transcript.", "");
  }
  if (pinned.constraints.length > 0) {
    lines.push("Explicit constraints stated in the transcript:");
    for (const constraint of pinned.constraints) lines.push(`- ${constraint}`);
    if (pinned.constraintsDropped > 0) {
      lines.push(`- (${pinned.constraintsDropped} further constraint line(s) omitted at the ${MAX_CONSTRAINT_LINES}-line cap)`);
    }
  } else {
    lines.push("Explicit constraints: none detected in user or system turns.");
  }
  return lines.join("\n");
}

/** Tokens in a set of messages, using the loop's own accounting. */
export function tokensIn(messages: readonly ChatMsg[]): number {
  let total = 0;
  for (const message of messages) {
    total += FRAMING_CHARGE_TOKENS + estimateTokens(textFromChatContent(message?.content));
    for (const call of message?.toolCalls ?? []) total += estimateTokens(typeof call?.arguments === "string" ? call.arguments : "");
  }
  return total;
}

/**
 * The labelled summary of what left the window: role counts, first and last
 * request, and what the elided tool calls DID (each file's last op, commands
 * run, searches, todo changes). Derived only from the elided rows' tool-call
 * arguments, so it is a pure function of (elided, total, limit), and it never
 * exceeds MAX_SUMMARY_CHARS. Tool results are not parsed: a failed call is
 * reported as attempted, since result text carries no reliable error marker.
 */
/** Mask secret-like values in a command line before it reaches the summary. */
export function maskSecrets(text: string): string {
  return text
    // JSON-quoted secret values (ruling **1268**): the key regex below cannot
    // cross the closing quote before `:`, so JSON dumps leaked verbatim.
    .replace(
      /"([^"\s]*(?:token|secret|password|passwd|pwd|api[-_]?key|apikey|credential|authorization|access[-_]?key|private[-_]?key)[^"\s]*)"\s*:\s*"[^"]*"/gi,
      '"$1":"***"',
    )
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1***@")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 ***")
    .replace(/\b(sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, "$1-***")
    .replace(/\b(gh[pousr]_|xox[abprs]-|AKIA)[A-Za-z0-9_-]{8,}/g, "$1***")
    // AWS secret access keys are 40 base64 characters and have no fixed prefix.
    .replace(/\b[A-Za-z0-9/+=]{40}\b/g, "***")
    .replace(/\bnvapi-[A-Za-z0-9_-]{8,}/g, "nvapi-***")
    .replace(/\bAIza[A-Za-z0-9_-]{10,}/g, "AIza***")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "***")
    .replace(/((?:token|key|secret|password|passwd|pwd|apikey|api_key|api-key|auth)[A-Za-z0-9_-]*\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s"']+)/gi, "$1***");
}

export function summariseElided(elided: readonly ChatMsg[], total: number, limit: number): string {
  const byRole = countByRole(elided);
  const firstUser = elided.find((message) => message?.role === "user" && textFromChatContent(message.content).trim() !== "");
  let lastUser: ChatMsg | undefined;
  for (let i = elided.length - 1; i >= 0; i -= 1) {
    const message = elided[i];
    if (message?.role === "user" && textFromChatContent(message.content).trim() !== "") {
      lastUser = message;
      break;
    }
  }

  const activity = elidedActivity(elided);

  const head = [
    SUMMARY_HEADING,
    "",
    `${elided.length} of ${total} messages left the ${limit}-message window (~${tokensIn(elided)} tokens).`,
    `- roles elided: ${formatByRole(byRole) || "none"}`,
  ];
  // Body lines are optional detail: each section is omitted when empty, and the
  // whole block is cut at MAX_SUMMARY_CHARS line by line (never mid-line).
  const body: string[] = [];
  if (firstUser) body.push(`- first elided request: "${echo(stripContextFragments(textFromChatContent(firstUser.content)))}"`);
  if (lastUser && lastUser !== firstUser) body.push(`- last elided request: "${echo(stripContextFragments(textFromChatContent(lastUser.content)))}"`);
  if (activity.tools.length > 0) body.push(`- tools called in the elided turns: ${activity.tools.join(", ")}`);
  if (activity.files.size > 0) {
    const { shown, omitted } = newest([...activity.files], MAX_SUMMARY_FILES);
    body.push(
      `- files touched (last op, oldest first): ${shown.map(([path, op]) => `${clipPath(path)} (${op})`).join(", ")}` +
        (omitted > 0 ? ` (+${omitted} earlier)` : ""),
    );
  }
  if (activity.commands.length > 0) {
    const { shown, omitted } = newest(activity.commands, MAX_SUMMARY_COMMANDS);
    body.push(`- commands run (oldest first${omitted > 0 ? `, ${omitted} earlier omitted` : ""}):`);
    for (const command of shown) body.push(`  - \`${maskSecrets(command)}\``);
  }
  if (activity.searches.length > 0) {
    const { shown, omitted } = newest(activity.searches, MAX_SUMMARY_SEARCHES);
    body.push(`- searches: ${shown.join("; ")}${omitted > 0 ? ` (+${omitted} earlier)` : ""}`);
  }
  if (activity.todoAdded.length > 0 || activity.todoDone.length > 0) {
    const parts: string[] = [];
    if (activity.todoAdded.length > 0) parts.push(`added ${activity.todoAdded.length}: ${quotedList(activity.todoAdded, MAX_SUMMARY_TODO_ITEMS)}`);
    if (activity.todoDone.length > 0) parts.push(`done ${activity.todoDone.length}: ${quotedList(activity.todoDone, MAX_SUMMARY_TODO_ITEMS)}`);
    body.push(`- todo changes: ${parts.join("; ")}`);
  }
  const footer = "- the full transcript is unchanged in the session store; this block is a view, not a deletion.";
  const cutNote = `- (further summary lines omitted at the ${MAX_SUMMARY_CHARS}-char cap)`;

  const lines = [...head];
  let size = head.join("\n").length + 1 + footer.length;
  for (let i = 0; i < body.length; i += 1) {
    const line = body[i] as string;
    const reserve = i < body.length - 1 ? 1 + cutNote.length : 0;
    if (size + 1 + line.length + reserve > MAX_SUMMARY_CHARS) {
      lines.push(cutNote);
      break;
    }
    lines.push(line);
    size += 1 + line.length;
  }
  lines.push(footer);
  return lines.join("\n");
}

export interface CompactionOptions {
  /** Messages the provider view may hold, the loop's HISTORY_LIMIT. */
  limit: number;
  /** When set, compaction swaps in a held elision summary when the prefix matches. */
  holdBuffer?: CompactionHoldBuffer;
  /**
   * Optional elided-prefix summariser (ruling 689: LLM semantic compaction).
   * Hold-then-swap still wins when the held key matches; otherwise this runs
   * instead of `summariseElided`.
   */
  elidedSummariser?: ElidedSummariser;
  /** Optional session id to mint a monotonic CompactionGeneration (V-4). */
  sessionId?: string;
  /** Previous generation for monotonic increment when `sessionId` is provided. */
  previousGeneration?: CompactionGeneration;
  /** Optional 5-rung progressive transcript ladder index (V-9; 0=full..4=omitted). */
  rungIndex?: number;
  /**
   * Optional epoch/chunk size for prompt-cache-stable compaction. When > 1,
   * elision advances in discrete `chunkSize` steps rather than sliding by 1
   * message every turn, preserving the compacted prefix across turns.
   */
  chunkSize?: number;
}

function computeCompactionWindow(list: ChatMsg[], limit: number, chunkSize?: number): ChatMsg[] {
  const cs = typeof chunkSize === "number" && Number.isFinite(chunkSize) && chunkSize > 1 ? Math.floor(chunkSize) : 1;
  if (cs > 1) {
    const overflow = list.length - limit;
    const rawCut = Math.ceil(overflow / cs) * cs;
    const rawStart = Math.min(rawCut, Math.max(0, list.length - 1));
    const startIdx = closedPrefixIndex(list, rawStart);
    const chunked = list.slice(startIdx);
    while (chunked.length > 0 && chunked[0]?.role !== "user") chunked.shift();
    if (chunked.length > 0) return chunked;
  }
  const rawStart = Math.max(0, list.length - limit);
  const startIdx = closedPrefixIndex(list, rawStart);
  const window = list.slice(startIdx);
  while (window.length > 0 && window[0]?.role !== "user") window.shift();
  return window;
}

/** The one line the UI shows. Kept under ~250 chars so a notice stays a notice. */
export function renderCompactionNotice(result: CompactionResult): string {
  if (!result.compacted) return "";
  const pinnedCount = result.pinned?.constraints.length ?? 0;
  const taskLine = result.pinned?.taskStatement ? "the task statement pinned on the system rail" : "no task statement found";
  const total = result.dropped + result.kept;
  return (
    `compaction: ${result.dropped} of ${total} message(s) elided (~${result.elidedTokens} tokens; ${formatByRole(result.droppedByRole)}), ` +
    `window kept at ${result.kept} — ${taskLine} and ${pinnedCount} constraint line(s) pinned; the transcript is unchanged`
  );
}

/** Elided prefix that `compactHistory` would summarise, or null when under the limit. */
export function elidedPrefixForCompaction(messages: ChatMsg[], limit: number, chunkSize?: number): readonly ChatMsg[] | null {
  const list = Array.isArray(messages) ? messages : [];
  const lim = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 1;
  if (list.length <= lim) return null;
  const window = computeCompactionWindow(list, lim, chunkSize);
  if (window.length === 0) return null;
  const elided = list.slice(0, list.length - window.length);
  return elided.length > 0 ? elided : null;
}

function unchanged(messages: ChatMsg[]): CompactionResult {
  return {
    history: messages,
    compacted: false,
    dropped: 0,
    kept: messages.length,
    elidedTokens: 0,
    droppedByRole: {},
    pinned: null,
    summary: "",
    notice: "",
    holdSwap: false,
  };
}

/**
 * Compact the provider view: elide a prefix, keep a window that starts at a user
 * turn, and merge a labelled pinned+summary block into that first user message.
 *
 * Nothing is mutated: the surviving first turn is copied before its content is
 * rewritten, so a caller holding the store's array sees it unchanged.
 */
export function compactHistory(messages: ChatMsg[], options: CompactionOptions): CompactionResult {
  const list = Array.isArray(messages) ? messages : [];
  const limit = Number.isFinite(options?.limit) && (options?.limit ?? 0) >= 1 ? Math.floor(options.limit) : 1;

  // V-4 / V-9: opt-in progressive transcript ladder with generation identity.
  if (options?.rungIndex !== undefined && options.rungIndex > 0 && list.length > 0) {
    const pinned = pinnedConstraintsFrom(list);
    const sid = options.sessionId?.trim() || "session";
    const digest = sha256Hex(list.map((m) => `${m.role}:${textFromChatContent(m.content).length}`).join("|")).slice(0, 16);
    const generation = nextGeneration(options.previousGeneration, sid, digest);
    const view = progressiveTranscriptView(list, options.rungIndex, pinned.constraints, generation);
    const result: CompactionResult = {
      history: view.messages,
      compacted: view.dropped > 0 || view.rung !== "full",
      dropped: view.dropped,
      kept: view.messages.length,
      elidedTokens: Math.max(0, tokensIn(list) - tokensIn(view.messages)),
      droppedByRole: {},
      pinned,
      summary: `ladder rung ${view.rung} (generation ${generation.generation})`,
      notice: "",
      holdSwap: false,
      generation,
      rung: view.rung,
    };
    result.notice = renderCompactionNotice(result);
    return result;
  }

  if (list.length <= limit) return unchanged(list);

  // Mirrors trimHistory's contract: the window starts at a user turn so the
  // replay cannot open on an orphan tool result or a dangling assistant call.
  const window = computeCompactionWindow(list, limit, options?.chunkSize);
  if (window.length === 0) return unchanged(list);

  const elided = list.slice(0, list.length - window.length);
  if (elided.length === 0) return unchanged(list);

  const pinned = pinnedConstraintsFrom(list);
  const prunedElided = pruneToolResultsForCompaction(elided);
  const fallback = options.elidedSummariser ?? summariseElided;
  const { summary, holdSwap } = summariseElidedWithHold(prunedElided, list.length, limit, options.holdBuffer, fallback);
  const first = window[0] as ChatMsg;
  // Preserve any marked <context-fragment> envelopes from elided messages across compaction.
  const preservedFragments: string[] = [];
  const seenFragmentRoles = new Set<string>();
  for (const msg of elided) {
    const content = textFromChatContent(msg.content);
    for (const frag of parseContextFragments(content)) {
      const key = `${frag.role}\0${frag.body}`;
      if (seenFragmentRoles.has(key)) continue;
      seenFragmentRoles.add(key);
      preservedFragments.push(frag.raw);
    }
  }
  const fragmentsBlock =
    preservedFragments.length > 0 ? `${preservedFragments.join("\n")}${COMPACTION_SEPARATOR}` : "";
  // Merge rather than prepend: one user turn, so user/assistant alternation is
  // preserved and the pinned block is the first thing every request carries.
  const prefix = `${renderPinnedBlock(pinned)}${COMPACTION_SEPARATOR}${summary}${COMPACTION_SEPARATOR}${fragmentsBlock}`;
  const merged: ChatMsg = {
    ...first,
    content: Array.isArray(first.content)
      ? [{ type: "text", text: prefix }, ...first.content]
      : `${prefix}${first.content ?? ""}`,
  };
  const history = [merged, ...window.slice(1)];

  const generation =
    options?.sessionId !== undefined && options.sessionId.trim() !== ""
      ? nextGeneration(
          options.previousGeneration,
          options.sessionId,
          sha256Hex(history.map((m) => `${m.role}:${textFromChatContent(m.content).length}`).join("|")).slice(0, 16),
        )
      : undefined;

  const result: CompactionResult = {
    history,
    compacted: true,
    dropped: elided.length,
    kept: history.length,
    elidedTokens: tokensIn(prunedElided),
    droppedByRole: countByRole(elided),
    pinned,
    summary,
    notice: "",
    holdSwap,
    ...(generation !== undefined ? { generation } : {}),
  };
  result.notice = renderCompactionNotice(result);
  return result;
}

/* ------------------ post-compact re-injection budgets ------------------ */

export const POST_COMPACT_MAX_FILES = 5;
export const POST_COMPACT_MAX_FILE_TOKENS = 5_000;
export const POST_COMPACT_MAX_FILES_TOTAL_TOKENS = 50_000;
export const POST_COMPACT_MAX_SKILL_TOKENS = 5_000;
export const POST_COMPACT_MAX_SKILLS_TOTAL_TOKENS = 25_000;
export const POST_COMPACT_TRUNCATION_MARKER = "\n[...truncated to fit post-compact budget]";

export interface PostCompactFileEntry {
  path: string;
  content: string;
  /** Optional recency timestamp (ms); higher = more recent. */
  lastAccessedAt?: number;
}

export interface PostCompactSkillEntry {
  name: string;
  content: string;
  /** Optional recency timestamp (ms); higher = more recent. */
  lastUsedAt?: number;
}

export interface PostCompactMcpDelta {
  added?: readonly string[];
  removed?: readonly string[];
  activeServers?: readonly string[];
}

export interface PostCompactPlanMode {
  active: boolean;
  planPath?: string;
  reminder?: string;
}

export interface PostCompactReinjectionOptions {
  /** Candidate files to re-inject after compaction. */
  files?: readonly PostCompactFileEntry[];
  /** File paths already present in the preserved tail, which will be skipped. */
  preservedTailFiles?: ReadonlySet<string> | readonly string[];
  /** Optional preserved tail messages; paths touched by their tool calls are also skipped. */
  preservedTailMessages?: readonly ChatMsg[];
  /** Candidate skills to re-inject (most-recent-first). */
  skills?: readonly PostCompactSkillEntry[];
  /** Plan-mode reminder configuration. */
  planMode?: boolean | PostCompactPlanMode;
  /** Deferred tools to re-announce after compaction. */
  deferredTools?: readonly string[];
  /** MCP delta to re-announce after compaction. */
  mcpDelta?: PostCompactMcpDelta;
  /** Optional overrides (clamped to hard ceilings). */
  maxFiles?: number;
  maxFileTokens?: number;
  maxFilesTotalTokens?: number;
  maxSkillTokens?: number;
  maxSkillsTotalTokens?: number;
}

export interface PostCompactReinjectionResult {
  text: string;
  sections: {
    files: string;
    skills: string;
    planMode: string;
    toolsDelta: string;
  };
  includedFiles: string[];
  skippedTailFiles: string[];
  truncatedFiles: string[];
  includedSkills: string[];
  truncatedSkills: string[];
  omittedSkills: string[];
  tokensUsed: {
    files: number;
    skills: number;
    total: number;
  };
}

function normalizeTailPath(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
}

function truncateToTokenBudget(
  content: string,
  maxTokens: number,
  marker: string = POST_COMPACT_TRUNCATION_MARKER,
): { text: string; truncated: boolean; tokens: number } {
  const cap = Math.max(0, Math.floor(maxTokens));
  const currentTokens = estimateTokens(content);
  if (currentTokens <= cap) {
    return { text: content, truncated: false, tokens: currentTokens };
  }
  if (cap <= 0) {
    return { text: "", truncated: true, tokens: 0 };
  }
  const maxBytes = cap * 4;
  const markerBytes = Buffer.byteLength(marker, "utf8");
  if (maxBytes <= markerBytes) {
    const sliced = Buffer.from(marker, "utf8").subarray(0, maxBytes).toString("utf8").replace(/\uFFFD+$/, "");
    return { text: sliced, truncated: true, tokens: estimateTokens(sliced) };
  }
  const keepBytes = maxBytes - markerBytes;
  const sliced = Buffer.from(content, "utf8").subarray(0, keepBytes).toString("utf8").replace(/\uFFFD+$/, "");
  const text = `${sliced}${marker}`;
  return { text, truncated: true, tokens: estimateTokens(text) };
}

function collectPreservedTailPaths(opts: PostCompactReinjectionOptions): Set<string> {
  const set = new Set<string>();
  if (opts.preservedTailFiles !== undefined) {
    for (const p of opts.preservedTailFiles) {
      if (typeof p === "string" && p.trim() !== "") set.add(normalizeTailPath(p));
    }
  }
  if (Array.isArray(opts.preservedTailMessages) && opts.preservedTailMessages.length > 0) {
    const tailActivity = elidedActivity(opts.preservedTailMessages);
    for (const p of tailActivity.files.keys()) {
      set.add(normalizeTailPath(p));
    }
  }
  return set;
}

function clampBudget(override: number | undefined, hardMax: number): number {
  if (typeof override !== "number" || !Number.isFinite(override) || override < 0) return hardMax;
  return Math.min(hardMax, Math.floor(override));
}

/**
 * Build the post-compaction re-injection block enforcing hard token budgets:
 *  - Files: max 5 files x 5,000 tokens each, 50,000 tokens total, skipping files
 *    already present in the preserved tail.
 *  - Skills: 5,000 tokens each / 25,000 tokens total, most-recent-first with
 *    explicit truncation markers.
 *  - Plan-mode reminder when plan mode is active.
 *  - Deferred-tools and MCP delta re-announcement.
 */
export function buildPostCompactReinjection(
  opts: PostCompactReinjectionOptions = {},
): PostCompactReinjectionResult {
  const maxFiles = clampBudget(opts.maxFiles, POST_COMPACT_MAX_FILES);
  const maxFileTokens = clampBudget(opts.maxFileTokens, POST_COMPACT_MAX_FILE_TOKENS);
  const maxFilesTotalTokens = clampBudget(opts.maxFilesTotalTokens, POST_COMPACT_MAX_FILES_TOTAL_TOKENS);
  const maxSkillTokens = clampBudget(opts.maxSkillTokens, POST_COMPACT_MAX_SKILL_TOKENS);
  const maxSkillsTotalTokens = clampBudget(opts.maxSkillsTotalTokens, POST_COMPACT_MAX_SKILLS_TOTAL_TOKENS);

  const tailPaths = collectPreservedTailPaths(opts);

  // 1. Files (max 5 files x 5,000 tokens, 50,000 total, skipping preserved tail)
  const rawFiles = Array.isArray(opts.files) ? [...opts.files] : [];
  const hasFileTimestamps = rawFiles.some((f) => typeof f.lastAccessedAt === "number");
  if (hasFileTimestamps) {
    rawFiles.sort((a, b) => (b.lastAccessedAt ?? -Infinity) - (a.lastAccessedAt ?? -Infinity));
  }

  const includedFiles: string[] = [];
  const skippedTailFiles: string[] = [];
  const truncatedFiles: string[] = [];
  const seenFileKeys = new Set<string>();
  const fileBlocks: string[] = [];
  let filesTokensUsed = 0;

  for (const entry of rawFiles) {
    if (!entry || typeof entry.path !== "string" || entry.path.trim() === "") continue;
    const norm = normalizeTailPath(entry.path);
    if (seenFileKeys.has(norm)) continue;
    seenFileKeys.add(norm);

    if (tailPaths.has(norm)) {
      skippedTailFiles.push(entry.path);
      continue;
    }
    if (includedFiles.length >= maxFiles) continue;

    const remainingTotal = maxFilesTotalTokens - filesTokensUsed;
    if (remainingTotal <= 0) break;

    const budget = Math.min(maxFileTokens, remainingTotal);
    const fitted = truncateToTokenBudget(entry.content ?? "", budget);
    includedFiles.push(entry.path);
    if (fitted.truncated) truncatedFiles.push(entry.path);
    filesTokensUsed += fitted.tokens;
    fileBlocks.push(`### File: ${entry.path}\n${fitted.text}`);
  }

  const filesSection =
    fileBlocks.length > 0
      ? formatContextFragment("compaction", "files", fileBlocks.join("\n\n"))
      : "";

  // 2. Skills (5,000 each / 25,000 total, most-recent-first with truncation marker)
  const rawSkills = Array.isArray(opts.skills) ? [...opts.skills] : [];
  const hasSkillTimestamps = rawSkills.some((s) => typeof s.lastUsedAt === "number");
  if (hasSkillTimestamps) {
    rawSkills.sort((a, b) => (b.lastUsedAt ?? -Infinity) - (a.lastUsedAt ?? -Infinity));
  }

  const includedSkills: string[] = [];
  const truncatedSkills: string[] = [];
  const omittedSkills: string[] = [];
  const seenSkillNames = new Set<string>();
  const skillBlocks: string[] = [];
  let skillsTokensUsed = 0;
  const markerMinTokens = estimateTokens(POST_COMPACT_TRUNCATION_MARKER) + 1;

  for (const entry of rawSkills) {
    if (!entry || typeof entry.name !== "string" || entry.name.trim() === "") continue;
    const key = entry.name.trim().toLowerCase();
    if (seenSkillNames.has(key)) continue;
    seenSkillNames.add(key);

    const remainingTotal = maxSkillsTotalTokens - skillsTokensUsed;
    const rawTokens = estimateTokens(entry.content ?? "");
    if (remainingTotal <= 0 || (rawTokens > remainingTotal && remainingTotal < markerMinTokens)) {
      omittedSkills.push(entry.name);
      continue;
    }

    const budget = Math.min(maxSkillTokens, remainingTotal);
    const fitted = truncateToTokenBudget(entry.content ?? "", budget);
    includedSkills.push(entry.name);
    if (fitted.truncated) truncatedSkills.push(entry.name);
    skillsTokensUsed += fitted.tokens;
    skillBlocks.push(`### Skill: ${entry.name}\n${fitted.text}`);
  }

  const skillsSection =
    skillBlocks.length > 0
      ? formatContextFragment("compaction", "skills", skillBlocks.join("\n\n"))
      : "";

  // 3. Plan-mode reminder
  let planModeSection = "";
  const planActive =
    opts.planMode === true || (typeof opts.planMode === "object" && opts.planMode !== null && opts.planMode.active);
  if (planActive) {
    const planObj = typeof opts.planMode === "object" && opts.planMode !== null ? opts.planMode : undefined;
    const reminderLines: string[] = [
      planObj?.reminder?.trim() ||
        "Plan mode is currently ACTIVE. Do not make mutating edits until the plan is approved.",
    ];
    if (planObj?.planPath && planObj.planPath.trim() !== "") {
      reminderLines.push(`Active plan file: ${planObj.planPath.trim()}`);
    }
    planModeSection = formatContextFragment("compaction", "plan-mode", reminderLines.join("\n"));
  }

  // 4. Deferred-tools / MCP delta re-announcement
  const deltaLines: string[] = [];
  const deferredTools = (opts.deferredTools ?? []).filter((t) => typeof t === "string" && t.trim() !== "");
  if (deferredTools.length > 0) {
    deltaLines.push(`Deferred tools available to load: ${deferredTools.join(", ")}`);
  }
  const mcp = opts.mcpDelta;
  if (mcp) {
    const added = (mcp.added ?? []).filter((x) => typeof x === "string" && x.trim() !== "");
    const removed = (mcp.removed ?? []).filter((x) => typeof x === "string" && x.trim() !== "");
    const active = (mcp.activeServers ?? []).filter((x) => typeof x === "string" && x.trim() !== "");
    if (added.length > 0) deltaLines.push(`MCP added: ${added.join(", ")}`);
    if (removed.length > 0) deltaLines.push(`MCP removed: ${removed.join(", ")}`);
    if (active.length > 0) deltaLines.push(`MCP active servers: ${active.join(", ")}`);
  }
  const toolsDeltaSection =
    deltaLines.length > 0
      ? formatContextFragment("compaction", "tools-delta", deltaLines.join("\n"))
      : "";

  const text = [filesSection, skillsSection, planModeSection, toolsDeltaSection]
    .filter((s) => s !== "")
    .join("\n\n");

  return {
    text,
    sections: {
      files: filesSection,
      skills: skillsSection,
      planMode: planModeSection,
      toolsDelta: toolsDeltaSection,
    },
    includedFiles,
    skippedTailFiles,
    truncatedFiles,
    includedSkills,
    truncatedSkills,
    omittedSkills,
    tokensUsed: {
      files: filesTokensUsed,
      skills: skillsTokensUsed,
      total: estimateTokens(text),
    },
  };
}
