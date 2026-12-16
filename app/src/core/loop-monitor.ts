/**
 * loop-monitor.ts — Agentic-loop telemetry projection & repeat-tool guard
 * (digested from deepseek-harness `session-stats/projection.ts` &
 * `guard/repeat-tool-reminder/src/index.ts`).
 *
 * Zero runtime deps:
 *  - Pure event-sourced step/TTFT/decode/tool latency fold with prototype-safe
 *    `Object.hasOwn` callId lookup.
 *  - Escalating consecutive repeat-tool detector (`[3, 5, 8]`) with deep-sorted
 *    canonical JSON arguments and `restartCountAfter` polling-tool exemptions.
 *  - Compact single-line status formatter for live TUI/headless monitoring.
 */

export interface LoopMonitorConfig {
  /** Consecutive identical tool-call counts that trigger a reminder (default [3, 5, 8]). */
  repeatThresholds?: number[];
  /** Wildcard tool-name patterns whose successful calls reset the repeat chain (e.g. wait/poll). */
  restartCountAfter?: string[];
  /** Max characters of canonical arguments shown in detailed reminders (default 500). */
  argumentsPreviewChars?: number;
}

export interface RepeatToolReminder {
  level: "gentle" | "detailed";
  toolName: string;
  consecutiveCalls: number;
  message: string;
}

export interface LoopMonitorSnapshot {
  turns: number;
  steps: number;
  llmMs: number;
  toolMs: number;
  ttftMs: number;
  ttftSteps: number;
  avgTtftMs: number;
  decodeMs: number;
  decodeTokens: number;
  decodeTokPerSec: number;
  toolCalls: number;
  toolErrors: number;
  inFlightTools: number;
  lastReminder: RepeatToolReminder | null;
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (value !== null && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(rec).sort()) {
      sorted[key] = sortJsonValue(rec[key]);
    }
    return sorted;
  }
  return value;
}

export function canonicalToolCallKey(toolName: string, args: unknown): { key: string; canonicalArgs: string } {
  const canonicalArgs = JSON.stringify(sortJsonValue(args ?? {})) ?? "{}";
  return { key: `${toolName}::${canonicalArgs}`, canonicalArgs };
}

function wildcardToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
  return new RegExp(`^${escaped.replaceAll("*", ".*")}$`);
}

function validateThresholds(values: number[]): number[] {
  if (values.length === 0) throw new Error("loop-monitor: repeatThresholds must not be empty");
  for (const v of values) {
    if (!Number.isInteger(v) || v < 2) {
      throw new Error(`loop-monitor: invalid threshold ${v} (must be integer >= 2)`);
    }
  }
  if (new Set(values).size !== values.length) {
    throw new Error("loop-monitor: repeatThresholds must not contain duplicates");
  }
  return [...values].sort((a, b) => a - b);
}

const GENTLE_REMINDER =
  "You are repeating the exact same tool call with identical arguments. " +
  "Analyze the previous result before calling again and try a different approach or arguments.";

function detailedReminder(toolName: string, count: number, canonicalArgs: string, cap: number): string {
  const preview =
    canonicalArgs.length <= cap
      ? canonicalArgs
      : `${canonicalArgs.slice(0, cap)}… (+${canonicalArgs.length - cap} more chars)`;
  return [
    "Repeated tool call detected:",
    `- tool: ${toolName}`,
    `- consecutive_calls: ${count}`,
    `- arguments: ${preview}`,
    "Do not call this tool with these exact arguments again; choose a different action or finish.",
  ].join("\n");
}

export class AgentLoopMonitor {
  private readonly thresholds: number[];
  private readonly thresholdSet: Set<number>;
  private readonly restartMatchers: RegExp[];
  private readonly previewCap: number;

  private turns = 0;
  private steps = 0;
  private llmMs = 0;
  private toolMs = 0;
  private ttftMs = 0;
  private ttftSteps = 0;
  private decodeMs = 0;
  private decodeTokens = 0;
  private toolCalls = 0;
  private toolErrors = 0;

  private lastTurn: number | null = null;
  private openStep: { turn: number; step: number; startTime: number; firstTokenTime: number | null } | null = null;
  private pendingCalls: Record<string, { startedAt: number; toolName: string; key: string; canonicalArgs: string }> = {};
  private chain: { key: string; count: number } | null = null;
  private lastReminder: RepeatToolReminder | null = null;

  constructor(config: LoopMonitorConfig = {}) {
    this.thresholds = validateThresholds(config.repeatThresholds ?? [3, 5, 8]);
    this.thresholdSet = new Set(this.thresholds);
    this.restartMatchers = (config.restartCountAfter ?? []).map(wildcardToRegExp);
    this.previewCap = Math.max(32, config.argumentsPreviewChars ?? 500);
  }

  onStepStart(turn: number, step: number, now = Date.now()): void {
    this.openStep = { turn, step, startTime: now, firstTokenTime: null };
  }

  onFirstToken(turn: number, step: number, now = Date.now()): void {
    if (!this.openStep || this.openStep.turn !== turn || this.openStep.step !== step) return;
    if (this.openStep.firstTokenTime === null) {
      this.openStep.firstTokenTime = now;
    }
  }

  onAssistantMessage(turn: number, step: number, outputTokens?: number | null, now = Date.now()): void {
    if (!this.openStep || this.openStep.turn !== turn || this.openStep.step !== step) return;
    const open = this.openStep;
    this.openStep = null;
    this.llmMs += Math.max(0, now - open.startTime);
    if (open.firstTokenTime !== null) {
      this.ttftMs += Math.max(0, open.firstTokenTime - open.startTime);
      this.ttftSteps += 1;
      if (typeof outputTokens === "number" && Number.isFinite(outputTokens) && outputTokens >= 0) {
        this.decodeMs += Math.max(0, now - open.firstTokenTime);
        this.decodeTokens += outputTokens;
      }
    }
  }

  onToolCall(callId: string, toolName: string, args: unknown, now = Date.now()): void {
    const { key, canonicalArgs } = canonicalToolCallKey(toolName, args);
    this.pendingCalls[callId] = { startedAt: now, toolName, key, canonicalArgs };
    this.toolCalls += 1;
  }

  onToolResult(callId: string, ok: boolean, now = Date.now()): RepeatToolReminder | null {
    if (!Object.hasOwn(this.pendingCalls, callId)) return null;
    const entry = this.pendingCalls[callId]!;
    delete this.pendingCalls[callId];
    this.toolMs += Math.max(0, now - entry.startedAt);
    if (!ok) this.toolErrors += 1;

    if (ok && this.restartMatchers.some((re) => re.test(entry.toolName))) {
      this.chain = null;
      return null;
    }

    if (this.chain && this.chain.key === entry.key) {
      this.chain.count += 1;
    } else {
      this.chain = { key: entry.key, count: 1 };
    }

    if (!this.thresholdSet.has(this.chain.count)) return null;
    const level = this.chain.count === this.thresholds[0] ? "gentle" : "detailed";
    const reminder: RepeatToolReminder = {
      level,
      toolName: entry.toolName,
      consecutiveCalls: this.chain.count,
      message:
        level === "gentle"
          ? GENTLE_REMINDER
          : detailedReminder(entry.toolName, this.chain.count, entry.canonicalArgs, this.previewCap),
    };
    this.lastReminder = reminder;
    return reminder;
  }

  onStepEnd(turn: number, _step: number): void {
    if (this.lastTurn !== turn) {
      this.turns += 1;
      this.lastTurn = turn;
    }
    this.steps += 1;
    this.openStep = null;
  }

  snapshot(): LoopMonitorSnapshot {
    const avgTtftMs = this.ttftSteps > 0 ? Math.round(this.ttftMs / this.ttftSteps) : 0;
    const decodeTokPerSec =
      this.decodeMs > 0 ? Math.round((this.decodeTokens / (this.decodeMs / 1000)) * 10) / 10 : 0;
    return {
      turns: this.turns,
      steps: this.steps,
      llmMs: this.llmMs,
      toolMs: this.toolMs,
      ttftMs: this.ttftMs,
      ttftSteps: this.ttftSteps,
      avgTtftMs,
      decodeMs: this.decodeMs,
      decodeTokens: this.decodeTokens,
      decodeTokPerSec,
      toolCalls: this.toolCalls,
      toolErrors: this.toolErrors,
      inFlightTools: Object.keys(this.pendingCalls).length,
      lastReminder: this.lastReminder,
    };
  }

  formatStatusLine(): string {
    const s = this.snapshot();
    const parts = [
      `turns=${s.turns}`,
      `steps=${s.steps}`,
      `tools=${s.toolCalls}(err=${s.toolErrors})`,
      `llm=${s.llmMs}ms`,
      `tool=${s.toolMs}ms`,
    ];
    if (s.ttftSteps > 0) parts.push(`avgTtft=${s.avgTtftMs}ms`);
    if (s.decodeTokens > 0) parts.push(`decode=${s.decodeTokPerSec}tok/s`);
    return `[loop-monitor] ${parts.join(" ")}`;
  }
}

export function createAgentLoopMonitor(config?: LoopMonitorConfig): AgentLoopMonitor {
  return new AgentLoopMonitor(config);
}
