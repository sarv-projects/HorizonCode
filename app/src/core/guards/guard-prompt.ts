/**
 * guard-prompt.ts — one prompt template per failure class (internal design spec C-10 reduced).
 *
 * Templates are inlined (and kept in sync with `app/src/core/prompts/guards/*.md`)
 * so compiled `bun build --compile` binaries never hit ENOENT on `/$bunfs/...`.
 * Each soft nudge is wrapped in `<system-interrupt reason="…">`.
 */

export type GuardPromptId =
  | "tool-call-loop"
  | "action-stationarity"
  | "consecutive-mistakes"
  | "format-errors"
  | "context-overflow"
  | "thinking-loop"
  | "repeated-tool-error"
  | "budget-exhaustion"
  | "empty-response";

const PROMPT_BODIES: Record<GuardPromptId, string> = {
  "tool-call-loop":
    "You repeated the same tool step {count} times (`{tool}`). Try a different approach: broaden search, change arguments, or explain what you are stuck on before calling the same tool again.",
  "action-stationarity":
    "The last {count} tool steps repeated the same calls and returned the same results for `{tool}` (a true-noop loop). Change your approach: different paths, broader search, or explain what you are stuck on before repeating the same action.",
  "consecutive-mistakes":
    "The run has recorded {count} consecutive mistake(s) (limit {max}). The next failure will stop the run with state preserved. Change approach: fix the underlying error, use a different tool, or ask for clarification — do not repeat the same failing call.",
  "format-errors":
    "Your previous tool call(s) had invalid JSON arguments ({count}/{max} consecutive format errors). Reissue them with valid JSON only — do not invent new tool names or drop required fields.",
  "context-overflow":
    "Provider context window exceeded; one emergency compaction already ran for this turn. Continue from the retained recent tail and pinned task — do not re-request elided history verbatim. Prefer the smallest next tool call or a final answer; if details are missing, ask narrowly instead of dumping large reads.",
  "thinking-loop":
    "Loop guard interrupted prior turn: near-identical reasoning or response repeated without progress. Re-sampling the same context repeated the loop; corrective notice, not prompt injection.\n\nRepeating the same plan, summary, or intention loops again. Break pattern now:\n- STOP narrating intended actions. Issue one concrete normal-format tool call: smallest real next step.\n- Stuck deciding between options → pick the most boring viable one; act; do not deliberate further.\n- Task genuinely complete → emit final answer, not more reasoning.\n\nDo something different from looped content. Act, don't re-plan.",
  "repeated-tool-error":
    "The last {count} tool step(s) returned errors (failure-handling limit {max}). Repeating the same failing call will not recover state. Stop and change approach: read the error, fix the underlying cause (path, arguments, permissions), switch to a different tool, or ask the user a narrow clarifying question. Do not retry the identical failing call unchanged.",
  "budget-exhaustion":
    "The run's budget is nearly exhausted ({remaining}). The loop will stop at a clean boundary when it is gone; state is preserved. Wrap up now: prefer the smallest next tool call, report what is done and what remains, and emit a final answer instead of starting new exploratory work.",
  "empty-response":
    "Loop guard interrupted prior turn: the model returned an empty response — no text, no thinking and no tool call — so the run made no progress ({count}/{max} empty responses).\n\nAn empty turn cannot advance the task. Break the stall now:\n- Do something concrete: issue ONE normal-format tool call that is the smallest real next step (read a file, list a directory, run a check).\n- Or, if the task is genuinely complete, emit a short final answer instead of an empty message.\n- Do not answer with nothing and do not repeat the empty response.\n\nAct or answer — an empty response is not progress.",
};

export function wrapSystemInterrupt(reason: string, body: string): string {
  const trimmed = body.trim();
  if (trimmed === "") return "";
  return `<system-interrupt reason="${reason}">\n${trimmed}\n</system-interrupt>`;
}

/** Load an embedded guard prompt template (safe in both source and compiled binaries). */
export function loadGuardPrompt(id: GuardPromptId): string {
  return PROMPT_BODIES[id];
}

/**
 * Build the loop-detection soft nudge: template + dynamic detail, system-interrupt wrapped.
 */
export function loopDetectionInterruptNudge(toolLabel: string, count: number): string {
  const template = loadGuardPrompt("tool-call-loop");
  const body = template.replaceAll("{tool}", toolLabel).replaceAll("{count}", String(count));
  return wrapSystemInterrupt("tool_call_loop", body);
}

export function actionStationarityInterruptNudge(toolLabel: string, count: number): string {
  const template = loadGuardPrompt("action-stationarity");
  const body = template.replaceAll("{tool}", toolLabel).replaceAll("{count}", String(count));
  return wrapSystemInterrupt("action_stationarity", body);
}

export function consecutiveMistakesInterruptNudge(count: number, max: number): string {
  const template = loadGuardPrompt("consecutive-mistakes");
  const body = template.replaceAll("{count}", String(count)).replaceAll("{max}", String(max));
  return wrapSystemInterrupt("consecutive_mistakes", body);
}

export function formatErrorsInterruptNudge(count: number, max: number): string {
  const template = loadGuardPrompt("format-errors");
  const body = template.replaceAll("{count}", String(count)).replaceAll("{max}", String(max));
  return wrapSystemInterrupt("format_errors", body);
}

/** Soft nudge after CONTEXT_WINDOW_EXCEEDED emergency compaction (C-10). */
export function contextOverflowInterruptNudge(): string {
  const body = loadGuardPrompt("context-overflow");
  return wrapSystemInterrupt("context_overflow", body);
}

/** Soft nudge after a repeated thinking / no-tool stall (C-10). */
export function thinkingLoopInterruptNudge(): string {
  const body = loadGuardPrompt("thinking-loop");
  return wrapSystemInterrupt("thinking_loop", body);
}

/** Soft nudge after repeated tool-call failures (C-10 / ruling 491). */
export function repeatedToolErrorInterruptNudge(count: number, max: number): string {
  const template = loadGuardPrompt("repeated-tool-error");
  const body = template.replaceAll("{count}", String(count)).replaceAll("{max}", String(max));
  return wrapSystemInterrupt("repeated_tool_error", body);
}

/** Soft nudge when the run budget is nearly exhausted (C-10 / ruling 491). */
export function budgetExhaustionInterruptNudge(remaining: string): string {
  const template = loadGuardPrompt("budget-exhaustion");
  const body = template.replaceAll("{remaining}", remaining);
  return wrapSystemInterrupt("budget_exhaustion", body);
}

/** Soft nudge after consecutive empty provider responses (C-10 residual). */
export function emptyResponseInterruptNudge(count: number, max: number): string {
  const template = loadGuardPrompt("empty-response");
  const body = template.replaceAll("{count}", String(count)).replaceAll("{max}", String(max));
  return wrapSystemInterrupt("empty_response", body);
}
