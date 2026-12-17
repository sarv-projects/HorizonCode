/**
 * Single-key approval prompt context (rich TTY): initial card + optional live refresh
 * and optional 3-stage state transitions (`permission` -> `always_confirm` / `reject_steer`).
 */

import type { ApprovalStage, ApprovalStageState } from "./approval-card";
import { terminalWidth, visibleWidth } from "./style";

export type ApprovalKeyPromptObject = {
  lines: readonly string[];
  screenRows?: number;
  onTick?: () => readonly string[];
  /** Optional active stage for 3-stage approval prompts. */
  stage?: ApprovalStage;
  /** Optional renderer callback when a 3-stage prompt transitions stages or updates steering input. */
  renderStage?: (state: ApprovalStageState) => readonly string[];
};

export type ApprovalKeyPrompt = readonly string[] | ApprovalKeyPromptObject;

export const APPROVAL_GRANT_TICK_MS = 1000;

/**
 * Compute visual screen rows occupied by an approval card, accounting for
 * soft-wrapping on narrow terminals (`Math.max(1, Math.ceil(visibleWidth(line) / cols))`).
 * Accepts either a line array (preferred) or a legacy line count.
 */
export function approvalCardScreenRows(
  linesOrCount: number | readonly string[],
  cols: number = terminalWidth(),
): number {
  if (typeof linesOrCount === "number") {
    return Math.max(1, linesOrCount) + 1;
  }
  if (linesOrCount.length === 0) return 1;
  const width = Math.max(1, Math.floor(cols));
  let visualRows = 0;
  for (const line of linesOrCount) {
    visualRows += Math.max(1, Math.ceil(visibleWidth(line) / width));
  }
  return Math.max(1, visualRows) + 1;
}

export function isApprovalKeyPromptObject(
  prompt: ApprovalKeyPrompt,
): prompt is ApprovalKeyPromptObject {
  return !Array.isArray(prompt);
}

export function normalizeApprovalKeyPrompt(
  prompt: ApprovalKeyPrompt,
  cols: number = terminalWidth(),
): {
  lines: string[];
  screenRows: number;
  onTick?: () => string[];
  stage?: ApprovalStage;
  renderStage?: (state: ApprovalStageState) => string[];
} {
  if (Array.isArray(prompt)) {
    const lines = [...prompt];
    return { lines, screenRows: approvalCardScreenRows(lines, cols) };
  }
  const obj = prompt as ApprovalKeyPromptObject;
  const lines = [...obj.lines];
  const screenRows = obj.screenRows ?? approvalCardScreenRows(lines, cols);
  const tick = obj.onTick;
  const onTick = tick ? () => [...tick()] : undefined;
  const render = obj.renderStage;
  const renderStage = render ? (state: ApprovalStageState) => [...render(state)] : undefined;
  return { lines, screenRows, onTick, stage: obj.stage, renderStage };
}

/**
 * Erase `screenRows` above the cursor and rewrite the approval card block
 * atomically inside DEC Mode 2026 synchronized output + cursor hide/show.
 */
export function refreshApprovalCardAboveCursor(
  write: (chunk: string) => void,
  screenRows: number,
  lines: string[],
): void {
  if (screenRows <= 0 || lines.length === 0) return;
  let frame = "\x1b[?2026h\x1b[?25l";
  frame += `\x1b[${screenRows}A\r\x1b[J`;
  for (const line of lines) {
    frame += `\x1b[2K\r${line}\n`;
  }
  frame += "\x1b[2K\r\n\x1b[J";
  frame += "\x1b[?25h\x1b[?2026l";
  write(frame);
}
