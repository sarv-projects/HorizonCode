/**
 * loop.ts — one turn of the conversation.
 *
 * The loop streams an assistant turn, executes the tool calls it produced (one at
 * a time, through the guard), feeds the results back and repeats until the model
 * stops asking for tools, the human aborts, or the 25-call ceiling is reached.
 *
 * Two rules are absolute here: nothing may escape to the caller (a turn always
 * ends with a turn.done event) and every tool that ran leaves a receipt.
 */

import { randomBytes } from "node:crypto";
import * as path from "node:path";
import { closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import type {
  ActorRef,
  ApprovalHandler,
  ApprovalRequest,
  AskUserHandler,
  ChatMsg,
  ChatMsgContent,
  DelegateRunner,
  GuardAction,
  GuardDecision,
  Lease,
  PolicyScope,
  Provider,
  ProviderFailureCode,
  ProviderRequest,
  ReceiptInput,
  RunBudget,
  RunExit,
  RuntimeCallbacks,
  RuntimeEvent,
  ToolCall,
  ToolChoice,
  ToolContext,
  ToolResult,
  ThinkingEcho,
  Usage,
} from "../contracts";
import { EventTypes, newId, nowIso, type ToolCardDetail } from "../contracts";
import { AdmissionQueue, admissionToolDispatchRefusal } from "./admission";
import {
  chatContentHasImage,
  chatContentText,
  stripImagesFromHistory,
  textFromChatContent,
} from "./chat-content";
import { assessVisionPosture, historyHasImages, visionHonestyNotice } from "./vision-posture";
import { unpairedToolCallTail } from "./session";
import { parseToolArguments, TRUNCATION_TOLERANT_TOOLS, type ToolArguments } from "./json-repair";
import { executeToolWithDefectTunnel, exposureOf, getTool, isDiscovered, toolSpecs } from "../tools";
import { projectExactEdit } from "../tools/edit";
import { openTodos, todoUpdatedEventPayload, todoVersion } from "../tools/todo";
import { presetCatalog } from "./agent-profiles";
import { dapSpawnAction } from "./dap/client";
import { resolveAdapter, selectAdapterForProgram } from "./dap/config";
import { attachTargetLabel } from "./dap/session";
import { handoffDbPath } from "./memory/handoff";
import {
  PROJECT_BANK,
  USER_BANK,
  SHARED_BANK,
  parseMemoryBankId,
  type MemoryBankId,
} from "./memory/banks";
import { memoryDbPath, memoryDbPathForBank, memorySearchReadTargets } from "./memory/store";
import { previewQuirks } from "./providers/quirks";
import { enrichUsageCost, estimateStepCostUsd, usageCostEventFields } from "./usage-cost";
import { createAgentLoopMonitor } from "./loop-monitor";
import { buildSchemaNotSentHint, prependToolRepairNote, repairToolInput, type RepairJsonSchema } from "./tool-input-repair";
import { normalizeMessagesForAPI, tombstonePartialAssistantMessage, type ApiMessageLike } from "./api-normalize";
import { guardPostCompactLoop } from "./loop-compaction";
import { onJobWake } from "../tools/shell-bg";
import { checkUsageInvariant, formatUsageInvariantNotice } from "./providers/usage-invariant";
import { defaultConfigPath, loadConfig } from "./config";
import { homedir } from "node:os";
import { createPostEditDiagnosticsNotice } from "./post-edit-diagnostics";
import { admitSpendLedgerWrite, SpendLedger, SpendLimitError, spendLimitMicroFromEnv } from "./spend-ledger";
import { negotiateReasoningEffort } from "./catalog/accepts-settings";
import { createThinkingBudget, type ThinkingBudget } from "./thinking-budget";
import { type ThinkingRung, toProviderReasoningEffort } from "./thinking-effort";
import { canonicalJson, sha256Hex } from "./canon";
import {
  computeReceiptPostimage,
  computeReceiptPostimageFromKernel,
  postimageObservationNotice,
  postimagePathForTool,
  receiptPostimageFields,
  takeWorkspaceFsSnapshot,
  type KernelExecutePostimageObserve,
} from "./receipt-postimage";
import {
  assessPostimageMissingAtObserve,
  assessResultDigestEvidence,
  postimageMissingAtObserveNotice,
  resultDigestEvidenceNotice,
  toolResultDigest,
} from "./effect-evidence";
import {
  EFFECT_HOST_KERNEL_EXTENDED_HOOKS_ROUTED_NOTICE,
  effectHostHooksSuppressedNotice,
  effectHostKernelExtendedHooksEnabled,
  effectHostKernelRequirePreflight,
  effectHostKernelRequireRefusal,
  effectHostNoAmbientFallbackRefusal,
  effectHostNoAmbientToolPreflight,
  effectHostRequireSuppressHooks,
} from "./effect-host-posture";
import {
  astEditProjectionMissRequireDetail,
  classifyApplyPatchKernelProjectionMiss,
  classifyAstEditKernelProjectionMiss,
} from "./effect-kernel-tool-projection";
import { EffectHost, createEffectId } from "./effect-host";
import { mirrorEffectReconcileToKernel } from "./effect-kernel-reconcile";
import {
  effectReconcileBlockObservePendingRefusal,
  effectReconcileBlockObservationHookRefusal,
  effectReconcileBlockPreToolHookRefusal,
  effectReconcileBlockRefusal,
  latchEffectReconcileBlock,
} from "./effect-reconcile-block";
import { frozenUnknownResourceKeys, r170ResourceGateRefusal } from "./effect-resource-gate";
import {
  EFFECT_HOST_KERNEL_JOURNAL_FAIL_NOTICE,
  editArgsEligibleForKernelRoute,
  effectHostKernelMode,
  effectHostKernelMutationEnabled,
  effectHostKernelRequireMode,
  effectHostNoAmbientCompoundShellRefusal,
  effectHostNoAmbientShapeIneligibleMutationRefusal,
  shellArgsEligibleForKernelRoute,
  tryKernelApplyPatchRoute,
  tryKernelAstEditRoute,
  tryKernelEditRoute,
  tryKernelHookExecRoute,
  tryKernelMcpInvokeRoute,
  tryKernelPreviewStartRoute,
  tryKernelShellSessionStartRoute,
  tryKernelShellSessionWriteRoute,
  tryKernelShellSessionResizeRoute,
  tryKernelShellRoute,
  tryKernelUndoRoute,
  tryKernelWriteRoute,
  writeArgsEligibleForKernelRoute,
} from "./effect-kernel-mutation-route";
import {
  applyPatchArgsEligibleForKernelRoute,
  astEditArgsEligibleForKernelRoute,
} from "./effect-kernel-tool-projection";
// The window's compaction: one replacement for the silent slice, imported here
// and nowhere else (compaction.ts holds the pinning, the summary and the
// report; the loop only chooses the window size).
import { COMPACTION_EVENT, elidedPrefixForCompaction, maskSecrets, tokensIn } from "./compaction";
import { compactHistoryWithTokenFit, tokenAwareHistoryLimit } from "./history-token-budget";
import { CompactionHoldBuffer, compactionHoldEnabled } from "./compaction-hold";
import { CompactionBreaker } from "./compaction-breaker";
import {
  AutoCompactCircuitBreaker,
  DEFAULT_GAP_THRESHOLD_MINUTES,
  microCompactColdPath,
} from "./compaction-micro";
import { captureCacheSafeParams, rememberCacheSafeParams } from "./forked-agent";
import { PromptCacheForensics } from "./providers/cache-break-forensics";
import { isRetryableFailureCode } from "./providers/failure-codes";
import { delay as retryDelay } from "./providers/retry";
import { llmCompactionEnabled, resolveLlmCompactionSummariser } from "./compaction-llm";
import {
  CONTEXT_WINDOW_COMPACTION_NOTICE,
  EMERGENCY_SHRINK_LADDER,
  emergencyHistoryLimit,
  isContextWindowExceededCode,
} from "./compaction-context-window";
import { appendCompactionRecord, appendCompactionRecordGuarded, type CompactionTrigger } from "./compaction-journal";
import { freezeStablePrefix, ProviderHistorySync, resolveHistorySyncGate } from "./sync-messages";
import {
  sessionKernelReconcileNotice,
  sessionKernelReconcileStrictEnabled,
} from "./session-kernel-reconcile";
// The project-memory hierarchy (docs/10 R121-R123): discovery, caps, skip
// refusal and rendering live in instructions.ts; the loop only carries it.
import {
  buildSystemPrompt,
  environmentRefreshDue,
  makeEnvironmentInfo,
  type EnvironmentInfo,
  type PromptEnvironmentOverrides,
} from "./prompt";
import {
  instructionPrompt,
  LazyInstructions,
  lazyInstructionsFor,
  LAZY_TOTAL_CAP,
  loadInstructionBlocks,
  renderLazyInstructionBlock,
  resolveModelInstructions,
  touchedPaths,
} from "./instructions";
import type { InstructionSectionInput } from "./instruction-blob";
import { memoryPromptSection } from "./memory/manifest";
// The model->tool routing table (docs/28; research A.7): resolved ONCE per run
// against the active model/provider and composed with deps.toolFilter, so a
// routing-disabled tool is both hidden from toolSpecs() and refused at
// execution. No scattered id.includes() lives in the loop or the tools.
import { resolveToolRoutingConfig } from "../tools/model-tool-routing";
// The plan-mode staging store (session-scoped): write/edit calls are staged
// instead of applied while the user has plan mode on; the TUI reviews the
// staged diffs with /changes and applies them with /apply (each apply passes
// the ordinary guard/approval path).
import { stageWrite, unifiedDiff } from "./plan";
import { computeTurnDiff } from "./turn-diff";
import { liveEntries } from "../tools/change-journal";
// The MCP tool registry (docs/09 §4.7): mcp__ tools admit as `mcp.invoke`.
import {
  EFFECT_HOST_KERNEL_MCP_METADATA_ADMITTED_LIVE_EXECUTE_OPEN_NOTICE,
  EFFECT_HOST_KERNEL_MCP_STDIO_EXECUTED_NOTICE,
} from "./effect-host-mcp-invoke";
import { isMcpToolName, mcpAdmissionFor } from "./mcp/registry";
// Hooks v1 (docs/15 H2–H4 reduced form): pre/post tool middleware that can
// only narrow — a pre deny sinks into the standard tool-result shape, a post
// failure is a notice (see hooks.ts for the named differences from HookV1).
import {
  loadHooks,
  renderHookContextBlock,
  runLifecycleHooks,
  runPostToolHooks,
  runPreToolHooks,
  type HookContextFragment,
  type HooksConfig,
  type KernelHookExec,
} from "./hooks";
import { hooksLoadOptions } from "./trust";
import {
  postmortemsDir,
  recordPostmortem,
  recordPostmortemGuarded,
  type FailureClass,
  type TranscriptEvent,
} from "./postmortem";
import { buildRunCompletePayload, RUN_COMPLETE_EVENT } from "./receipt-run-terminal";
// SAFETY-RAILS (FEAT-002): three self-contained loop-level guards, wired here
// minimally — loop-detection before dispatch, repeat-tool after execute, and
// the mistake tracker on error. The modules are pure; the loop imports them,
// never the reverse.
import {
  actionStationarityInterruptNudge,
  budgetExhaustionInterruptNudge,
  consecutiveMistakesInterruptNudge,
  contextOverflowInterruptNudge,
  emptyResponseInterruptNudge,
  formatErrorsInterruptNudge,
  loopDetectionInterruptNudge,
  repeatedToolErrorInterruptNudge,
  thinkingLoopInterruptNudge,
} from "./guards/guard-prompt";
import { ActionStationarityTracker, LoopDetectionTracker, stepSignature } from "./guards/loop-detection";
import { ThinkingLoopTracker } from "./guards/thinking-loop";
import { EmptyResponseTracker, MAX_EMPTY_RESPONSES } from "./guards/empty-response";
import { attemptsRemainingNote, MistakeTracker } from "./guards/mistake-tracker";
import { RepeatToolGuard } from "./guards/repeat-tool";
import { truncatedToolCallMessage } from "./guards/truncated-tool-batch";
import {
  PermissionCorrectedError,
  formatSteeringToolOutput,
  isPermissionCorrectedError,
  isPermissionDeclinedError,
  normalizeApprovalOutcome,
  type ApprovalOutcome,
} from "./guards/defect-tunnel";
import {
  assessEngineeringViability,
  engineeringBrainEnabled,
  formatViabilityInterrupt,
} from "./engineering-viability";
import { buildMutationSymbolImpact } from "./engineering-critic-impact";
import { resolveAdversarialCritic } from "./engineering-critic-llm";
import { formatCriticInterrupt } from "./engineering-critic";
import { maybeAutoEmitVerificationArtifactAfterTurn } from "./verification-artifact-auto";
import {
  batchSegments,
  concurrencyClassOf,
  DEFAULT_MAX_BATCH_CONCURRENCY,
  runClassedToolBatchFifo,
} from "./tool-batch-fifo";
import { StreamingToolExecutor } from "./streaming-tool-executor";
import { fitOutputTokensToContextWindow } from "./output-budget-fit";
// Tier-3 speculative execution (docs/28 ruling 47): an OFF-BY-DEFAULT coordinator
// that may pre-run ONLY provably side-effect-free tool calls ahead of commit.
// Its host `run` callback goes through the SAME guarded executeTool path, so a
// speculated read is a guarded fs.read — the guard is never bypassed. When the
// flag is off the loop never constructs a coordinator and turn semantics are
// byte-identical to today's NF-072 batch run.
import {
  SpeculativeOperationCoordinator,
  fingerprintCandidate,
  makeCandidate,
  speculationEffectForToolCall,
  type SpeculativeHost,
  type SpeculativeRunResult,
  type SpeculativeToolCandidate,
} from "./speculation";
import {
  estimatePromptTokens,
  estimateTokens,
  fitMaxOutputTokens,
  FRAMING_CHARGE_TOKENS,
  parseToolOutputContinuationOffset,
  planToolOutputCap,
  planToolOutputFromOffset,
  stripToolOutputContinuationArgs,
  windowForModel,
} from "./output-budget";
import {
  createContentReplacementState,
  decideContentReplacement,
  type ContentReplacementState,
} from "./content-replacement";

const MAX_SESSION_REPLACEMENT_STATES = 256;
const sessionContentReplacementStates = new Map<string, ContentReplacementState>();

function getSessionContentReplacementState(sessionId: string): ContentReplacementState {
  let state = sessionContentReplacementStates.get(sessionId);
  if (state === undefined) {
    if (sessionContentReplacementStates.size >= MAX_SESSION_REPLACEMENT_STATES) {
      const oldest = sessionContentReplacementStates.keys().next().value;
      if (oldest !== undefined) sessionContentReplacementStates.delete(oldest);
    }
    state = createContentReplacementState();
    sessionContentReplacementStates.set(sessionId, state);
  }
  return state;
}
import type { KernelClient } from "./kernel";
import { KNOWN_GUARD_KINDS, resolvedInside, resolveSymlinkChain } from "./kernel";
import { mintHumanApprovalLease } from "./human-approval-principal";
import { guardEffectivelyAllows } from "./guard-g1-wire";
import { guardG1LegacyWireMismatchNotice } from "./guard-g1-wire-honesty";
import type { PermissionMode } from "./permission-mode";
import { modeRefusal } from "./permission-mode";
import {
  envelopeAutoApproves,
  envelopeTierForAutonomyName,
  permissionModeAutoApproves,
} from "./autonomy-envelope";
import { planModeShellRefusal } from "./command-guard";
import { isVerificationShellCommand } from "./verification-shell";
import {
  evaluateTerminationGate,
  terminationGateEnabled,
  TERMINATION_GATE_INTERCEPT_EVENT,
} from "./termination-gate";
import { noteConversationMessage } from "../tools/repo-map-context";
import { foldPermissionEffects, type PermissionEffect } from "./permission-vocabulary";
import { guardActionsForShellCommand, shellCompoundRefusal } from "./shell-split";
import { invisibleUnicodeError } from "../tools/helpers";
import { searchRequestUrl } from "../tools/web-search";
import { deterministicClassifier, guardianLine, guardianModeFromEnv, proposedFromGuardAction, reviewAction } from "./guardian";
import { blobSpillEnabled, putBlobForWorkspace, putBlobGuarded } from "./blobs";
import { realpathish, spillDir as workspaceSpillDir, workspaceStateDir } from "./paths";
import { createSessionToolAccess, type SessionStore } from "./session";
import { drainFormattedWithRows, formatInterjection, formatSystemInterruptSteer, type InterjectionBuffer } from "./interjection";
import { interjectionLiveSteeringQueue, LiveSteeringChannel } from "./live-steering";
import { cooperativeStop, type ToolRun } from "./cooperative-stop";
import { drainSteering, pendingSteeringCount } from "./steering-drain";
import { backgroundCapture, backgroundSteerNotice } from "./shell-auto-background";
import { recordHookAuditLine } from "./hook-handoff-capture";

// The symlink-aware resolution moved to paths.ts (the single state-path
// resolver); re-exported so every existing `from "./loop"` import keeps working.
export { realpathish };

// The lexical symlink walk lives in kernel.ts, next to the protected-path rule
// that depends on it (one implementation, no import cycle through the tool
// registry); re-exported so every existing `from "./loop"` import keeps working.
export { resolvedInside, resolveSymlinkChain };

/** Hard ceiling on provider calls inside a single send(). */
export const MAX_PROVIDER_CALLS = 200;
/**
 * Track A (prompt-cache-safe maxSteps): concise final-step guidance injected
 * at the tail of the message list when the step ceiling is reached, while
 * keeping `tools` intact and setting `toolChoice: "none"`.
 */
export const MAX_STEPS_FINAL_PROMPT =
  "Maximum steps reached for this turn. Tools are disabled for this final response. Do NOT call any tools. Summarize what has been accomplished so far, list any remaining work, and recommend next steps in plain text.";
/** Messages replayed to the provider, newest last. */
export const HISTORY_LIMIT = 80;
export const SESSION_LEASE_TTL_MS = 15 * 60 * 1000;

/** NF-073: consecutive invalid-JSON batches before the run is failed. */
export const MAX_CONSECUTIVE_FORMAT_ERRORS = 3;

/* --------------------------- approval registry --------------------------- */

/**
 * The one approval handler for this process (the TUI registers its prompt here).
 * It fails closed: until a human is attached, every ask is a no.
 */
let approvalHandler: ApprovalHandler = async () => false;

export function setApprovalHandler(fn: ApprovalHandler): void {
  approvalHandler = typeof fn === "function" ? fn : async () => false;
}

export function getApprovalHandler(): ApprovalHandler {
  return approvalHandler;
}

/* ---------------------------- ask_user registry --------------------------- */

/** Structured user-input handler (TUI / protocol client). Fails closed when absent. */
let askUserHandler: AskUserHandler | undefined;

export function setAskUserHandler(fn: AskUserHandler | undefined): void {
  askUserHandler = typeof fn === "function" ? fn : undefined;
}

export function getAskUserHandler(): AskUserHandler | undefined {
  return askUserHandler;
}

/* -------------------------------- helpers -------------------------------- */

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Never let a UI callback break a turn. */
export function emit(cb: RuntimeCallbacks, event: RuntimeEvent): void {
  try {
    cb?.onEvent?.(event);
  } catch {
    /* the transcript is already durable; a rendering failure is not fatal */
  }
}

function firstLine(text: string, max = 80): string {
  const line = (typeof text === "string" ? text : "")
    .split("\n")
    .map((part) => part.trim())
    .find((part) => part !== "");
  const value = line ?? "";
  if (value.length <= max) return value;
  return value.slice(0, Math.max(0, max - 3)) + "...";
}

function truncateForEvent(text: string, max: number): string {
  const value = typeof text === "string" ? text : "";
  return value.length <= max ? value : value.slice(0, max) + "\u2026";
}

/* --------------------------- event payload redaction --------------------------- */

/**
 * The event log is durable audit, not a second transcript: payloads are masked
 * (`maskSecrets`) before they are appended, each string is capped, and a body
 * over the whole-event cap is replaced by a digest/length/preview fallback.
 * Message payloads carry digests + short masked previews instead of raw text.
 */
const EVENT_STRING_MAX_CHARS = 2000;
const EVENT_PAYLOAD_MAX_BYTES = 64 * 1024;
const EVENT_FALLBACK_PREVIEW_CHARS = 500;
const USER_PROMPT_PREVIEW_CHARS = 200;
const TOOL_RESULT_PREVIEW_CHARS = 500;

/** Keys whose VALUES are masked entirely, independent of the value's shape. */
const SENSITIVE_EVENT_KEY =
  /^(?:password|passwd|pwd|passphrase|secret|client[_-]?secret|token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|auth|authorization|credential|credentials|private[_-]?key|secret[_-]?key|session[_-]?key|bearer)$/i;

function redactEventValue(
  value: unknown,
  key: string | undefined,
  seen: WeakSet<object>,
  depth: number,
): unknown {
  if (typeof value === "string") {
    if (key !== undefined && SENSITIVE_EVENT_KEY.test(key)) return "***";
    return truncateForEvent(maskSecrets(value), EVENT_STRING_MAX_CHARS);
  }
  if (value === null || typeof value !== "object") return value;
  if (depth >= 12) return "[depth-capped]";
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    const values = value.slice(0, 200).map((item) => redactEventValue(item, undefined, seen, depth + 1));
    if (value.length > 200) values.push(`[+${value.length - 200} more]`);
    return values;
  }
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const entries = Object.entries(record).slice(0, 200);
  for (const [name, item] of entries) out[name] = redactEventValue(item, name, seen, depth + 1);
  if (Object.keys(record).length > 200) out._truncatedKeys = Object.keys(record).length - 200;
  return out;
}

/** Mask + cap one event payload; an oversized body keeps only digest/bytes/preview. */
export function redactEventPayload(payload: unknown): unknown {
  let redacted: unknown;
  try {
    redacted = redactEventValue(payload, undefined, new WeakSet(), 0);
  } catch {
    redacted = "[unserializable payload]";
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(redacted) ?? "null";
  } catch {
    serialized = JSON.stringify("[unserializable payload]");
  }
  // One pass over the serialized form catches secret shapes split across fields.
  const masked = maskSecrets(serialized);
  let safe: unknown = redacted;
  if (masked !== serialized) {
    try {
      safe = JSON.parse(masked) as unknown;
    } catch {
      safe = redacted;
    }
  }
  const bytes = Buffer.byteLength(masked, "utf8");
  if (bytes > EVENT_PAYLOAD_MAX_BYTES) {
    return {
      eventPayloadTruncated: true,
      eventPayloadDigest: sha256Hex(masked),
      eventPayloadBytes: bytes,
      preview: truncateForEvent(masked, EVENT_FALLBACK_PREVIEW_CHARS),
    };
  }
  return safe;
}

/** Digest + UTF-8 size of the exact string a payload summarizes. */
function textAuditFields(text: string): { digest: string; bytes: number } {
  return { digest: sha256Hex(text), bytes: Buffer.byteLength(text, "utf8") };
}

/** Digest + size of admitted tool arguments (canonical, matching the receipt). */
function argsAuditFields(args: Record<string, unknown>): { argsDigest: string; argsBytes: number } {
  let text: string;
  try {
    text = canonicalJson(args);
  } catch {
    text = JSON.stringify(args) ?? "";
  }
  return { argsDigest: sha256Hex(text), argsBytes: Buffer.byteLength(text, "utf8") };
}

/** Argument keys whose (masked) value is kept for audit rather than summarized. */
const AUDIT_ARG_KEYS: ReadonlySet<string> = new Set([
  "path",
  "file",
  "file_path",
  "target",
  "cwd",
  "old_path",
  "new_path",
  "url",
  "glob",
  "pattern",
  "query",
  "name",
  "action",
  "bank",
  "command",
]);
const AUDIT_ARG_VALUE_CHARS = 500;
const ARG_VALUE_PREVIEW_CHARS = 200;

/** Masked args for the audit log: path/target kept, other string values summarized. */
function summarizeToolArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string") {
      out[key] = truncateForEvent(
        maskSecrets(value),
        AUDIT_ARG_KEYS.has(key) ? AUDIT_ARG_VALUE_CHARS : ARG_VALUE_PREVIEW_CHARS,
      );
    } else if (Array.isArray(value)) {
      out[key] = value
        .slice(0, 20)
        .map((item) => (typeof item === "string" ? truncateForEvent(maskSecrets(item), ARG_VALUE_PREVIEW_CHARS) : item));
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** The audit shape every tool.result event carries (preview, never the raw body). */
function toolResultEventPayload(input: {
  callId: string;
  name: string;
  ok: boolean;
  /** The tool's full output: only its digest and byte length are stored. */
  outputText: string;
  /** What the preview is cut from (defaults to `outputText`). */
  previewText?: string;
  error?: string;
  ms: number;
  leaseId?: string;
  effectId?: string;
  transcriptWriteFailed?: boolean;
  truncatedOutput?: boolean;
}): Record<string, unknown> {
  const audit = textAuditFields(input.outputText);
  return {
    callId: input.callId,
    name: input.name,
    ok: input.ok,
    output: truncateForEvent(maskSecrets(input.previewText ?? input.outputText), TOOL_RESULT_PREVIEW_CHARS),
    resultDigest: audit.digest,
    outputBytes: audit.bytes,
    ...(input.error !== undefined ? { error: input.error } : {}),
    ms: input.ms,
    leaseId: input.leaseId,
    ...(input.effectId !== undefined ? { effectId: input.effectId } : {}),
    ...(input.transcriptWriteFailed === true ? { transcriptWriteFailed: true } : {}),
    ...(input.truncatedOutput === true ? { truncatedOutput: true } : {}),
  };
}

/** The session title is the first line of the first thing the human said. */
export function titleFromText(text: string): string {
  const line =
    (typeof text === "string" ? text : "")
      .split("\n")
      .map((part) => part.trim())
      .find((part) => part !== "") ?? "";
  if (line === "") return "New chat";
  return line.length > 60 ? line.slice(0, 57) + "..." : line;
}

/**
 * The base system prompt: static sections (src/core/prompt/sections.ts) then the
 * environment block. Kept as the stable export; `env` carries what only the
 * caller knows (the visible tool names, kernel mode, plan mode).
 */
export function systemPrompt(
  workspace: string,
  today: Date = new Date(),
  env?: PromptEnvironmentOverrides,
  memory = "",
  /** First-turn environment, when the caller tracks one across dispatches. */
  baseline?: EnvironmentInfo,
): string {
  return buildSystemPrompt(workspace, today, env, memory, baseline);
}

export { DateCwdReminderInjector } from "./date-cwd-reminder";
export { COUPLED_AT, planParallelBatches, type ParallelPlan, type PlannableTask } from "./auto-parallel-planner";
export { YieldQueue, PromptFollowUpQueue, type QueuedFollowUp } from "./yield-queue";

/**
 * Parse a tool call's argument blob (NF-069 tolerant decoding). Valid JSON is
 * taken as is; a syntactic slip is repaired and counted, and scalars are
 * coerced to the tool's schema (see json-repair.ts). `toolName` selects the
 * fail-closed policy: a truncated blob is only completed for read-only tools,
 * so a half-sent shell command or file content is refused. `repaired` marks the
 * result so the event and card can say the admitted args are not the raw bytes.
 */
export function parseArguments(raw: string, toolName?: string): ToolArguments {
  return parseToolArguments(raw, toolName, toolName === undefined ? undefined : getTool(toolName)?.parameters);
}

/** The parsed arguments of one tool call, repaired and schema-coerced. */
function parseCall(call: ToolCall): ToolArguments {
  if (call.toolInputError !== undefined) {
    return { args: {}, error: call.toolInputError.message };
  }
  return parseArguments(call.arguments, call.name);
}

/** True when `rel` names the root itself, an ancestor of it, or another root. */
function escapes(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== "" && (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
}

/**
 * True when `target` resolves inside the workspace root. Both sides are
 * resolved through the lexical symlink walk first, so a link inside the
 * workspace pointing outside is classified by where it actually lands, not by
 * its spelling — including a dangling link, whose target need not exist. A
 * walk that cannot complete (a loop) classifies as outside, the stricter scope.
 */
export function pathInsideWorkspace(target: string, workspace: string): boolean {
  if (typeof target !== "string" || target === "") return false;
  const root = path.resolve(workspace);
  return resolvedInside(path.resolve(root, target), root) === true;
}

/**
 * Workspace scope is a path question; commands, urls and spawns are not paths, so
 * they are checked against the `*` rules (which is how DEFAULT_POLICY lists
 * shell.exec, net.fetch and spawn: ask).
 */
export function scopeFor(action: GuardAction, workspace: string): PolicyScope {
  if (action.kind === "fs.read" || action.kind === "fs.write") {
    return pathInsideWorkspace(action.target, workspace) ? "workspace" : "outside";
  }
  return "*";
}

function argString(args: Record<string, unknown>, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = args[name];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return undefined;
}

/**
 * Every file path an `apply_patch` body names (Add/Update/Delete), in order,
 * de-duplicated. Used for multi-resource loop admission (ruling 567) so the
 * fold sees every target before ask; the tool still re-guards each file.
 */
export function applyPatchPaths(input: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of input.split("\n")) {
    const line = raw.trim();
    for (const marker of ["*** Add File: ", "*** Update File: ", "*** Delete File: ", "*** Move to: "]) {
      if (line.startsWith(marker)) {
        const p = line.slice(marker.length).trim();
        if (p !== "" && !seen.has(p)) {
          seen.add(p);
          out.push(p);
        }
        break;
      }
    }
  }
  return out;
}

/** First path named by an `apply_patch` body, when any. */
function firstApplyPatchPath(input: string): string | undefined {
  return applyPatchPaths(input)[0];
}

/**
 * The guard action a tool call implies, using the same path resolution the tools
 * themselves use. Every registered tool appears in the mapping table below or
 * in `SESSION_STATE_TOOLS`; a tool with neither is refused before execution
 * (`admissionFor`).
 */
export function guardActionFor(name: string, args: Record<string, unknown>, workspace: string): GuardAction | undefined {
  const toolOwned = getTool(name)?.guardAction?.(args, workspace);
  if (toolOwned !== undefined) return toolOwned;
  const resolved = (value: string): string => path.resolve(workspace, value);
  // MCP tools are dynamic: their admission comes from the registry that defines
  // them (`mcp.invoke`, target `<serverId>:<toolName>`), never from the static
  // table below.
  const mcp = mcpAdmissionFor(name);
  if (mcp !== undefined) return mcp;
  switch (name) {
    case "read": {
      const file = argString(args, "path", "file");
      return file ? { kind: "fs.read", target: resolved(file) } : undefined;
    }
    case "glob":
    case "grep": {
      const root = argString(args, "path", "dir", "cwd") ?? ".";
      return { kind: "fs.read", target: resolved(root) };
    }
    case "ast_search": {
      // Structural search reads under a root, exactly like grep. The external
      // ast-grep backend, when present, is admitted a SECOND time as shell.exec
      // inside the tool before any spawn (see tools/ast-search.ts).
      const root = argString(args, "path", "dir", "cwd") ?? ".";
      return { kind: "fs.read", target: resolved(root) };
    }
    case "repo_map":
    case "code_navigate": {
      const root = argString(args, "path", "dir", "cwd") ?? ".";
      return { kind: "fs.read", target: resolved(root) };
    }
    case "lint": {
      // A lint reads a selected file. User-configured lint commands separately
      // admit the ACTUAL shell string before spawning (tools/lint.ts).
      const file = argString(args, "path");
      return file ? { kind: "fs.read", target: resolved(file) } : undefined;
    }
    case "write":
    case "edit": {
      const file = argString(args, "path", "file_path", "file");
      return file ? { kind: "fs.write", target: resolved(file) } : undefined;
    }
    case "apply_patch": {
      // The patch text carries one or more file operations; the tool issues a
      // per-file `fs.write` guard for every one of them. The coarse loop-level
      // admission is a single `fs.write` keyed to the first file the patch
      // names (so the approval and the cache have a stable target), falling
      // back to a digest of the patch when no path can be read out.
      const input =
        typeof args.input === "string" && args.input !== ""
          ? args.input
          : typeof args.patch === "string"
            ? args.patch
            : "";
      const first = firstApplyPatchPath(input);
      return {
        kind: "fs.write",
        target: first !== undefined ? resolved(first) : `apply_patch ${sha256Hex(input).slice(0, 16)}`,
      };
    }
    case "ast_edit": {
      // A structural rewrite of one file: the same fs.write admission as edit.
      const file = argString(args, "path", "file_path", "file");
      return file ? { kind: "fs.write", target: resolved(file) } : undefined;
    }
    case "shell":
    case "bash": {
      const command = argString(args, "command", "cmd");
      return command ? { kind: "shell.exec", target: command } : undefined;
    }
    case "shell_bg": {
      const op = argString(args, "op");
      if (op !== "kill") return undefined;
      const pid = typeof args.pid === "number" ? args.pid : typeof args.pid === "string" ? Number(args.pid) : undefined;
      if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return undefined;
      return { kind: "shell.exec", target: `shell_bg: kill background pid ${pid}` };
    }
    case "git_status":
    case "git_diff":
    case "git_log":
    case "git_blame":
    case "jj_status":
    case "jj_diff":
    case "jj_log": {
      const root = argString(args, "cwd") ?? ".";
      return { kind: "fs.read", target: resolved(root) };
    }
    case "agent":
    case "best_of_n": {
      const task = argString(args, "task") ?? "";
      return { kind: "spawn", target: taskHead(task === "" ? "(no task)" : task) };
    }
    case "code_mode": {
      const code = typeof args.code === "string" ? args.code : "";
      return { kind: "spawn", target: `code_mode ${sha256Hex(code).slice(0, 16)}` };
    }
    case "preview": {
      // `start` runs a command: the same shell.exec admission the tool itself
      // performs (one approval, not two). A command the tool resolves from
      // package.json is guarded inside the tool at resolution time; status and
      // stop only touch the session's own preview registry.
      const previewAction = argString(args, "action");
      const command = argString(args, "command");
      if (previewAction !== "start" || command === undefined) return undefined;
      return { kind: "shell.exec", target: command };
    }
    case "shell_session": {
      // The interactive-exec tool: `start` runs a command, so it is the same
      // shell.exec admission the tool itself performs (one approval, not two).
      // `write` is NOT covered by the start approval: a live shell/REPL runs
      // whatever is typed, so the tool admits each input line as its own
      // shell.exec (target = the line) before writing, and the call is
      // session-state here only because one call can carry several lines (the
      // tool, not this table, does the per-line admission). `close` only kills.
      const sessionMode = argString(args, "mode");
      const sessionCommand = argString(args, "command");
      if (sessionMode !== "start" || sessionCommand === undefined) return undefined;
      return { kind: "shell.exec", target: sessionCommand };
    }
    case "lsp": {
      // The `lsp` tool reads the named file before syncing it to a language
      // server, so its loop-level admission is that file's fs.read (the same
      // read a diagnostics pass performs). Starting a server is a SECOND,
      // in-tool admission: a `spawn` the tool asks through ctx.guard when a
      // server must actually start (core/lsp lspSpawnAction) — one read here,
      // one spawn there, neither silent.
      const file = argString(args, "path", "file");
      return file ? { kind: "fs.read", target: resolved(file) } : undefined;
    }
    case "memory_search": {
      const scope = typeof args.scope === "string" ? args.scope.trim().toLowerCase() : "";
      let banks: MemoryBankId[] = [PROJECT_BANK];
      if (scope === "shared_recall" || scope === "all") {
        banks = [PROJECT_BANK, USER_BANK, SHARED_BANK];
      } else if (scope === "user" || scope === "shared") {
        const b = parseMemoryBankId(scope);
        if (b !== undefined) banks = [b];
      }
      if (Array.isArray(args.banks)) {
        const parsed = args.banks
          .filter((x): x is string => typeof x === "string")
          .map((x) => parseMemoryBankId(x))
          .filter((x): x is MemoryBankId => x !== undefined);
        if (parsed.length > 0) banks = parsed;
      }
      const targets = memorySearchReadTargets(workspace, banks);
      return { kind: "fs.read", target: targets[0] ?? memoryDbPath(workspace) };
    }
    case "memory_remember":
    case "memory_forget": {
      const bank =
        typeof args.bank === "string" ? parseMemoryBankId(args.bank.trim()) ?? PROJECT_BANK : PROJECT_BANK;
      return { kind: "fs.write", target: memoryDbPathForBank(workspace, bank) };
    }
    case "handoff_create": {
      return { kind: "fs.write", target: handoffDbPath(workspace) };
    }
    case "handoff_resume": {
      // Read-only resume is fs.read. Mutating flags write durable todos /
      // handoffs.db — admit as fs.write so the loop cannot treat them as reads.
      const mutatesDurable =
        args.rehydrate_todos === true ||
        (typeof args.merge_durable_branch === "string" && args.merge_durable_branch.trim() !== "");
      return {
        kind: mutatesDurable ? "fs.write" : "fs.read",
        target: handoffDbPath(workspace),
      };
    }
    case "handoff_search": {
      return { kind: "fs.read", target: handoffDbPath(workspace) };
    }
    case "debug": {
      const op = argString(args, "op");
      // close: dispose in-process live adapter only (no kernel effect).
      if (op === "close") return undefined;
      // launch: primary shell.exec on program; dual spawn rides via admissionFor.also.
      // step ops: debuggee is shell.exec; adapter spawn is in-tool when needed.
      if (op === "launch" || op === "continue" || op === "next" || op === "stepIn" || op === "stepOut") {
        const program = argString(args, "program");
        return program ? { kind: "shell.exec", target: program } : undefined;
      }
      if (op === "attach") {
        const pid = typeof args.pid === "number" && Number.isInteger(args.pid) && args.pid > 0 ? args.pid : undefined;
        const port = typeof args.port === "number" && Number.isInteger(args.port) && args.port > 0 ? args.port : undefined;
        const host = argString(args, "host");
        if (pid === undefined && port === undefined) return undefined;
        return {
          kind: "shell.exec",
          target: attachTargetLabel({ pid, port, host }),
        };
      }
      // stack/variables (and adapter-resolved launch): loop-level spawn digest mirrors in-tool.
      const command = argString(args, "command");
      const adapterName = argString(args, "adapter");
      const rawArgs = args.args;
      const argv = Array.isArray(rawArgs) ? rawArgs.filter((a): a is string => typeof a === "string") : [];
      if (command !== undefined) return dapSpawnAction(command, argv);
      if (adapterName !== undefined) {
        const resolved = resolveAdapter(adapterName, workspace);
        if (resolved) return dapSpawnAction(resolved.resolvedCommand, [...resolved.args, ...argv]);
        return dapSpawnAction(`adapter:${adapterName}`, argv);
      }
      const program = argString(args, "program");
      if (program !== undefined) {
        const first = program.split(/\s+/).filter((p) => p !== "")[0] ?? program;
        const picked = selectAdapterForProgram(first, workspace);
        if (picked) return dapSpawnAction(picked.resolvedCommand, [...picked.args, ...argv]);
      }
      return undefined;
    }
    case "undo": {
      // The effect target is the journal's recorded change, which no argument
      // names. A `path` argument admits as that file's fs.write; without one the
      // call is session-state (below) and the tool guards the resolved entry
      // itself, exactly like preview's start path.
      const file = argString(args, "path", "file");
      return file ? { kind: "fs.write", target: resolved(file) } : undefined;
    }
    case "web_fetch": {
      const url = argString(args, "url");
      if (url === undefined) return undefined;
      try {
        const href = new URL(url.trim()).href;
        return { kind: "net.fetch", target: href };
      } catch {
        return { kind: "net.fetch", target: url.trim() };
      }
    }
    case "web_search": {
      const query = argString(args, "query");
      if (query === undefined || query.trim() === "") return undefined;
      const { guardTargetForWebSearchQuery } = require("../tools/web-search-posture") as typeof import("../tools/web-search-posture");
      const href =
        guardTargetForWebSearchQuery(query.trim(), process.env) ??
        guardTargetForWebSearchQuery(query.trim(), { HZ_WEB_SEARCH: "1" });
      if (href === undefined) return undefined;
      return { kind: "net.fetch", target: href };
    }
    default:
      return undefined;
  }
}

/** A one-line naming head of `text` (whitespace collapsed), at most `max` characters. */
export function taskHead(text: string, max = 120): string {
  const line = (typeof text === "string" ? text : "").replace(/\s+/g, " ").trim();
  if (line.length <= max) return line;
  return line.slice(0, Math.max(0, max - 3)) + "...";
}

/**
 * Tools that only touch session-scoped state (docs/09 R-tools-30's in-process
 * mirror): they are mapped — never silently unguarded — but need no kernel
 * guard action. `todo` is session state; `preview`'s spawn path is guarded as
 * described in the mapping above; `undo` reads the session's own change journal
 * to find its target and guards that entry inside the tool. `shell_session`
 * `write`/`close` are mapped here and `write` guards each typed input line as
 * shell.exec inside the tool (a start approval never covers later input).
 */
export const SESSION_STATE_TOOLS: readonly string[] = [
  "todo",
  "todo_write",
  "present",
  "preview",
  "undo",
  "shell_session",
  "shell_bg",
  "tool_search",
  "ask_user",
  "ctx_inspect",
  "history_snip_preview",
  "session_search",
  "session_read",
  "code_mode_vm",
] as const;

/** What one tool call's admission is: a guard action, or session-state. */
export type ToolAdmission =
  | { kind: "guard"; action: GuardAction; /** Extra actions that must also clear (debug.launch dual). */ also?: GuardAction[] }
  | { kind: "session-state" };

/**
 * Resolve the adapter spawn half of a debug launch (command / adapter / auto-pick).
 */
function debugLaunchSpawnAction(args: Record<string, unknown>, workspace: string): GuardAction | undefined {
  const command = argString(args, "command");
  const adapterName = argString(args, "adapter");
  const rawArgs = args.args;
  const argv = Array.isArray(rawArgs) ? rawArgs.filter((a): a is string => typeof a === "string") : [];
  if (command !== undefined) return dapSpawnAction(command, argv);
  if (adapterName !== undefined) {
    const resolved = resolveAdapter(adapterName, workspace);
    if (resolved) return dapSpawnAction(resolved.resolvedCommand, [...resolved.args, ...argv]);
    return dapSpawnAction(`adapter:${adapterName}`, argv);
  }
  const program = argString(args, "program");
  if (program !== undefined) {
    const first = program.split(/\s+/).filter((p) => p !== "")[0] ?? program;
    const picked = selectAdapterForProgram(first, workspace);
    if (picked) return dapSpawnAction(picked.resolvedCommand, [...picked.args, ...argv]);
  }
  return undefined;
}

/**
 * Every tool call passes one admission before it runs. A guard admission
 * carries the action to check; a session-state admission is the in-process
 * mirror. `undefined` is the fail-closed answer for a tool with no mapping:
 * executeTool refuses it rather than running it unguarded.
 *
 * `debug` `op:launch` also carries the adapter `spawn` in `also` (docs/33 §5.1
 * dual admission / `debug.launch` alias).
 */
export function admissionFor(name: string, args: Record<string, unknown>, workspace: string): ToolAdmission | undefined {
  const toolOwned = getTool(name)?.admit?.(args, workspace);
  if (toolOwned !== undefined) return toolOwned;
  const action = guardActionFor(name, args, workspace);
  if (action !== undefined) {
    if (name === "debug" && argString(args, "op") === "launch") {
      const spawn = debugLaunchSpawnAction(args, workspace);
      return spawn !== undefined ? { kind: "guard", action, also: [spawn] } : { kind: "guard", action };
    }
    if (name === "apply_patch" && action.kind === "fs.write") {
      const input =
        typeof args.input === "string" && args.input !== ""
          ? args.input
          : typeof args.patch === "string"
            ? args.patch
            : "";
      const paths = applyPatchPaths(input);
      if (paths.length > 1) {
        const also = paths.slice(1).map((p) => ({ kind: "fs.write" as const, target: path.resolve(workspace, p) }));
        return { kind: "guard", action, also };
      }
    }
    return { kind: "guard", action };
  }
  if ((SESSION_STATE_TOOLS as readonly string[]).includes(name)) return { kind: "session-state" };
  return undefined;
}

/**
 * Bind an action to the full operation intent: the canonical digest of the
 * call's arguments rides in `detail.argsDigest`, so the approval cache can tell
 * one write of X (content A) from another (content B) — see GuardGate. The
 * effective cwd also rides along (`detail.cwd`): a digest-less tool-level check
 * of the same kind+target must not inherit an admission made for a different
 * working directory (`npm run dev` in a vs the same command in b).
 */
function withCallIntent(action: GuardAction, args: Record<string, unknown>, workspace: string): GuardAction {
  const explicit = typeof args.cwd === "string" && args.cwd.trim() !== "" ? path.resolve(workspace, args.cwd) : path.resolve(workspace);
  return {
    ...action,
    detail: { ...(action.detail ?? {}), argsDigest: sha256Hex(canonicalJson(args)), cwd: explicit },
  };
}

/** Keep the newest messages, starting at a user turn so the replay stays valid. */
import { trimHistory as _trimHistory } from "./loop-compaction";
export function trimHistory(messages: ChatMsg[], limit = HISTORY_LIMIT): ChatMsg[] {
  return _trimHistory(messages, limit);
}

/**
 * The bound on the pinned task statement. A rail is a reminder, not a second
 * copy of the conversation: what the session was asked to do, not everything
 * said about it.
 */
export const PINNED_TASK_MAX_CHARS = 1200;

/**
 * The session's task statement, for the system rail.
 *
 * `trimHistory` keeps the NEWEST messages, so the turn that stated the task is
 * the first thing to fall out of the window: after enough turns the request no
 * longer carries the constraints it was given at all (measured on a 46-turn
 * session — the final request held 80 messages beginning mid-conversation, and
 * the task line was absent from the whole payload).
 *
 * The statement therefore rides the system rail — in context on every step,
 * never a history rewrite — the same way the budget countdown does. It is read
 * from the store rather than remembered in memory, so it survives a resume as
 * well as a trim. The FIRST user turn is the task; later user turns are
 * follow-ups and are deliberately not pinned.
 */
export function pinnedTaskStatement(messages: ChatMsg[]): string | undefined {
  const first = (Array.isArray(messages) ? messages : []).find(
    (msg) => msg.role === "user" && textFromChatContent(msg.content).trim() !== "",
  );
  if (first === undefined) return undefined;
  const text = textFromChatContent(first.content).trim();
  const bounded = text.length <= PINNED_TASK_MAX_CHARS ? text : `${text.slice(0, PINNED_TASK_MAX_CHARS)}\u2026`;
  return `Pinned task statement — the first user turn, kept in context after older turns are trimmed:\n${bounded}`;
}

function displayTarget(target: string, workspace: string): string {
  if (typeof target !== "string" || target === "") return "";
  if (!path.isAbsolute(target)) return target;
  const root = path.resolve(workspace);
  const resolved = path.resolve(root, target);
  return resolved !== root && !escapes(root, resolved) ? path.relative(root, resolved) : target;
}

async function logEffectGuardDecision(
  deps: LoopDeps,
  faults: RunFaults,
  input: {
    effectId: string;
    callId: string;
    tool: string;
    action: GuardAction;
    decision: GuardDecision["decision"];
    reason?: string;
  },
): Promise<void> {
  await logEvent(
    deps,
    faults,
    EventTypes.effectDecisionMade,
    {
      effectId: input.effectId,
      callId: input.callId,
      tool: input.tool,
      kind: input.action.kind,
      target: input.action.target,
      decision: input.decision,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    },
    { kind: "system", id: "hz-guard" },
  );
}

/** Grant-bound mint reason from LocalKernel.checkGuard / Rust mint_bound_lease. */
function grantBoundLeaseMint(reason: string | undefined, leaseId: string | undefined): { grantId?: string } | undefined {
  if (!leaseId || typeof reason !== "string") return undefined;
  const match = /^grant (\S+) covers .+ \(minted one-use lease (\S+)\)$/.exec(reason);
  if (!match || match[2] !== leaseId) return undefined;
  return { grantId: match[1] };
}

async function logEffectLeaseIssued(
  deps: LoopDeps,
  faults: RunFaults,
  input: {
    effectId: string;
    callId: string;
    tool: string;
    leaseId: string;
    kind: string;
    target: string;
    oneUse?: boolean;
    expiresAt?: string;
    grantId?: string;
    source: "grant_bound" | "kernel_transfer" | "approval_batch";
  },
): Promise<void> {
  await logEvent(
    deps,
    faults,
    EventTypes.effectLeaseIssued,
    {
      effectId: input.effectId,
      callId: input.callId,
      tool: input.tool,
      leaseId: input.leaseId,
      kind: input.kind,
      target: input.target,
      oneUse: input.oneUse !== false,
      source: input.source,
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      ...(input.grantId !== undefined ? { grantId: input.grantId } : {}),
    },
    { kind: "system", id: "hz-guard" },
  );
}

function approvalRequestFor(name: string, action: GuardAction, workspace: string): ApprovalRequest {
  const shown = displayTarget(action.target, workspace);
  switch (action.kind) {
    case "shell.exec":
      return { title: "run this command", detail: action.target, kind: action.kind };
    case "fs.read":
      return { title: `read ${shown}`, detail: action.target, kind: action.kind };
    case "fs.write":
      return { title: `write ${shown}`, detail: action.target, kind: action.kind };
    case "net.fetch":
      return { title: `fetch ${shown}`, detail: action.target, kind: action.kind };
    case "spawn":
      return { title: `spawn ${shown}`, detail: action.target, kind: action.kind };
    case "mcp.invoke":
      return { title: `call MCP tool ${shown}`, detail: action.target, kind: action.kind };
    default:
      return { title: `${name} ${shown}`.trim(), detail: action.target, kind: "other" };
  }
}

function normalizeToolResult(result: ToolResult | undefined | null): ToolResult {
  if (!result || typeof result !== "object") {
    return { ok: false, output: "tool returned nothing", error: "tool returned nothing" };
  }
  const output = typeof result.output === "string" ? result.output : "";
  if (result.ok) return { ok: true, output };
  const error = typeof result.error === "string" && result.error !== "" ? result.error : output === "" ? "tool failed" : output;
  return { ok: false, output, error };
}

/** What the model sees as the tool's answer; `text` is the capped output. */
function toolMessageContent(result: ToolResult, text: string): string {
  if (result.ok) return text === "" ? "(no output)" : text;
  const reason =
    typeof result.error === "string" && result.error !== ""
      ? planToolOutputCap(result.error).text
      : text;
  return reason === "" ? "tool failed" : reason;
}

/**
 * Pi pattern: an output-length stop with pending tool calls — fail every call in
 * the turn (truncated args are unsafe) and append synthetic tool results so the
 * model can re-issue them on the next step.
 */
/** Split calls the wire admitted from args truncated mid-stream (interjection residual). */
export function partitionWireCompleteToolCalls(calls: readonly ToolCall[]): {
  ready: ToolCall[];
  incomplete: ToolCall[];
} {
  const ready: ToolCall[] = [];
  const incomplete: ToolCall[] = [];
  for (const call of calls) {
    if (call.toolInputError !== undefined) {
      // Track A: preserve strict finish-parse errors so executeTool returns
      // the structured self-correction tool result with exact error + raw snippet.
      ready.push(call);
      continue;
    }
    const parsed = parseCall(call);
    // A truncated tail is refused for side-effecting tools, but the parser
    // deliberately allows the read-only allowlist (read/grep/glob/repo_map/
    // tool_search/ast_search) to run with the cut-off fields disclosed. Do not
    // re-classify those as incomplete here: the wire split runs before
    // executeTool and would otherwise override the parser's policy.
    if (parsed.truncated === true && !TRUNCATION_TOLERANT_TOOLS.has(call.name)) incomplete.push(call);
    else ready.push(call);
  }
  return { ready, incomplete };
}

async function failTruncatedToolBatch(
  deps: LoopDeps,
  faults: RunFaults,
  calls: ToolCall[],
): Promise<void> {
  for (const call of calls) {
    const message = truncatedToolCallMessage(call.name);
    const result: ToolResult = { ok: false, output: message, error: message };
    emit(deps.callbacks, { type: "tool.card", callId: call.id, name: call.name, args: {}, status: "error" });
    await logEvent(
      deps,
      faults,
      EventTypes.toolResult,
      toolResultEventPayload({
        callId: call.id,
        name: call.name,
        ok: false,
        outputText: message,
        error: message,
        ms: 0,
        truncatedOutput: true,
      }),
      { kind: "tool", id: call.name },
    );
    try {
      deps.store.appendMessage(deps.sessionId, {
        role: "tool",
        content: toolMessageContent(result, message),
        toolCallId: call.id,
        toolName: call.name,
      });
    } catch (err) {
      faults.noteTranscript(call.name, err);
      emit(deps.callbacks, {
        type: "notice",
        message: `tool ${call.name}: could not record truncated-fail result (${errorMessage(err)})`,
      });
    }
  }
}

export function streamFor(sessionId: string): string {
  return `session:${sessionId}`;
}

/**
 * D-6: the one "clarify" path the harness actually has — the final assistant
 * text of a turn that asks the user a question. Pure and bounded: a short text
 * ending in `?` (the last line) yields a display-only prompt for the additive
 * `clarify` RuntimeEvent; everything else yields undefined. This is NOT a
 * kernel event and never changes the durable transcript — it only lets the
 * canonical frame layer avoid re-deriving a question from `assistant.done`.
 */
export function clarifyPromptFor(text: string): string | undefined {
  if (typeof text !== "string") return undefined;
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > 2000) return undefined;
  const lastLine = trimmed.slice(trimmed.lastIndexOf("\n") + 1).trim();
  if (!lastLine.endsWith("?")) return undefined;
  return lastLine;
}

/** lstat that answers undefined for "nothing there", throwing on anything else. */
function lstatOrUndefined(file: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return undefined;
    throw err;
  }
}

/**
 * Persist a planned spill WITHOUT ever following a link. The file name is
 * `sha256(full output)` — model-chosen content, so the model can predict the
 * name and plant a dangling symlink there; a plain writeFileSync (which
 * follows links) then creates the link's target anywhere — the confirmed
 * out-of-workspace `.bashrc` write. The rules:
 *
 *  - lstat first (it sees a dangling link; existsSync does not): anything that
 *    is not a regular file is refused with a typed notice and the run goes on
 *    (spilling is best-effort);
 *  - create with O_CREAT|O_EXCL|O_NOFOLLOW, 0600: even a race that lands
 *    between the lstat and the open cannot follow a link into another path;
 *  - EEXIST re-checks with lstat: an existing regular file under the same
 *    sha256 name already holds exactly these bytes (dedupe, skip); anything
 *    else is refused.
 *
 * Returns the refusal notice, or undefined when the spill was written or
 * already present as a regular file.
 */
export function writeSpillSafely(file: string, contents: string): string | undefined {
  const refusal = `refusing to spill: ${file} is not a regular file`;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
  } catch (err) {
    return `could not spill the full output: ${errorMessage(err)}`;
  }
  let existing: ReturnType<typeof lstatSync> | undefined;
  try {
    existing = lstatOrUndefined(file);
  } catch (err) {
    return `could not spill the full output: ${errorMessage(err)}`;
  }
  if (existing !== undefined) {
    // A regular file under this name is the same bytes by construction: dedupe.
    return existing.isFile() ? undefined : refusal;
  }
  try {
    const fd = openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY, 0o600);
    try {
      writeSync(fd, contents, undefined, "utf8");
    } finally {
      closeSync(fd);
    }
    return undefined;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EEXIST" || code === "ELOOP") {
      // Something appeared between the lstat and the open. Re-check: a regular
      // file is the dedupe case; a link or anything else is refused.
      try {
        const raced = lstatOrUndefined(file);
        if (raced !== undefined && raced.isFile()) return undefined;
        return refusal;
      } catch (again) {
        return `could not spill the full output: ${errorMessage(again)}`;
      }
    }
    return `could not spill the full output: ${errorMessage(err)}`;
  }
}

/** Kernel-routed spill write (ruling 1366): mirrors `writeSpillSafely`
 * refusal semantics; the create lands via kernel fs.write CAS. */
export async function writeSpillSafelyGuarded(
  kernel: KernelClient,
  workspace: string,
  file: string,
  contents: string,
): Promise<string | undefined> {
  const refusal = `refusing to spill: ${file} is not a regular file`;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
  } catch (err) {
    return `could not spill the full output: ${errorMessage(err)}`;
  }
  let existing: ReturnType<typeof lstatSync> | undefined;
  try {
    existing = lstatOrUndefined(file);
  } catch (err) {
    return `could not spill the full output: ${errorMessage(err)}`;
  }
  if (existing !== undefined) {
    return existing.isFile() ? undefined : refusal;
  }
  const rel = path.relative(path.resolve(workspace), file);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    return `could not spill the full output: spill target outside workspace`;
  }
  try {
    const result = await kernel.executeEffect({
      effectId: `spill-write-${randomBytes(8).toString("hex")}`,
      sandboxRoot: workspace,
      dispatch: {
        kind: "fs.write",
        spec: { path: rel, text: contents, expectedPreimageDigest: null },
      },
    });
    if (result.verdict === "settled") return undefined;
    const raced = lstatOrUndefined(file);
    if (raced !== undefined && raced.isFile()) return undefined;
    return `could not spill the full output: kernel write not settled (${result.verdict})`;
  } catch (err) {
    return `could not spill the full output: ${errorMessage(err)}`;
  }
}
/** The spill directory as the marker shows it: relative to the workspace. */
function displaySpillPath(workspace: string): string {
  const relative = path.relative(path.resolve(workspace), workspaceSpillDir(workspace));
  return relative === "" || relative.startsWith("..") ? workspaceSpillDir(workspace) : relative;
}

/* ------------------------------- guard gate ------------------------------- */

/**
 * The approval handler as the gate calls it: the plain ApprovalHandler plus the
 * context the human side needs to scope a grant — the action (its target), the
 * kernel client (to mint a session-scoped lease) and the session id the check
 * speaks for. Extra arguments are invisible to handlers that do not know them.
 */
type ApprovalWithContext = (
  req: ApprovalRequest,
  action?: GuardAction,
  kernel?: KernelClient,
  sessionId?: string,
) => Promise<ApprovalOutcome>;

/**
 * The one place approvals are decided for a turn. Guessing twice about the same
 * action is bad manners (and two prompts for one shell command is a bug), so an
 * action that was allowed stays allowed for the rest of the turn. Under NF-072
 * concurrent batch siblings share this gate, so every decision is serialized
 * and an approval names the action it answers.
 *
 * The cache key is the action's full context: kind + target + the effective cwd
 * it was admitted for (or the scope, when no cwd is attached). A digest-less
 * tool-level check never inherits an approval from a different cwd — it either
 * rides the loop decision of the call it belongs to (`check(action, parent)`)
 * or matches an entry recorded under its own context.
 */
export class GuardGate {
  /**
   * family (`kind\0target\0context`) -> intent digest -> decision. The intent
   * digest is the call's canonical arguments digest; "" is a tool-level check
   * (the tool admitting the call the loop already decided).
   */
  private readonly resolved = new Map<string, Map<string, { leaseId?: string }>>();
  private pending: GuardAction | null = null;
  /** One decision at a time: concurrent batch siblings are serialized here. */
  private mutex: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly workspace: string,
    private readonly kernel: KernelClient,
    private readonly leases: Lease[],
    private readonly handler: () => ApprovalHandler,
    /** The session every check from this gate speaks for (owner-scoped leases). */
    private readonly sessionId?: string,
    /**
     * The permission mode (permission-mode.ts): a layer ABOVE the kernel guard
     * that can refuse (read-only) or answer an ask (accept-edits). It never
     * turns a kernel deny into anything else.
     */
    private readonly mode?: PermissionMode,
    private readonly autonomyPreset?: string,
    /** Optional once-per-gate honesty notice (G1 legacy wire; ruling 716). */
    private readonly onG1WireHonesty?: (message: string) => void,
  ) {}

  private g1LegacyWireNoticed = false;

  private familyOf(action: GuardAction): string {
    return `${action.kind}\u0000${action.target}\u0000${this.contextOf(action)}`;
  }

  /**
   * The effective context of a check: the cwd the action is admitted for when
   * the caller attached one, else the action's scope. Two checks that differ
   * only in cwd therefore never share a cached approval.
   */
  private contextOf(action: GuardAction): string {
    const cwd = action.detail?.cwd;
    if (typeof cwd === "string" && cwd !== "") return `cwd:${cwd}`;
    return `scope:${scopeFor(action, this.workspace)}`;
  }

  /** The full-intent digest the caller attached; "" when it attached none. */
  private static intentOf(action: GuardAction): string {
    const digest = action.detail?.argsDigest;
    return typeof digest === "string" && digest !== "" ? digest : "";
  }

  /**
   * A cached decision for the action, under an EXACT (family, intent) match.
   * A digest-less check (intent "") matches only an entry recorded for a
   * digest-less check of the same kind+target+context — it never inherits an
   * admission made for different arguments. That inheritance was the finding:
   * approving a write of f.txt with content A let a digest-less write of f.txt
   * with content B run with no ask (the code_mode bridge calls ctx.guard with
   * no digest). A check that knows its arguments must carry their canonical
   * digest; a check that does not gets a fresh evaluation.
   */
  private cached(action: GuardAction): { leaseId?: string; consumed?: boolean } | undefined {
    const family = this.resolved.get(this.familyOf(action));
    if (family === undefined) return undefined;
    return family.get(GuardGate.intentOf(action));
  }

  private remember(action: GuardAction, entry: { leaseId?: string; consumed?: boolean }): void {
    const family = this.familyOf(action);
    let bucket = this.resolved.get(family);
    if (bucket === undefined) {
      bucket = new Map();
      this.resolved.set(family, bucket);
    }
    bucket.set(GuardGate.intentOf(action), entry);
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.mutex.then(task, task);
    this.mutex = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Decide one action. A tool-level check passes the loop action it belongs to
   * as `parent`: the decision for that exact full-intent admission is reused
   * when the check admits the SAME kind and target, so a sibling — or a stale
   * entry from another cwd — can never answer for this call, and a different
   * action can never ride it. Without a matching parent, a check answers only
   * for its own exact intent (see cached): no digest, no reuse.
   */
  async check(action: GuardAction, parent?: GuardAction): Promise<GuardDecision> {
    return this.serialize(async () => {
      // The mode narrows first: a refused kind never reaches the cache or the kernel.
      const refused = modeRefusal(this.mode, action);
      if (refused !== undefined) return { decision: "deny" as const, reason: refused };
      // A tool-level check rides the loop decision only for the action the loop
      // actually admitted: same kind AND same target. A check for a different
      // action is never answered by the parent's admission — that is the same
      // class of inheritance the family cache must not allow (finding 11), and
      // it is how a code_mode bridge call is decided on its own merits.
      const rides =
        parent !== undefined && parent.kind === action.kind && parent.target === action.target ? parent : undefined;
      const cached = (rides !== undefined ? this.cached(rides) : undefined) ?? this.cached(action);
      if (cached) {
        if (action.kind === "fs.write" && cached.leaseId && !cached.consumed) {
          cached.consumed = true;
          let recheck: GuardDecision;
          try {
            recheck = await this.kernel.checkGuard(action, scopeFor(action, this.workspace), this.leases, this.sessionId);
          } catch (err) {
            return { decision: "deny" as const, reason: `guard unavailable: ${errorMessage(err)}` };
          }
          if (!guardEffectivelyAllows(recheck)) {
            if (recheck.decision === "ask") this.pending = action;
            return recheck;
          }
        }
        return { decision: "ask" as const, g1: "ask" as const, reason: "already allowed in this turn", leaseId: cached.leaseId ?? "turn-cached" };
      }
      let decision: GuardDecision;
      try {
        decision = await this.kernel.checkGuard(action, scopeFor(action, this.workspace), this.leases, this.sessionId);
      } catch (err) {
        // Fail closed: an unreachable guard is a deny, never a silent allow.
        return { decision: "deny" as const, reason: `guard unavailable: ${errorMessage(err)}` };
      }
      const g1Notice = guardG1LegacyWireMismatchNotice(decision);
      if (g1Notice !== undefined && this.onG1WireHonesty !== undefined && !this.g1LegacyWireNoticed) {
        this.g1LegacyWireNoticed = true;
        this.onG1WireHonesty(g1Notice);
      }
      if (decision.decision === "ask" && !guardEffectivelyAllows(decision)) this.pending = action;
      else if (guardEffectivelyAllows(decision)) this.remember(action, { leaseId: decision.leaseId });
      return decision;
    });
  }

  /**
   * Approve `req`, naming the action it answers when the caller knows it. With
   * concurrent siblings each holding a pending ask, the answer must name its
   * question; `pending` is only the fallback for callers that cannot (the
   * legacy single-slot behaviour).
   */
  async approve(req: ApprovalRequest, action?: GuardAction): Promise<boolean> {
    return this.serialize(() => this.approveNow(req, action));
  }

  private async approveNow(req: ApprovalRequest, action?: GuardAction): Promise<boolean> {
    const waiting = action ?? this.pending ?? undefined;
    let ok = false;
    // Advisory guardian (docs/28 ruling 60): runs only on an ASKED action. It
    // annotates the prompt; with HORIZON_GUARDIAN=enforce a deny refuses. It
    // can never grant, and a kernel deny never reaches here.
    if (waiting) {
      try {
        const review = await reviewAction(proposedFromGuardAction(req.kind, waiting), req.title, deterministicClassifier, { mode: guardianModeFromEnv() });
        if (review.blocked) {
          if (this.pending !== null && this.pending === waiting) this.pending = null;
          return false;
        }
        const line = guardianLine(review);
        if (line !== undefined) req = { ...req, guardian: line };
      } catch {
        // Advisory mode is fail-open: a guardian failure never changes the
        // decision. ENFORCE mode is fail-CLOSED (ruling 66(b)): the guardian
        // could not judge the action, so the ask is refused, not waved on.
        if (guardianModeFromEnv() === "enforce") {
          if (this.pending !== null && this.pending === waiting) this.pending = null;
          return false;
        }
      }
    }
    // accept-edits answers an in-workspace fs.write ask. Reached only after the
    // kernel said "ask" and AFTER the guardian above, so HORIZON_GUARDIAN=enforce
    // refuses here too (a deny returns before approve is ever called).
    const tier = envelopeTierForAutonomyName(this.autonomyPreset);
    if (
      envelopeAutoApproves(tier, this.mode, waiting, this.workspace, pathInsideWorkspace) ||
      permissionModeAutoApproves(tier, this.mode, waiting, this.workspace, pathInsideWorkspace)
    ) {
      this.remember(waiting as GuardAction, { leaseId: undefined });
      if (this.pending !== null && this.pending === waiting) this.pending = null;
      return true;
    }
    try {
      // The handler sees the action so an "always" answer can be scoped to its
      // target, and the kernel client so the lease is minted for THIS session:
      // a child session's checks never inherit it (docs/09 R-tools-32).
      const rawOutcome = await (this.handler() as unknown as ApprovalWithContext)(
        req,
        waiting,
        this.kernel,
        this.sessionId,
      );
      const outcome = normalizeApprovalOutcome(rawOutcome);
      if (outcome.decision === "approved") {
        ok = true;
      } else if (outcome.decision === "rejected_with_steering") {
        throw new PermissionCorrectedError(outcome.feedback, {
          kind: waiting?.kind ?? req.kind,
          target: waiting?.target ?? req.detail,
        });
      } else {
        ok = false;
      }
    } catch (err) {
      if (isPermissionDeclinedError(err) || isPermissionCorrectedError(err)) {
        if (this.pending !== null && this.pending === waiting) this.pending = null;
        throw err;
      }
      ok = false;
    }
    if (ok && waiting) {
      this.remember(waiting, { leaseId: undefined });
    }
    if (this.pending !== null && this.pending === waiting) this.pending = null;
    return ok;
  }

  /** The lease that covered this action, when the kernel granted one. */
  leaseFor(action: GuardAction): string | undefined {
    return this.cached(action)?.leaseId;
  }

  /**
   * Record a human-approved action as allowed for this turn (ruling 577).
   * Used after a single multi-resource ask so sibling targets do not re-prompt
   * inside the tool via `ctx.guard` / `ctx.approve`.
   */
  markAllowed(action: GuardAction, leaseId?: string): void {
    this.remember(action, { leaseId });
    if (this.pending !== null && this.pending === action) this.pending = null;
  }

  async consumeKernelLease(action: GuardAction): Promise<void> {
    const cached = this.cached(action);
    if (cached && cached.leaseId && !cached.consumed) {
      cached.consumed = true;
      try {
        await this.kernel.checkGuard(action, scopeFor(action, this.workspace), this.leases, this.sessionId);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * P0-1 (ruling 909): the admission for a hook PROCESS. A hook is user-configured
 * (hooks.json is the human's standing authorization), so a policy ASK does not
 * prompt for every hook; a policy DENY does stop it before any child exists.
 * The decision is the kernel's, never the hook's own.
 */
export function hookSpawnAdmission(gate: GuardGate) {
  return async (hook: { point: string; index: number; command: string; args: readonly string[] }) => {
    const action: GuardAction = {
      kind: "spawn",
      target: `hook ${hook.point} ${hook.index} ${hook.command}`,
    };
    try {
      const decision = await gate.check(action);
      if (decision.decision === "deny") {
        return { allow: false, reason: decision.reason ?? "denied by policy" };
      }
      return { allow: true };
    } catch (err) {
      return { allow: false, reason: `guard unavailable: ${errorMessage(err)}` };
    }
  };
}

/** Resolve configured MCP stdio launch for a server id (user+workspace config). */
export function mcpServerLaunchSpec(
  serverId: string,
  workspace: string,
  env: NodeJS.ProcessEnv = process.env,
): { command: string[]; env?: Record<string, string>; cwd?: string } | undefined {
  const home = (env.HOME ?? env.USERPROFILE ?? "").trim() || homedir();
  const cfg = loadConfig(env, defaultConfigPath(home), workspace);
  const server = cfg.mcp?.servers?.find((s) => s.id === serverId);
  if (server === undefined || typeof server.command !== "string" || server.command.trim() === "") {
    return undefined;
  }
  const command = [server.command, ...(Array.isArray(server.args) ? server.args.map(String) : [])];
  if (command.some((part) => part.trim() === "")) return undefined;
  const childEnv =
    server.env !== undefined &&
    typeof server.env === "object" &&
    !Array.isArray(server.env) &&
    Object.entries(server.env).every(([k, v]) => typeof k === "string" && typeof v === "string")
      ? Object.fromEntries(Object.entries(server.env).map(([k, v]) => [k, String(v)]))
      : undefined;
  const cwd = typeof server.cwd === "string" && server.cwd.trim() !== "" ? server.cwd.trim() : undefined;
  return {
    command,
    ...(childEnv && Object.keys(childEnv).length > 0 ? { env: childEnv } : {}),
    ...(cwd ? { cwd } : {}),
  };
}

/** @deprecated Prefer mcpServerLaunchSpec — command-only helper kept for call sites. */
export function mcpServerCommandArgv(
  serverId: string,
  workspace: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] | undefined {
  return mcpServerLaunchSpec(serverId, workspace, env)?.command;
}

export type KernelMcpRefuseRoute =
  | { kind: "stdio-executed"; output: string }
  | { kind: "metadata-admitted"; notice: string };

/**
 * P0-1 / rulings 985, 986, and 987: under EXTENDED, route an MCP tool via
 * kernel OwnerLog on the EffectHost refuse path. When user/workspace config
 * names a stdio `command` for the server, live tools/call (986); otherwise
 * metadata-admit only (985). Never restores ambient Bun MCP (977).
 */
export async function tryKernelMcpOnEffectHostRefuse(
  deps: { kernel: KernelClient; workspace: string; sessionId: string },
  toolName: string,
  args: Record<string, unknown>,
  effectId: string,
  opts?: { admittedByLoop?: true },
): Promise<KernelMcpRefuseRoute | undefined> {
  if (opts?.admittedByLoop !== true) return undefined;
  if ((process.env.HZ_EFFECT_HOST_KERNEL_EXTENDED ?? "").trim() !== "1") return undefined;
  if (!isMcpToolName(toolName)) return undefined;
  const admission = mcpAdmissionFor(toolName);
  if (admission === undefined) return undefined;
  const sep = admission.target.indexOf(":");
  if (sep < 1) return undefined;
  const serverId = admission.target.slice(0, sep);
  const mcpTool = admission.target.slice(sep + 1);
  if (!serverId || !mcpTool) return undefined;
  if ((await deps.kernel.start()) !== "trusted") return undefined;
  const launch = mcpServerLaunchSpec(serverId, deps.workspace);
  const routed = await tryKernelMcpInvokeRoute(
    deps.kernel,
    deps.workspace,
    effectId,
    {
      serverId,
      toolName: mcpTool,
      args,
      ...(launch?.command ? { command: launch.command } : {}),
      ...(launch?.env ? { env: launch.env } : {}),
      ...(launch?.cwd ? { cwd: launch.cwd } : {}),
    },
    { sessionId: deps.sessionId, admittedByLoop: true },
  );
  if (routed === undefined || !routed.result.ok) return undefined;
  if (launch?.command && routed.result.output.includes("stdio-executed")) {
    return {
      kind: "stdio-executed",
      output: `${EFFECT_HOST_KERNEL_MCP_STDIO_EXECUTED_NOTICE}\n${routed.result.output}`,
    };
  }
  return {
    kind: "metadata-admitted",
    notice: EFFECT_HOST_KERNEL_MCP_METADATA_ADMITTED_LIVE_EXECUTE_OPEN_NOTICE,
  };
}

/**
 * P0-1 / ruling **985**: metadata-admit notice fragment (no live execute).
 * Prefer `tryKernelMcpOnEffectHostRefuse` for the full EXTENDED route (**987**).
 */
export async function maybeKernelMcpMetadataAdmitOnRefuse(
  deps: { kernel: KernelClient; workspace: string; sessionId: string },
  toolName: string,
  args: Record<string, unknown>,
  effectId: string,
): Promise<string | undefined> {
  const routed = await tryKernelMcpOnEffectHostRefuse(deps, toolName, args, effectId);
  if (routed?.kind === "metadata-admitted") return routed.notice;
  return undefined;
}

/**
 * P0-1 / ruling **984**: hooks.json under EffectHost + EXTENDED runs through
 * kernel `hook.exec` with the JSON-line stdin payload. Fail-closed when the
 * kernel is untrusted or the route is undefined — never ambient Bun.
 */
export function makeKernelHookExec(deps: {
  kernel: KernelClient;
  workspace: string;
  sessionId: string;
}): KernelHookExec {
  let seq = 0;
  return async ({ hook, inputLine }) => {
    if ((await deps.kernel.start()) !== "trusted") {
      return {
        kind: "failure",
        error: "kernel hook.exec unavailable (Rust kernel not trusted; ambient Bun hooks stay suppressed)",
      };
    }
    seq += 1;
    const routed = await tryKernelHookExecRoute(
      deps.kernel,
      deps.workspace,
      `hook-${hook.point}-${hook.index}-${seq}`,
      {
        argv: [hook.command, ...hook.args],
        point: hook.point,
        index: hook.index,
        stdin: inputLine,
      },
      { sessionId: deps.sessionId, admittedByLoop: true },
    );
    if (routed === undefined) {
      return {
        kind: "failure",
        error: "kernel hook.exec skipped (EXTENDED unset or invalid argv/stdin; ambient Bun hooks stay suppressed)",
      };
    }
    if (!routed.result.ok) {
      return {
        kind: "failure",
        error: routed.result.error ?? routed.result.output ?? "kernel hook.exec refused",
      };
    }
    return { kind: "ok", stdout: routed.result.output };
  };
}

/* --------------------- NF-073: the budget ceiling --------------------- */

export type BudgetStop = "steps" | "tokens" | "wall_clock";

export interface BudgetCountdown {
  steps?: number; // remaining steps, omitted when unlimited
  tokens?: number; // remaining tokens, omitted when unlimited
  wallMs?: number; // remaining wall clock, omitted when unlimited
}

/**
 * The spend ceiling for one run tree (NF-073). The main turn and every subagent
 * it spawns draw from the same ledger — a child gets its own slice via child()
 * but still checks and charges its parent — so a batch of children can never
 * spend past the ceiling the human set. Every mutation is serialized on a
 * promise-chain mutex: two concurrent children cannot both pass the last slot.
 */
export class BudgetLedger {
  private stepsUsed = 0;
  private tokensUsed = 0;
  private readonly startedAt: number;
  private mutex: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly limits: RunBudget,
    private readonly parent?: BudgetLedger,
    private readonly clock: () => number = () => performance.now(),
  ) {
    this.startedAt = this.clock();
  }

  private serialize<T>(task: () => T): Promise<T> {
    const run = this.mutex.then(task, task);
    this.mutex = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** One child slice: checks the parent first, charges both. */
  child(limits: RunBudget): BudgetLedger {
    return new BudgetLedger(limits, this, this.clock);
  }

  private rootLedger(): BudgetLedger {
    let cur: BudgetLedger = this;
    while (cur.parent) cur = cur.parent;
    return cur;
  }

  private checkSync(): BudgetStop | undefined {
    if (this.parent) {
      const fromParent = this.parent.checkSync();
      if (fromParent) return fromParent;
    }
    const maxSteps = this.limits.maxSteps ?? 0;
    const maxTokens = this.limits.maxTokens ?? 0;
    const maxWallMs = this.limits.maxWallMs ?? 0;
    if (maxSteps > 0 && this.stepsUsed >= maxSteps) return "steps";
    if (maxTokens > 0 && this.tokensUsed >= maxTokens) return "tokens";
    if (maxWallMs > 0 && this.clock() - this.startedAt >= maxWallMs) return "wall_clock";
    return undefined;
  }

  private chargeStepSync(): void {
    this.stepsUsed += 1;
    if (this.parent) this.parent.chargeStepSync();
  }

  private chargeTokensSync(amount: number): void {
    this.tokensUsed += amount;
    if (this.parent) this.parent.chargeTokensSync(amount);
  }

  /** The single sentinel check: consulted before every provider dispatch. */
  check(): Promise<BudgetStop | undefined> {
    return this.rootLedger().serialize(() => this.checkSync());
  }

  /** Atomically check the full parent->child chain and reserve one step (closes TOCTOU). */
  tryReserveStep(): Promise<BudgetStop | undefined> {
    return this.rootLedger().serialize(() => {
      const stop = this.checkSync();
      if (stop !== undefined) return stop;
      this.chargeStepSync();
      return undefined;
    });
  }

  /** Charge one dispatch; a billed-but-failed turn is still charged. */
  async chargeStep(): Promise<void> {
    await this.rootLedger().serialize(() => {
      this.chargeStepSync();
    });
  }

  /** Charge reported usage; zero/absent usage adds nothing extra. */
  async chargeTokens(n: number): Promise<void> {
    const amount = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    if (amount === 0) return;
    await this.rootLedger().serialize(() => {
      this.chargeTokensSync(amount);
    });
  }

  consumed(): { steps: number; tokens: number; wallMs: number } {
    return {
      steps: this.stepsUsed,
      tokens: this.tokensUsed,
      wallMs: Math.max(0, this.clock() - this.startedAt),
    };
  }

  /** What remains, limited dimensions only (rendered into the step prompt). */
  countdown(): BudgetCountdown {
    const out: BudgetCountdown = {};
    const remaining = (max: number | undefined, used: number): number | undefined =>
      max !== undefined && max > 0 ? Math.max(0, max - used) : undefined;
    const minDefined = (a: number | undefined, b: number | undefined): number | undefined => {
      if (a === undefined) return b;
      if (b === undefined) return a;
      return Math.min(a, b);
    };
    const parentCountdown = this.parent?.countdown();
    const steps = minDefined(remaining(this.limits.maxSteps, this.stepsUsed), parentCountdown?.steps);
    const tokens = minDefined(remaining(this.limits.maxTokens, this.tokensUsed), parentCountdown?.tokens);
    const wall = minDefined(remaining(this.limits.maxWallMs, this.clock() - this.startedAt), parentCountdown?.wallMs);
    if (steps !== undefined) out.steps = steps;
    if (tokens !== undefined) out.tokens = tokens;
    if (wall !== undefined) out.wallMs = wall;
    return out;
  }
}

/** "Budget remaining: 12 steps, ~8m30s." — only the limited dimensions. */
export function budgetCountdownLine(countdown: BudgetCountdown): string {
  const parts: string[] = [];
  if (countdown.steps !== undefined) parts.push(`${countdown.steps} step${countdown.steps === 1 ? "" : "s"}`);
  if (countdown.tokens !== undefined) parts.push(`${countdown.tokens.toLocaleString("en-US")} tokens`);
  if (countdown.wallMs !== undefined) {
    const seconds = Math.ceil(countdown.wallMs / 1000);
    const minutes = Math.floor(seconds / 60);
    parts.push(minutes > 0 ? `~${minutes}m${String(seconds % 60).padStart(2, "0")}s` : `~${seconds}s`);
  }
  return parts.length === 0 ? "" : `Budget remaining: ${parts.join(", ")}.`;
}

/**
 * Canonical exit code for a run outcome (docs/14 §3.2) — the ONE table every
 * surface maps through (S16 forbids restating it, so a surface that computes
 * its own is a defect by construction).
 *
 *   0 success · 1 error · 2 usage · 3 fail-closed/UNKNOWN · 4 policy denial ·
 *   5 budget exhaustion · 130 SIGINT · 143 SIGTERM
 *
 * The signal codes are the caller's to add: this maps a run outcome, and a run
 * killed by a signal may not have produced one.
 */
export function exitCodeFor(exit: RunExit | undefined): number {
  if (!exit) return 0;
  switch (exit.terminal) {
    case "succeeded":
      return 0;
    case "budget_exhausted":
    case "timeout":
      return 5;
    case "cancelled":
    case "interrupted":
      return 130;
    case "denied":
      // Policy said no: distinct from an error, and never reported as success.
      return 4;
    case "unknown":
      // Fail-closed: the effect cannot be proven to have happened or not.
      return 3;
    default:
      // failed — provider, tool, storage or internal error.
      return 1;
  }
}

/* ------------------------------ the turn ------------------------------ */

export interface LoopDeps {
  workspace: string;
  sessionId: string;
  model: string;
  provider: Provider;
  /** OpenAI-compatible endpoint root for provider quirks preview (docs/33 §5.10). */
  providerBaseUrl?: string;
  kernel: KernelClient;
  store: SessionStore;
  signal: AbortSignal;
  callbacks: RuntimeCallbacks;
  /** Session-scoped leases (grantLease) consulted by every guard check. */
  sessionLeases: Lease[];
  /** Instance-level approval handler; falls back to the process-wide one. */
  approve?: ApprovalHandler;
  /** Extra system-prompt section for this run (skills). Appended after the base. */
  systemExtra?: string;
  /**
   * HorizonCode incremental environment deltas: a per-runtime slot that remembers the
   * first turn's environment. Later turns send only changed fields. Absent =
   * legacy behaviour (full block on every dispatch).
   */
  promptEnvironmentSlot?: { current?: EnvironmentInfo; turns?: number };
  /** Replaces the base system prompt entirely (the subagent's focused prompt). */
  systemOverride?: string;
  /** Restricts which tools this run may see and call (the subagent excludes itself). */
  toolFilter?: (name: string) => boolean;
  /** Provider-call ceiling for this run; defaults to MAX_PROVIDER_CALLS. */
  maxProviderCalls?: number;
  /** NF-073 run budget (0 or absent per dimension = unlimited); used when `ledger` is absent. */
  budget?: RunBudget;
  /** NF-073 shared spend ceiling for a run tree; a passed ledger wins over `budget`. */
  ledger?: BudgetLedger;
  /** Nested delegation runner (the `agent` tool); absent in child runs. */
  delegate?: DelegateRunner;
  /**
   * Plan mode (the user's toggle): `write`/`edit` calls stage a diff the user
   * reviews with /changes and applies with /apply; shell, undo, preview, agent
   * and code_mode are refused; read-only tools are unaffected.
   */
  planMode?: boolean;
  /**
   * Permission mode (permission-mode.ts), read-only or accept-edits; `plan` is
   * carried by `planMode` above. Narrows/auto-answers above the kernel guard.
   */
  permissionMode?: PermissionMode;
  /** Config autonomy preset id (`autonomy-envelope.ts` tier for GuardGate). */
  autonomy?: string;
  /** Loaded hooks (tests inject; absent = loaded once per run from config). */
  hooks?: HooksConfig;
  /** User-config workspace hook trust list (docs/33 §6.2). */
  trustedWorkspaceHooks?: string[];
  /** NF-074: catalog-resolved context window; falls back to `windowForModel`. */
  contextWindowTokens?: number;
  /** C-11 reduced: explicit thinking effort for this turn (no auto classifier). */
  thinkingEffort?: ThinkingRung;
  /** Group B/course (ruling 847 / ruling 855): bounded thinking-token accumulator. */
  thinkingBudget?: ThinkingBudget;
  /**
   * H-1 / ruling 472: catalog `accepts_settings` for this model. When set
   * (including `[]`), unsupported optional params such as `reasoning_effort`
   * are stripped before the provider wire. `undefined` = unknown / permissive.
   */
  acceptsSettings?: string[];
  /**
   * H-1: when false, force-send unsupported settings (`HZ_CHECK_MODEL_ACCEPTS_SETTINGS=0`).
   * Default-on when omitted.
   */
  checkAcceptsSettings?: boolean;
  /**
   * Tier-3 speculative execution (docs/28 ruling 47; wired ruling 668): OFF BY
   * DEFAULT — enable with `HZ_SPECULATIVE_EXECUTION=1` or this field. When on,
   * side-effect-free reads may start during the provider stream; kept results
   * replace the batch `executeTool` path when fingerprints match.
   */
  speculativeExecution?: boolean;
  /**
   * Opt-in LLM semantic compaction for elided history (ruling 685): OFF BY
   * DEFAULT — enable with `HZ_LLM_COMPACTION=1` or this field. One weak-or-main
   * provider call per compaction; fails closed to deterministic `summariseElided`.
   */
  llmCompaction?: boolean;
  /** Runtime/TUI hook for `ask_user`; falls back to approve when absent. */
  askUser?: AskUserHandler;
  /**
   * Mid-turn steering buffer (internal design spec §8 #8): drained at step boundaries into
   * synthetic user messages. Absent = no interjection path (subagents, tests).
   */
  interjection?: InterjectionBuffer;
  /** EffectHost precursor ledger for this run (allow → execute → observe). */
  effectHost?: EffectHost;
  /**
   * P0-1 / ruling **984**: when EffectHost-on + EXTENDED restores hooks.json,
   * the loop installs a kernel `hook.exec` runner here (stdin JSON-line). Absent
   * under ambient Bun or when hooks remain suppressed.
   */
  kernelHookExec?: KernelHookExec;
  /** NF-071 durable admission row for the current user turn (when set). */
  admissionId?: string;
  /**
   * C-13 (ruling 363 residual): the session that OWNS `admissionId`. A delegated
   * child turn runs under its own `sessionId` but must be admitted into the
   * PARENT's FIFO, so the dispatch refusal checks the id against this session
   * instead of `deps.sessionId`. Defaults to `deps.sessionId` when omitted.
   */
  admissionOwnerSessionId?: string;
  /** Optional override for the last assistant turn timestamp (ms) used by cold-path micro-compaction. */
  lastAssistantTsMs?: number;
  /** Optional idle-gap threshold in minutes for cold-path micro-compaction (overrides env/default). */
  microCompactGapThresholdMinutes?: number;
  /**
   * Max in-loop retries for retryable mid-stream / provider errors (`TRANSIENT`,
   * `RATE_LIMIT`, `OVERLOADED`) before failing the turn. Defaults to
   * `HZ_LOOP_TRANSIENT_RETRIES` or `4`. Set `0` to fail immediately.
   */
  maxTransientRetries?: number;
  /** Optional backoff schedule (ms) for in-loop transient retries (used by tests/overrides). */
  transientRetryDelaysMs?: readonly number[];
  /** Optional callback receiving content-addressable instruction sections once assembled for this turn. */
  onInstructionsAssembled?: (sections: readonly InstructionSectionInput[]) => Promise<void> | void;
}

const DEFAULT_LOOP_TRANSIENT_RETRIES = 4;
const DEFAULT_LOOP_TRANSIENT_DELAYS_MS: readonly number[] = [3_000, 8_000, 18_000, 35_000];

function resolveLoopTransientRetries(explicit?: number): number {
  if (typeof explicit === "number" && Number.isFinite(explicit) && explicit >= 0) {
    return Math.floor(explicit);
  }
  const raw = process.env.HZ_LOOP_TRANSIENT_RETRIES;
  if (typeof raw === "string" && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
  }
  return DEFAULT_LOOP_TRANSIENT_RETRIES;
}

function loopTransientRetryDelayMs(
  attempt: number,
  explicitSchedule?: readonly number[],
): number {
  const schedule =
    explicitSchedule && explicitSchedule.length > 0
      ? explicitSchedule
      : DEFAULT_LOOP_TRANSIENT_DELAYS_MS;
  const idx = Math.min(Math.max(0, attempt - 1), schedule.length - 1);
  return Math.max(0, Math.floor(schedule[idx] ?? 3_000));
}

/** Read the newest assistant message timestamp (ms) from SQLite for cold-path micro-compaction. */
function lastAssistantTimestampMs(store: SessionStore, sessionId: string): number | undefined {
  try {
    const db = (store as { db?: { query?: (sql: string) => { get: (...args: unknown[]) => unknown } } }).db;
    if (!db || typeof db.query !== "function") return undefined;
    const row = db
      .query("SELECT ts FROM messages WHERE session_id = ? AND role = 'assistant' ORDER BY ts DESC, rowid DESC LIMIT 1")
      .get(sessionId) as { ts?: unknown } | null | undefined;
    if (typeof row?.ts !== "string" || row.ts === "") return undefined;
    const parsed = Date.parse(row.ts);
    return Number.isFinite(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Resolve cold-path micro-compact idle gap threshold in minutes. */
function resolveMicroCompactGapThresholdMinutes(deps: LoopDeps): number {
  if (
    typeof deps.microCompactGapThresholdMinutes === "number" &&
    Number.isFinite(deps.microCompactGapThresholdMinutes) &&
    deps.microCompactGapThresholdMinutes >= 0
  ) {
    return deps.microCompactGapThresholdMinutes;
  }
  const raw = process.env.HZ_MICRO_COMPACT_GAP_MINUTES;
  if (typeof raw === "string" && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_GAP_THRESHOLD_MINUTES;
}

/** Drain pending interjections into the transcript at a safe step boundary. */
export function drainInterjectionsAtSafePoint(deps: LoopDeps, faults: RunFaults): boolean {
  const buffer = deps.interjection;
  if (buffer === undefined || buffer.isEmpty()) {
    try {
      if (deps.store?.db && pendingSteeringCount(deps.store.db, deps.sessionId) > 0) {
        if (deps.signal?.aborted) return false;
        const durableRows = drainSteering(deps.store.db, deps.sessionId);
        let durableDelivered = false;
        for (const d of durableRows) {
          const modelText =
            d.framing === "interrupt" ? formatSystemInterruptSteer(d.text) : formatInterjection(d.text);
          try {
            deps.store.appendMessage(deps.sessionId, { role: "user", content: modelText });
            durableDelivered = true;
            emit(deps.callbacks, { type: "interjection.admitted", text: d.text });
          } catch (err) {
            faults.noteTranscript("interjection", err);
            break;
          }
        }
        if (durableDelivered) {
          emit(deps.callbacks, {
            type: "notice",
            message:
              backgroundSteerNotice() ??
              (durableRows.length === 1
                ? "mid-turn steer: delivered your message at a step boundary"
                : `mid-turn steer: delivered ${durableRows.length} messages at a step boundary`),
          });
        }
        return durableDelivered;
      }
    } catch {
      /* best-effort durable steering drain; ignore when DB/table is absent */
    }
    return false;
  }
  const drained = drainFormattedWithRows(buffer);
  if (drained.length === 0) return false;
  let delivered = false;
  for (let i = 0; i < drained.length; i += 1) {
    const { row } = drained[i]!;
    try {
      if (deps.signal?.aborted) throw new Error("cancelled before transcript append");
      deps.store.appendMessage(deps.sessionId, { role: "user", content: row.contentParts ?? row.modelText });
      delivered = true;
      emit(deps.callbacks, { type: "interjection.admitted", text: row.displayText });
    } catch (err) {
      faults.noteTranscript("interjection", err);
      // Restore the undelivered tail WITH original framing; already-delivered
      // rows are never re-delivered.
      buffer.restoreFront(drained.slice(i).map(({ entry }) => entry));
      break;
    }
  }
  if (delivered) {
    try {
      if (deps.store?.db && pendingSteeringCount(deps.store.db, deps.sessionId) > 0) {
        drainSteering(deps.store.db, deps.sessionId);
      }
    } catch {
      /* best-effort durable queue sync */
    }
    // C-7 / 490: a steer racing an auto-backgrounded command is admitted here,
    // at the next step boundary, with a notice that says the process is still
    // running. backgroundSteerNotice never signals/kills the child.
    emit(deps.callbacks, {
      type: "notice",
      message:
        backgroundSteerNotice() ??
        (drained.length === 1
          ? "mid-turn steer: delivered your message at a step boundary"
          : `mid-turn steer: delivered ${drained.length} messages at a step boundary`),
    });
  }
  return delivered;
}

/**
 * Build the speculation host for one turn: the `run` callback is the ONLY way a
 * speculative effect physically happens, and it goes through the SAME guarded
 * executeTool path (admissionFor -> gate.check -> tool.execute). A speculated
 * read is therefore a guarded fs.read — the coordinator never touches fs and
 * never bypasses the guard. Used only when `deps.speculativeExecution === true`.
 */
export function buildSpeculationHost(
  deps: LoopDeps,
  gate: GuardGate,
  faults: RunFaults,
): SpeculativeHost {
  // A speculative run must have no user-visible side effects ahead of commit:
  // user hooks are skipped (`state: "none"`) and an `ask` decision is DECLINED
  // without prompting (the gate's approve is replaced; every other gate method
  // is the real, guarded one). The guard check itself is never skipped.
  const hooks: HooksConfig = { state: "none" };
  const speculativeGate = new Proxy(gate, {
    get(target, prop) {
      if (prop === "approve") return async (): Promise<boolean> => false;
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  // Speculative execution is not a committed effect: its allow/execute steps
  // must never land in the real EffectHost (they would dangle as UNKNOWN when
  // the prefetched call is later settled under its own effect id, or when the
  // speculation is discarded). Reads delegate to the real host so reconcile
  // latches still gate; writes go to an in-memory scratch host that is thrown
  // away. The committed call records its own single effect in runToolCall.
  const scratchHost = deps.effectHost === undefined ? undefined : new EffectHost();
  const effectHostProxy =
    deps.effectHost === undefined || scratchHost === undefined
      ? undefined
      : (new Proxy(deps.effectHost, {
          get(target, prop) {
            if (prop === "begin" || prop === "recordAllow" || prop === "recordExecute" ||
                prop === "recordObserve" || prop === "persistRecord" || prop === "replaceRecord" ||
                prop === "hydrate") {
              const fn = Reflect.get(scratchHost, prop) as unknown;
              return typeof fn === "function" ? (fn as (...a: unknown[]) => unknown).bind(scratchHost) : fn;
            }
            const value = Reflect.get(target, prop, target) as unknown;
            return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
          },
        }) as EffectHost);
  const specDeps = effectHostProxy === undefined ? deps : { ...deps, effectHost: effectHostProxy };
  return {
    async run(candidate: SpeculativeToolCandidate): Promise<SpeculativeRunResult> {
      const call: ToolCall = { id: candidate.id, name: candidate.name, arguments: JSON.stringify(candidate.args) };
      const parsed = parseCall(call);
      // Route through executeTool so admissionFor -> gate.check -> tool.execute
      // happens exactly as it would for a non-speculative call.
      const specEffectId = createEffectId();
      effectHostProxy?.begin(specEffectId, call.name, call.id, deps.sessionId);
      const executed = await executeTool(specDeps, speculativeGate, call, parsed, faults, hooks, specEffectId);
      return { ok: executed.result.ok, output: executed.result.output, error: executed.result.error };
    },
  };
}

/**
 * The speculable candidates in a committed segment, in order, each with its
 * normalized effect. A call whose tool is not provably side-effect-free
 * (speculationEffectForToolCall returns undefined) is omitted — it is NEVER
 * speculated. Used only when speculative execution is enabled.
 */
export function speculativeCandidatesFor(calls: ToolCall[], workspace: string): SpeculativeToolCandidate[] {
  const out: SpeculativeToolCandidate[] = [];
  for (const call of calls) {
    const parsed = parseCall(call);
    if (parsed.error !== undefined) continue;
    const effect = speculationEffectForToolCall(call.name, parsed.args, workspace);
    if (effect === undefined) continue;
    out.push(makeCandidate({ id: call.id, name: call.name, args: parsed.args, effect }));
  }
  return out;
}

/** True when `LoopDeps.speculativeExecution` or `HZ_SPECULATIVE_EXECUTION=1`. */
export function speculativeExecutionEnabled(
  deps: LoopDeps,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (deps.speculativeExecution === true) return true;
  return env.HZ_SPECULATIVE_EXECUTION === "1";
}

/**
 * One provider-stream lane: admit speculable tool_call events during streaming,
 * reconcile after commit, and offer kept results to the batch loop.
 */
export class TurnSpeculationLane {
  private readonly coordinator: SpeculativeOperationCoordinator;
  private readonly admits: Promise<void>[] = [];
  private readonly kept = new Map<string, SpeculativeRunResult>();

  private constructor(coordinator: SpeculativeOperationCoordinator) {
    this.coordinator = coordinator;
  }

  static create(
    deps: LoopDeps,
    gate: GuardGate,
    faults: RunFaults,
    env: Record<string, string | undefined> = process.env,
  ): TurnSpeculationLane | undefined {
    if (!speculativeExecutionEnabled(deps, env)) return undefined;
    const host = buildSpeculationHost(deps, gate, faults);
    return new TurnSpeculationLane(new SpeculativeOperationCoordinator(host));
  }

  /** Fire-and-forget admit while the provider stream is still open. */
  noteToolCall(call: ToolCall, workspace: string): void {
    const parsed = parseCall(call);
    if (parsed.error !== undefined) return;
    const effect = speculationEffectForToolCall(call.name, parsed.args, workspace);
    if (effect === undefined) return;
    const candidate = makeCandidate({ id: call.id, name: call.name, args: parsed.args, effect });
    const admit = this.coordinator
      .admit(candidate)
      .then(() => undefined)
      .catch(() => undefined);
    this.admits.push(admit);
  }

  async finalize(calls: ToolCall[], workspace: string): Promise<void> {
    await Promise.all(this.admits);
    const committed: { id: string; fingerprint: string }[] = [];
    for (const call of calls) {
      const parsed = parseCall(call);
      if (parsed.error !== undefined) continue;
      const effect = speculationEffectForToolCall(call.name, parsed.args, workspace);
      if (effect === undefined) continue;
      committed.push({ id: call.id, fingerprint: fingerprintCandidate(call.name, parsed.args, effect) });
    }
    for (const id of this.coordinator.reconcile(committed)) {
      const outcome = this.coordinator.outcomeFor(id);
      if (outcome?.result !== undefined) this.kept.set(id, outcome.result);
    }
  }

  consume(call: ToolCall, workspace: string): ToolResult | undefined {
    const cached = this.kept.get(call.id);
    if (cached === undefined) return undefined;
    const parsed = parseCall(call);
    if (parsed.error !== undefined) return undefined;
    const effect = speculationEffectForToolCall(call.name, parsed.args, workspace);
    if (effect === undefined) return undefined;
    const fp = fingerprintCandidate(call.name, parsed.args, effect);
    const outcome = this.coordinator.outcomeFor(call.id);
    if (outcome?.fingerprint !== fp || outcome.state !== "completed") return undefined;
    return { ok: cached.ok, output: cached.output, error: cached.error };
  }

  /** Test hook: whether a call id was kept after reconcile. */
  hasKept(callId: string): boolean {
    return this.kept.has(callId);
  }
}

/** The coordinator type re-exported for callers that enable speculation. */
export { SpeculativeOperationCoordinator };

interface AssistantTurn {
  text: string;
  /** Display-stream thinking deltas accumulated for C-10 thinking-loop detection only. */
  thinkingText: string;
  toolCalls: ToolCall[];
  stopReason: "end" | "tool_use" | "max_tokens" | "abort";
  usage?: Usage;
  error?: string;
  failureCode?: ProviderFailureCode;
  quirks?: string[];
  /** ADDITIVE: signed thinking echo from a `done` event, persisted on the assistant ChatMsg. */
  thinkingEcho?: ThinkingEcho;
}

/**
 * Per-run failure bookkeeping (wave-12 findings: the swallowed event-log
 * failure and the swallowed tool-result transcript failure). A run that lost
 * audit-trail events, receipts or transcript rows must never report
 * `succeeded`; each class is counted here and folded into ONE run-level failure
 * when the turn ends — the exit detail stays the machine-readable
 * `internal_error`, while the failure message names every count and its first
 * underlying error.
 */
export class RunFaults {
  private eventLogCount = 0;
  private eventLogFirst = "";
  private receiptCount = 0;
  private receiptFirst = "";
  private transcriptCount = 0;
  private transcriptFirst = "";

  /** Record one failed event-log append; true exactly on the first failure. */
  noteEventLog(err: unknown): boolean {
    this.eventLogCount += 1;
    if (this.eventLogFirst === "") {
      this.eventLogFirst = errorMessage(err);
      return true;
    }
    return false;
  }

  /** Record one failed receipt issuance (its caller keeps the per-call notice). */
  noteReceipt(err: unknown): void {
    this.receiptCount += 1;
    if (this.receiptFirst === "") this.receiptFirst = errorMessage(err);
  }

  /** Record one failed tool-result transcript write; `tool` names the call. */
  noteTranscript(tool: string, err: unknown): void {
    this.transcriptCount += 1;
    if (this.transcriptFirst === "") this.transcriptFirst = `${tool}: ${errorMessage(err)}`;
  }

  /** The one run-level failure message, or undefined on a clean run. */
  failureMessage(): string | undefined {
    const parts: string[] = [];
    if (this.eventLogCount > 0) parts.push(`event log append failed ${this.eventLogCount} time(s): ${this.eventLogFirst}`);
    if (this.receiptCount > 0) parts.push(`receipt issuance failed ${this.receiptCount} time(s): ${this.receiptFirst}`);
    if (this.transcriptCount > 0)
      parts.push(`transcript write failed ${this.transcriptCount} time(s) after the effect ran: ${this.transcriptFirst}`);
    return parts.length > 0 ? parts.join("; ") : undefined;
  }
}

/**
 * Per-run completion evidence (harness-engineering lecture 09: "done" must be an
 * objective determination, not the model's own claim). Two halves:
 *
 * - Advisory: a run that changed files and never ran anything
 *   verification-shaped gets a notice and an audit-trail event.
 * - Blocking: when it ALSO marked its own declared work complete (a successful
 *   `todo done`, nothing left open), the exit becomes `unknown` — the outcome
 *   cannot be proven either way, and a completion claim with no check must not
 *   report success (exit code 3, fail-closed).
 *
 * The command test is a HEURISTIC on the command line, deliberately broad: a
 * false positive costs a missing warning, never a blocked run. Named residual: a
 * verification invoked from inside a `code_mode` program is invisible to this
 * counter, which sees only top-level tool calls.
 */

/** Audit-trail event: the turn ended with todo items open and was re-opened once (T-3). */
export const PENDING_TODOS_EVENT = "run.pending_todos_reminder";

/** Most open items named in the reminder, and the longest text kept per item. */
const TODO_REMINDER_MAX_ITEMS = 5;
const TODO_REMINDER_MAX_TEXT = 80;

/**
 * The one-shot reminder for a turn that ended while the session todo list still
 * has open items, or undefined when nothing is open (no todos, or all done).
 * Pure text over the session's own list: no authority, no tool call.
 */
export function pendingTodosReminder(sessionId: string, sinceVersion?: number): { text: string; open: number } | undefined {
  // Stale open items from an earlier run are not this run's business: when a
  // start-of-run version is given, the list must have changed since (ruling 74).
  if (sinceVersion !== undefined && todoVersion(sessionId) === sinceVersion) return undefined;
  const open = openTodos(sessionId);
  if (open.length === 0) return undefined;
  const shown = open
    .slice(0, TODO_REMINDER_MAX_ITEMS)
    .map((t) => `${t.id} ${t.text.length > TODO_REMINDER_MAX_TEXT ? `${t.text.slice(0, TODO_REMINDER_MAX_TEXT - 3)}...` : t.text}`);
  const more = open.length > shown.length ? `; and ${open.length - shown.length} more` : "";
  const noun = open.length === 1 ? "todo item is" : "todo items are";
  return {
    open: open.length,
    text: `[pending-todos-reminder] ${open.length} ${noun} still open: ${shown.join("; ")}${more}. Finish them, or mark them done with the todo tool, before ending your turn.`,
  };
}

/** Audit-trail event: a run changed files and ran nothing that verifies them. */
export const UNVERIFIED_COMPLETION_EVENT = "run.unverified_completion";
export { RUN_COMPLETE_EVENT };

/** What one run changed, whether anything checked it, and what it claimed done. */
class RunEvidence {
  private readonly changed = new Set<string>();
  private verified: string | undefined;
  private verifiedExitCode: number | undefined;
  private todosAdded = 0;
  private todosOpen = 0;
  private todoClaims = 0;

  /** A successful write/edit of `path`. */
  noteMutation(path: unknown): void {
    if (typeof path === "string" && path !== "") this.changed.add(path);
  }

  /**
   * A shell command that RAN (the shell tool reports ok for any completed
   * command, including a non-zero exit — a failing test run is still a check).
   */
  noteCommand(command: unknown, exitCode?: number | null): void {
    if (this.verified === undefined && typeof command === "string" && isVerificationShellCommand(command)) {
      this.verified = command;
      if (typeof exitCode === "number") this.verifiedExitCode = exitCode;
    }
  }

  /** Exit code of the verification command recorded this turn, if known. */
  lastVerifiedExitCode(): number | undefined {
    return this.verifiedExitCode;
  }

  /**
   * A successful `todo` call. `done` is the completion CLAIM the blocking half
   * of the gate keys on — the model marking its own declared work complete
   * (today the only claim surface that exists; `complete_step` is designed in
   * docs/09-tools.md, not implemented).
   */
  noteTodoCall(action: unknown): void {
    if (action === "add") {
      this.todosAdded += 1;
      this.todosOpen += 1;
    } else if (action === "done") {
      this.todoClaims += 1;
      this.todosOpen = Math.max(0, this.todosOpen - 1);
    }
  }

  /** The changed paths when nothing verified them, or undefined. */
  unverified(): string[] | undefined {
    return this.verified === undefined && this.changed.size > 0 ? [...this.changed] : undefined;
  }

  /**
   * The blocking half of lecture 09: the changed paths when the run ALSO
   * declared a work item complete (a successful `todo done`, with nothing left
   * open) and ran no verification. A completion claim with no check is not a
   * success; it is an outcome that cannot be proven either way — `unknown`.
   */
  claimWithoutVerification(): string[] | undefined {
    if (this.todoClaims === 0 || this.todosOpen > 0) return undefined;
    return this.unverified();
  }

  /** Declared work the run left open (the under-finished plan), for a notice. */
  openPlan(): { open: number; added: number } | undefined {
    return this.todosOpen > 0 && this.todosAdded > 0 ? { open: this.todosOpen, added: this.todosAdded } : undefined;
  }

  /** Paths mutated this turn (ruling 640 critic input). */
  changedPaths(): string[] {
    return [...this.changed];
  }

  /** Verification-shaped command recorded this turn, if any. */
  verifiedCommand(): string | undefined {
    return this.verified;
  }
}

const CRITIC_EVIDENCE_PER_FILE = 48_000;
const CRITIC_EVIDENCE_TOTAL = 200_000;

/**
 * Load capped excerpts of mutated paths for the adversarial critic
 * (`evidenceText` / ruling 645 enforced_egress_claim). Best-effort: missing
 * files are skipped; never throws into the turn exit path.
 */
function criticEvidenceText(workspace: string, paths: readonly string[]): string | undefined {
  if (paths.length === 0) return undefined;
  const chunks: string[] = [];
  let total = 0;
  for (const rel of paths) {
    if (total >= CRITIC_EVIDENCE_TOTAL) break;
    const candidate = rel.startsWith("/") || /^[A-Za-z]:[\\/]/.test(rel) ? rel : `${workspace}/${rel}`;
    try {
      const raw = readFileSync(candidate, "utf8");
      const slice = raw.length > CRITIC_EVIDENCE_PER_FILE ? raw.slice(0, CRITIC_EVIDENCE_PER_FILE) : raw;
      const block = `--- ${rel}\n${slice}`;
      if (total + block.length > CRITIC_EVIDENCE_TOTAL) {
        chunks.push(block.slice(0, Math.max(0, CRITIC_EVIDENCE_TOTAL - total)));
        break;
      }
      chunks.push(block);
      total += block.length;
    } catch {
      // skip unreadable / deleted paths
    }
  }
  return chunks.length > 0 ? chunks.join("\n") : undefined;
}

/**
 * A tool result that could not be written to the transcript after the tool's
 * effect already happened. The run must stop at this boundary: replaying a
 * step whose tool results are not in the history would continue from a
 * transcript that no longer matches what ran.
 */
class TranscriptAppendError extends Error {}

async function logEvent(
  deps: LoopDeps,
  faults: RunFaults,
  type: string,
  payload: unknown,
  actor: ActorRef = { kind: "agent", id: "hzcode" },
): Promise<void> {
  try {
    // Audit payloads are masked, capped and summarized before they reach disk:
    // the event log must never become a copy of the raw prompt/args/output.
    const safePayload = redactEventPayload(payload);
    recordHookAuditLine(deps.sessionId, type, safePayload);
    const stream = streamFor(deps.sessionId);
    await deps.kernel.appendEvent(stream, { id: newId(), ts: nowIso(), stream, type, actor, payload: safePayload });
  } catch (err) {
    // SQLite holds the transcript; the hash-chained log is the audit trail. A
    // log failure must never take the chat down, but it must not pass silently
    // either: the FIRST failure is named once, and the run stops reporting
    // success — the final exit carries the count and the underlying error.
    if (faults.noteEventLog(err)) {
      emit(deps.callbacks, {
        type: "notice",
        message: `event log append failed: ${errorMessage(err)} — the audit trail is incomplete; this run will not report success`,
      });
    }
  }
}

async function beginUserTurn(deps: LoopDeps, faults: RunFaults, prompt: ChatMsgContent): Promise<void> {
  const flat = chatContentText(prompt);
  if (flat === "" && !chatContentHasImage(prompt)) return;
  // B-2: the current message's file mentions are the conversation-derived
  // `conversationFiles` signal (HorizonCode get_file_mentions). Combined with the
  // file-touching tool ledger it decides whether the repo-map budget expands.
  noteConversationMessage(deps.sessionId, flat);
  const first = deps.store.messageCount(deps.sessionId) === 0;
  deps.store.appendMessage(deps.sessionId, { role: "user", content: prompt });
  await logEvent(deps, faults, EventTypes.messageStart, { role: "user" }, { kind: "human", id: "user" });
  // The raw prompt lives in the transcript (authority); the audit log keeps a
  // digest, its size, and a short masked preview.
  const inputAudit = textAuditFields(flat);
  const inputPreview = truncateForEvent(maskSecrets(flat), USER_PROMPT_PREVIEW_CHARS);
  await logEvent(
    deps,
    faults,
    EventTypes.messageEnd,
    {
      role: "user",
      inputDigest: inputAudit.digest,
      inputBytes: inputAudit.bytes,
      inputPreview,
      preview: inputPreview,
    },
    { kind: "human", id: "user" },
  );
  if (first) deps.store.touchSession(deps.sessionId, titleFromText(flat));
}

/** Abort an in-flight provider stream when mid-turn steer arrives (C-9 reduced). */
function providerStreamSignal(userSignal: AbortSignal, streamCut: AbortController): AbortSignal {
  const anyFn = (AbortSignal as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (typeof anyFn === "function") {
    try {
      return anyFn([userSignal, streamCut.signal]);
    } catch {
      /* fall through */
    }
  }
  const merged = new AbortController();
  const forward = (source: AbortSignal): void => {
    if (source.aborted) merged.abort(source.reason);
  };
  forward(userSignal);
  forward(streamCut.signal);
  userSignal.addEventListener("abort", () => merged.abort(userSignal.reason), { once: true });
  streamCut.signal.addEventListener("abort", () => merged.abort(streamCut.signal.reason), { once: true });
  return merged.signal;
}

async function collectAssistant(
  deps: LoopDeps,
  faults: RunFaults,
  history: ChatMsg[],
  speculation?: TurnSpeculationLane,
  rails?: {
    /** The task statement, pinned against trimming (see `pinnedTaskStatement`). */
    pinned?: string;
    budgetLine?: string;
    corrective?: string;
    anchorBase?: number;
    appendedTokens?: number;
    /** The project-instruction section (docs/10 R121-R123); "" when none. */
    instructions?: string;
    /** The plan-mode rail line when the user has plan mode on. */
    planLine?: string;
    /**
     * H9 (docs/15 §2.4): the attributed, untrusted, bounded context block built
     * from hook observation notes collected since the last dispatch. It rides
     * the system rail as a fenced block the hook bytes cannot break out of — it
     * is NEVER a forgeable user message.
     */
    hookContext?: string;
    /** Token-aware provider-view message window for `/context` honesty (729). */
    historyLimit?: number;
    defaultHistoryLimit?: number;
    tokenFitCompaction?: boolean;
    llmCompactionActive?: boolean;
    /**
     * Lazily discovered nested AGENTS.md/CLAUDE.md fragments (attributed,
     * untrusted, bounded). Append-only across the run and first on the rail so
     * the stable prefix is never rewritten; never a user message.
     */
    nestedInstructions?: string;
    /** ADDITIVE (Track A): optional toolChoice directive (e.g. `"none"` on final step). */
    toolChoice?: ToolChoice;
    /** ADDITIVE (Track A): transient final-step guidance appended to messages without mutating system/tools. */
    finalStepPrompt?: string;
    /** Phase 2B: newest trustworthy provider usage anchor for `fitOutputTokensToContextWindow`. */
    anchorUsage?: Usage;
    /** Phase 2B: number of leading messages covered by `anchorUsage`. */
    anchorMessageCount?: number;
    /** Phase 2B: 12-signal prompt cache break forensics tracker. */
    cacheForensics?: PromptCacheForensics;
    /** Wave 5 (ruling 1402): first-token callback for AgentLoopMonitor TTFT/decode tracking. */
    onFirstToken?: () => void;
    /** Wave 7: turn-frozen environment baseline so systemHash stays stable across steps within a turn. */
    turnEnvBaseline?: EnvironmentInfo;
    turnEnvResolved?: boolean;
    /** Optional in-stream hook fired as each tool_call SSE block completes during streaming. */
    onToolCall?: (call: ToolCall) => void;
  },
): Promise<AssistantTurn> {
  // Research §1.6: toolSpecs is session-aware — a Deferred tool this session has
  // discovered via `tool_search` joins the specs; by default (no discovery) the
  // list is exactly the Direct builtins + MCP, so default behavior is unchanged.
  const specs = toolSpecs(deps.sessionId)
    .filter((spec) => deps.toolFilter === undefined || deps.toolFilter(spec.name))
    // docs/15 §3.6: the agent tool lists the presets (built-in and user) so the model knows they exist.
    .map((spec) =>
      spec.name === "agent"
        ? {
            ...spec,
            description: `${spec.description}\n${presetCatalog(deps.workspace, {
              trustedWorkspaceHooks: deps.trustedWorkspaceHooks,
              home: typeof process.env.HOME === "string" ? process.env.HOME : undefined,
            })}`,
          }
        : spec,
    );
  const turn: AssistantTurn = { text: "", thinkingText: "", toolCalls: [], stopReason: "end" };
  const thinkingBudget =
    deps.thinkingBudget ??
    (process.env.HZ_THINKING_BUDGET_TOKENS &&
    Number.isFinite(parseInt(process.env.HZ_THINKING_BUDGET_TOKENS, 10)) &&
    parseInt(process.env.HZ_THINKING_BUDGET_TOKENS, 10) > 0
      ? createThinkingBudget({ capTokens: parseInt(process.env.HZ_THINKING_BUDGET_TOKENS, 10) })
      : undefined);
  const kernelMode = (deps.kernel as { mode?: unknown } | undefined)?.mode;
  const now = new Date();
  const envOverrides: PromptEnvironmentOverrides = {
    tools: specs.map((spec) => spec.name),
    kernelMode: typeof kernelMode === "string" ? kernelMode : "untrusted",
    planMode: deps.planMode === true,
  };
  // HorizonCode incremental environment deltas: capture the first turn once for this
  // runtime, then send only changed fields on later turns. Within a single
  // turn, `rails.turnEnvResolved` keeps the environment block byte-stable
  // across tool-calling steps so `systemHash` never breaks KV prompt caching.
  const envSlot = deps.promptEnvironmentSlot;
  let envBaseline = rails?.turnEnvResolved === true ? rails.turnEnvBaseline : envSlot?.current;
  if (rails?.turnEnvResolved !== true && envSlot !== undefined) {
    envSlot.turns = (envSlot.turns ?? 0) + 1;
    const refresh = environmentRefreshDue(envSlot.turns, process.env);
    if (envBaseline === undefined || refresh) {
      envSlot.current = makeEnvironmentInfo(deps.workspace, now, envOverrides);
    }
    // A periodic refresh resends the full block and starts a new baseline.
    if (refresh) envBaseline = undefined;
  }
  const basePrompt =
    deps.systemOverride !== undefined && deps.systemOverride !== ""
      ? deps.systemOverride + (rails?.instructions ?? "")
      : systemPrompt(deps.workspace, now, envOverrides, rails?.instructions ?? "", envBaseline);
  const extra = deps.systemExtra !== undefined && deps.systemExtra !== "" ? `\n\n${deps.systemExtra}` : "";
  // NF-073(b): the live budget countdown and the format corrective ride the
  // system rail — in context on every step, never a history rewrite. The task
  // statement rides it too, for the same reason: a history rewrite cannot keep
  // it, because the window only ever keeps the newest messages.
  const railParts: string[] = [];
  if (rails?.nestedInstructions !== undefined && rails.nestedInstructions !== "") railParts.push(rails.nestedInstructions);
  if (rails?.pinned !== undefined && rails.pinned !== "") railParts.push(rails.pinned);
  if (rails?.budgetLine !== undefined && rails.budgetLine !== "") railParts.push(rails.budgetLine);
  if (rails?.corrective !== undefined && rails.corrective !== "") railParts.push(rails.corrective);
  if (rails?.planLine !== undefined && rails.planLine !== "") railParts.push(rails.planLine);
  // H9: the attributed untrusted hook-context block rides the same system rail
  // as the pinned task and the corrective note — in context on every step,
  // never a history rewrite and never a forgeable user turn.
  if (rails?.hookContext !== undefined && rails.hookContext !== "") railParts.push(rails.hookContext);
  const rail = railParts.length > 0 ? `\n\n${railParts.join("\n")}` : "";
  // NF-074(a): fit the output cap to the remaining window — anchored on the
  // newest provider usage, plus the tail counted locally since that turn, or
  // the whole-prompt estimate before any usage has been seen.
  const fullSystem = basePrompt + extra + rail;
  const inputEstimate =
    rails?.anchorBase !== undefined
      ? rails.anchorBase + (rails.appendedTokens ?? 0)
      : estimatePromptTokens(fullSystem, history, JSON.stringify(specs));
  const contextWindow = deps.contextWindowTokens ?? windowForModel(deps.model);
  let maxTokens = fitMaxOutputTokens(inputEstimate, contextWindow);
  // Phase 2B: provider-anchored output budget fit prevents HTTP 400
  // `prompt + max_tokens > context_window` after large parallel tool-result batches.
  if (contextWindow > 0 && maxTokens > 0) {
    const fitMessages =
      rails?.finalStepPrompt !== undefined && rails.finalStepPrompt !== ""
        ? [...history, { role: "user" as const, content: rails.finalStepPrompt }]
        : history;
    const fittedBudget = fitOutputTokensToContextWindow({
      contextWindowTokens: contextWindow,
      requestedMaxOutputTokens: maxTokens,
      messages: fitMessages,
      ...(rails?.anchorUsage !== undefined
        ? {
            anchorUsage: rails.anchorUsage,
            anchorMessageCount: rails.anchorMessageCount,
          }
        : {}),
      system: fullSystem,
      toolsJson: JSON.stringify(specs),
    });
    if (fittedBudget.maxOutputTokens < maxTokens) {
      maxTokens = fittedBudget.maxOutputTokens;
    }
  }
  // What the next dispatch will carry, as the harness computed it — the
  // `/context` report (one event per dispatch; renderers that do not care
  // ignore it, see render.ts's default arm).
  emit(deps.callbacks, {
    type: "context.usage",
    model: deps.model,
    window: contextWindow,
    estimatedInput: inputEstimate,
    maxOutput: maxTokens,
    messages: history.length,
    historyLimit: rails?.historyLimit ?? HISTORY_LIMIT,
    ...(rails?.defaultHistoryLimit !== undefined ? { defaultHistoryLimit: rails.defaultHistoryLimit } : {}),
    ...(rails?.tokenFitCompaction === true ? { tokenFitCompaction: true } : {}),
    ...(rails?.llmCompactionActive === true ? { llmCompactionActive: true } : {}),
  });
  const streamCut = new AbortController();
  const liveSteer =
    deps.interjection !== undefined && deps.provider.liveSteering === true
      ? new LiveSteeringChannel(interjectionLiveSteeringQueue(deps.interjection))
      : undefined;
  // H-1 / ruling 472: strip unsupported optional settings (e.g. reasoning_effort)
  // when the catalog declares accepts_settings that omit them — warning, not 400.
  const thinkingForcedOff = thinkingBudget?.isForcedOff() === true;
  const reasoningWire =
    !thinkingForcedOff && deps.thinkingEffort !== undefined
      ? toProviderReasoningEffort(deps.thinkingEffort)
      : undefined;
  const negotiatedEffort = negotiateReasoningEffort(reasoningWire, deps.acceptsSettings, {
    modelName: deps.model,
    check: deps.checkAcceptsSettings !== false,
  });
  for (const warning of negotiatedEffort.warnings) {
    emit(deps.callbacks, { type: "notice", message: warning });
  }
  let wireHistory = history;
  const visionPosture = assessVisionPosture(deps.provider.name, deps.model, process.env);
  if (historyHasImages(history)) {
    if (visionPosture.support === false) {
      emit(deps.callbacks, { type: "notice", message: visionHonestyNotice(visionPosture, "dispatch") });
      wireHistory = stripImagesFromHistory(history);
    } else if (visionPosture.support === "unknown") {
      emit(deps.callbacks, { type: "notice", message: visionHonestyNotice(visionPosture, "dispatch") });
    }
  }
  if (rails?.finalStepPrompt !== undefined && rails.finalStepPrompt !== "") {
    wireHistory = [...wireHistory, { role: "user", content: rails.finalStepPrompt }];
  }
  wireHistory = normalizeMessagesForAPI(
    wireHistory as unknown as readonly ApiMessageLike[],
  ) as unknown as ChatMsg[];
  const request: ProviderRequest = {
    model: deps.model,
    system: fullSystem,
    maxTokens,
    messages: wireHistory,
    tools: specs,
    ...(rails?.toolChoice !== undefined ? { toolChoice: rails.toolChoice } : {}),
    signal: providerStreamSignal(deps.signal, streamCut),
    ...(!thinkingForcedOff && negotiatedEffort.effort !== undefined ? { reasoningEffort: negotiatedEffort.effort } : {}),
    ...(liveSteer !== undefined ? { liveSteering: liveSteer } : {}),
  };
  // Phase 2B: record 12-signal prompt state immediately before provider dispatch.
  rails?.cacheForensics?.recordPromptState({
    model: request.model,
    system: request.system,
    tools: request.tools.map((tool) => ({ ...tool })),
    messages: request.messages,
    reasoningEffort: request.reasoningEffort ?? null,
    thinkingBudget:
      thinkingBudget !== undefined
        ? thinkingBudget.usedTokens() + thinkingBudget.remainingTokens()
        : null,
  });
  rememberCacheSafeParams(deps.sessionId, captureCacheSafeParams(request));
  let textChunks = 0;
  let textBytes = 0;
  try {
    for await (const event of deps.provider.stream(request)) {
      if (event.type === "text") {
        if (event.text !== "") rails?.onFirstToken?.();
        turn.text += event.text;
        textChunks += 1;
        textBytes += event.text.length;
        emit(deps.callbacks, { type: "assistant.delta", text: event.text });
      } else if (event.type === "thinking") {
        // Display only for the transcript; accumulate for C-10 thinking-loop stalls.
        if (typeof event.text === "string" && event.text !== "") {
          rails?.onFirstToken?.();
          let chunk = event.text;
          if (thinkingBudget !== undefined) {
            const budgetRes = thinkingBudget.add(chunk);
            if (!budgetRes.admitted) {
              chunk = "";
              const breach = thinkingBudget.breachAndForceOff(
                deps.thinkingEffort ?? negotiatedEffort.effort ?? "medium",
              );
              emit(deps.callbacks, { type: "notice", message: breach.nudgeMessage });
              if (breach.shouldAbort) {
                streamCut.abort();
              }
            } else if (budgetRes.clamped === true && budgetRes.reason !== undefined) {
              emit(deps.callbacks, { type: "notice", message: budgetRes.reason });
            }
          }
          if (chunk !== "") {
            turn.thinkingText += chunk;
            emit(deps.callbacks, { type: "assistant.thinking", text: chunk });
          }
        }
      } else if (event.type === "tool_call") {
        const call: ToolCall = {
          id: event.id && event.id !== "" ? event.id : `call_${turn.toolCalls.length + 1}`,
          name: event.name,
          arguments: typeof event.arguments === "string" ? event.arguments : "",
          ...(event.toolInputError !== undefined ? { toolInputError: event.toolInputError } : {}),
        };
        turn.toolCalls.push(call);
        if (call.toolInputError === undefined) {
          speculation?.noteToolCall(call, deps.workspace);
          rails?.onToolCall?.(call);
        }
      } else if (event.type === "notice") {
        // A retry on the way in, or any other provider-side fact the human should
        // know: surface it rather than swallowing it into the transcript.
        emit(deps.callbacks, { type: "notice", message: event.message });
      } else if (event.type === "quirks") {
        turn.quirks = event.applied;
        emit(deps.callbacks, { type: "notice", message: `provider quirks: ${event.applied.join(", ")}` });
      } else if (event.type === "done") {
        turn.stopReason = event.stopReason;
        turn.usage = event.usage;
        // ADDITIVE: carry the signed thinking echo forward so the assistant
        // ChatMsg can replay verbatim signed blocks on the next turn. Providers
        // that never emit an echo leave this unset (byte-identical).
        if (event.thinking !== undefined) turn.thinkingEcho = event.thinking;
        break;
      } else if (event.type === "error") {
        turn.error = event.message;
        if (event.code !== undefined) turn.failureCode = event.code;
        break;
      }
      // Live-steering providers claim via req.liveSteering (mid-stream response steering
      // reduced); do not hard-cut while they can still deliver mid-stream.
      if (
        deps.interjection !== undefined &&
        !deps.interjection.isEmpty() &&
        deps.provider.liveSteering !== true
      ) {
        streamCut.abort();
        // Steer wins over partially assembled tool calls: do not execute calls
        // that completed on the wire before the cut (provider may still be
        // streaming argument JSON for others). OpenAI assembly-cancel discards
        // pre-tool_call fragments on this abort (ruling 457).
        if (turn.toolCalls.length > 0) {
          // This note describes the wire, not the dispatch policy: a truncated
          // read is executable, but it is still an incomplete call being
          // dropped before dispatch, and the human is told so. A side-effecting
          // blob is refused earlier by the parser, which reports the cut only
          // as an error string, so look at both shapes.
          const incomplete = turn.toolCalls.filter((call) => {
            const parsed = parseCall(call);
            return parsed.truncated === true || (parsed.error ?? "").includes("cut off");
          }).length;
          const dropped = turn.toolCalls.length;
          turn.toolCalls = [];
          const wireNote =
            incomplete > 0
              ? ` (${incomplete} had incomplete wire JSON)`
              : "";
          emit(deps.callbacks, {
            type: "notice",
            message: `interjection: dropped ${dropped} in-flight tool call${dropped === 1 ? "" : "s"} before dispatch${wireNote}`,
          });
        }
        turn.stopReason = "end";
        break;
      }
      if (deps.signal.aborted) {
        turn.stopReason = "abort";
        break;
      }
    }
  } catch (err) {
    turn.error = `provider failed: ${errorMessage(err)}`;
  }
  // Record steers the provider accepted into the in-flight response; restore
  // anything it deferred so the next step-boundary drain can admit them.
  if (liveSteer !== undefined && deps.interjection !== undefined) {
    for (let i = 0; i < liveSteer.accepted.length; i += 1) {
      const entry = liveSteer.accepted[i]!;
      try {
        const modelText = formatInterjection(entry.text);
        deps.store.appendMessage(deps.sessionId, { role: "user", content: modelText });
        emit(deps.callbacks, { type: "interjection.admitted", text: entry.text });
        // C-7 / 490: if a command was auto-backgrounded, say so and confirm it
        // is left running; the live steer never signals the background child.
        emit(deps.callbacks, {
          type: "notice",
          message:
            backgroundSteerNotice() ??
            "mid-turn steer: delivered your message into the in-flight response (live)",
        });
      } catch (err) {
        faults.noteTranscript("interjection", err);
        deps.interjection.restoreFront(liveSteer.accepted.slice(i));
        break;
      }
    }
    liveSteer.restoreDeferred(deps.interjection);
  }
  // RC-18 reduced: one coalesced durable delta + part.updated row per step (not per-token).
  if (textChunks > 0) {
    const deltaDigest = sha256Hex(turn.text);
    await logEvent(
      deps,
      faults,
      EventTypes.stepLlmDelta,
      {
        channel: "text",
        coalescedCount: textChunks,
        bytes: textBytes,
        deltaDigest,
        complete: true,
      },
      { kind: "system", id: "hz-llm" },
    );
    await logEvent(
      deps,
      faults,
      EventTypes.partUpdated,
      {
        partType: "text",
        patchKind: "append",
        bytesAdded: textBytes,
        coalescedCount: textChunks,
        contentDigest: deltaDigest,
        complete: true,
      },
      { kind: "system", id: "hz-llm" },
    );
  }
  return turn;
}

/* ------------------------------ plan mode ------------------------------ */

/**
 * Tools plan mode refuses outright. Staging covers `write`/`edit`; everything
 * here would take an effect the user has not reviewed, so it is refused with a
 * typed result the model can read. Read-only tools (read/glob/grep/repo_map/
 * todo) are unaffected, and an unknown name falls through to the ordinary
 * unknown-tool refusal.
 */
const PLAN_MODE_REFUSED: Record<string, string> = {
  apply_patch: "plan mode: apply_patch is not staged (multi-file); use write or edit to stage a change, or exit plan mode",
  ast_edit: "plan mode: ast_edit rewrites files and is not staged; use write or edit to stage a change, or exit plan mode",
  shell_session: "plan mode: interactive sessions are not started while planning; exit plan mode to run one",
  undo: "plan mode: undo restores files and is not staged; exit plan mode to undo",
  preview: "plan mode: dev servers are not started; exit plan mode to run one",
  code_mode: "plan mode: code programs are not run; exit plan mode to execute",
};

const PLAN_MODE_READONLY_SUBAGENT_PROFILES = new Set(["explore", "review", "never"]);

/** The projection of a write/edit as it would land right now, or a refusal. */
function projectChange(
  name: string,
  args: Record<string, unknown>,
  workspace: string,
): { ok: true; resolved: string; rel: string; before: string | null; after: string } | { ok: false; error: string } {
  const file = argString(args, "path", "file_path", "file");
  if (file === undefined) return { ok: false, error: `${name} requires a path` };
  const resolved = path.resolve(workspace, file);
  if (!pathInsideWorkspace(resolved, workspace)) {
    return {
      ok: false,
      error: `${name}: path is outside workspace and cannot be read or staged in plan mode: ${resolved}`,
    };
  }
  let before: string | null = null;
  try {
    before = readFileSync(resolved).toString("utf8");
  } catch {
    before = null;
  }
  const rel = path.relative(path.resolve(workspace), resolved);
  if (name === "write") {
    if (typeof args.content !== "string") return { ok: false, error: "write requires a string content" };
    return { ok: true, resolved, rel, before, after: args.content };
  }
  if (before === null) return { ok: false, error: `edit: file not found: ${rel}` };
  if (args.start_anchor !== undefined) {
    return { ok: false, error: "edit: an anchored edit cannot be staged; use write with the full intended content, or exit plan mode" };
  }
  if (typeof args.old !== "string" || args.old === "" || typeof args.new !== "string") {
    return { ok: false, error: "edit requires old and new strings" };
  }
  const projected = projectExactEdit(before, args.old, args.new, args.all === true);
  if (projected.ok === false) {
    return {
      ok: false,
      error: `edit: ${projected.error} in ${rel} — while staging only the exact rung is available; use write with the full intended content, or exit plan mode`,
    };
  }
  return { ok: true, resolved, rel, before, after: projected.after };
}

/** The plan-mode answer for a call, or undefined when the call proceeds. */
function planModeOutcome(
  name: string,
  args: Record<string, unknown>,
  deps: LoopDeps,
): { result: ToolResult; staged?: true; preview?: string; expected?: true } | undefined {
  const refusal = PLAN_MODE_REFUSED[name];
  if (refusal !== undefined) {
    return { result: { ok: false, output: refusal, error: refusal }, expected: true };
  }
  if (name === "agent") {
    const profile = typeof args.profile === "string" ? args.profile.trim().toLowerCase() : "";
    if (!PLAN_MODE_READONLY_SUBAGENT_PROFILES.has(profile)) {
      const msg =
        "plan mode: only read-only subagent profiles (explore, review, never) are allowed while planning; pass profile=\"explore\" or exit plan mode";
      return { result: { ok: false, output: msg, error: msg }, expected: true };
    }
    return undefined;
  }
  if (name !== "write" && name !== "edit") return undefined;
  const projected = projectChange(name, args, deps.workspace);
  if (projected.ok === false) {
    const message = `plan mode: ${projected.error}`;
    return { result: { ok: false, output: message, error: message } };
  }
  const report = stageWrite(deps.sessionId, {
    resolved: projected.resolved,
    rel: projected.rel,
    before: projected.before,
    after: projected.after,
    tool: name === "edit" ? "edit" : "write",
  });
  if (!report.staged) {
    const message =
      "plan mode: change refused — the stage is at its cap, or this single change exceeds it; " +
      "review with /changes and free room with /discard, then re-issue the call";
    return { result: { ok: false, output: message, error: message } };
  }
  const evictedNote = report.evicted > 0 ? ` (evicted ${report.evicted} earlier staged change(s) to stay within the cap)` : "";
  const diff = unifiedDiff(projected.before, projected.after, projected.rel, 40);
  return {
    result: { ok: true, output: `staged for review (plan mode): ${projected.rel}${evictedNote}\n${diff}` },
    staged: true,
    preview: diff,
  };
}

function effectExecuteRecordDetail(
  tool: string,
  args: Record<string, unknown>,
  workspace: string,
  detail: { ok?: boolean; childEffectIds?: readonly string[] },
): { ok?: boolean; childEffectIds?: readonly string[]; resourceKey?: string } {
  const resourceKey = postimagePathForTool(tool, args, workspace);
  return { ...detail, ...(resourceKey ? { resourceKey } : {}) };
}

async function executeTool(
  deps: LoopDeps,
  gate: GuardGate,
  call: ToolCall,
  parsed: { args: Record<string, unknown>; error?: string },
  faults: RunFaults,
  hooks: HooksConfig,
  effectId: string,
  reconcilePreflighted = false,
): Promise<{
  result: ToolResult;
  leaseId?: string;
  staged?: boolean;
  preview?: string;
  expected?: boolean;
  kernelRouteObserve?: KernelExecutePostimageObserve;
  childEffectIds?: string[];
}> {
  if (call.toolInputError !== undefined) {
    const err = call.toolInputError;
    const sentToolNames = new Set(toolSpecs(deps.sessionId).map((s) => s.name));
    const schemaHint = buildSchemaNotSentHint(call.name, sentToolNames);
    const output =
      `Tool input error (${err.code}) for ${call.name}: ${err.message}\n` +
      `Raw arguments received: ${err.rawInput}\n` +
      `Please re-issue the tool call with a valid JSON object matching the tool's parameter schema.` +
      (schemaHint !== undefined ? `\n${schemaHint}` : "");
    return {
      result: {
        ok: false,
        output,
        error: output,
      },
    };
  }
  if (parsed.error) {
    const sentToolNames = new Set(toolSpecs(deps.sessionId).map((s) => s.name));
    const schemaHint = buildSchemaNotSentHint(call.name, sentToolNames);
    const suffix = schemaHint !== undefined ? `\n${schemaHint}` : "";
    return {
      result: {
        ok: false,
        output: `Invalid arguments for ${call.name}: ${parsed.error}${suffix}`,
        error: `invalid arguments: ${parsed.error}${suffix}`,
      },
    };
  }
  let deferredKernelMcpRefusal: string | undefined;
  let deferredKernelPreviewStart: string | undefined;
  let deferredKernelShellSession: string | undefined;
  const extendedKernelMcp = (process.env.HZ_EFFECT_HOST_KERNEL_EXTENDED ?? "").trim() === "1";
  const tool = getTool(call.name);
  if (!tool || (deps.toolFilter !== undefined && !deps.toolFilter(call.name))) {
    // P0-1 / ruling **985**: under EffectHost-on, MCP spawn is refused so tools
    // often never register — prefer the EffectHost honesty refuse (+ optional
    // EXTENDED route AFTER Guard/approval/pre-tool hooks) over a bare "unknown tool" miss.
    if (isMcpToolName(call.name)) {
      const mcpRefuse =
        effectHostKernelRequirePreflight(call.name, parsed.args) ??
        effectHostNoAmbientToolPreflight(call.name, process.env, parsed.args);
      if (mcpRefuse !== undefined) {
        if (extendedKernelMcp) {
          deferredKernelMcpRefusal = mcpRefuse;
        } else {
          deps.effectHost?.recordExecute(
            effectId,
            effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: false }),
          );
          return { result: { ok: false, output: mcpRefuse, error: mcpRefuse }, expected: true };
        }
      }
    }
    if (deferredKernelMcpRefusal === undefined) {
      return { result: { ok: false, output: `Unknown tool: ${call.name}`, error: `unknown tool "${call.name}"` } };
    }
  }
  // Research §1.6 (defense in depth): a Hidden tool never appears in specs, and
  // an undiscovered Deferred tool is not in this session's specs — so the model
  // should never name one. If it does anyway, refuse at dispatch with the same
  // shape as the unknown/filtered path. Dispatch for Direct and discovered
  // Deferred tools is unchanged.
  if (tool !== undefined) {
    const exposure = exposureOf(tool);
    if (exposure === "hidden" || (exposure === "deferred" && !isDiscovered(deps.sessionId, call.name)) || exposure === "code_mode_only") {
      return { result: { ok: false, output: `Unknown tool: ${call.name}`, error: `unknown tool "${call.name}"` } };
    }
  }

  if (deps.admissionId !== undefined) {
    const admissionRefusal = admissionToolDispatchRefusal(
      new AdmissionQueue(deps.store),
      deps.admissionOwnerSessionId ?? deps.sessionId,
      deps.admissionId,
    );
    if (admissionRefusal !== undefined) {
      return { result: { ok: false, output: admissionRefusal, error: admissionRefusal }, expected: true };
    }
  }

  // Plan mode: staging/refusals happen AFTER the tool resolves (an unknown name
  // keeps its unknown-tool refusal) and BEFORE any guard check — a staged
  // change takes no effect, so there is nothing to admit yet; /apply admits
  // each staged write through the ordinary guard when it runs.
  if (deps.planMode === true) {
    const planned = planModeOutcome(call.name, parsed.args, deps);
    if (planned !== undefined) return planned;
  }

  // Ruling 66(a): the one-shot shell refuses invisible Unicode in its command
  // BEFORE admission, so no guard ask or approval prompt is raised for a
  // command the tool will refuse anyway. The tool keeps its own check too.
  if (call.name === "shell" && typeof parsed.args.command === "string") {
    const invisible = invisibleUnicodeError(parsed.args.command, "a shell command");
    if (invisible !== undefined) return { result: { ok: false, output: invisible, error: invisible }, expected: true };
  }

  if (deps.planMode === true && call.name === "shell" && typeof parsed.args.command === "string") {
    const planShell = planModeShellRefusal(parsed.args.command);
    if (planShell !== undefined) {
      return { result: { ok: false, output: planShell, error: planShell }, expected: true };
    }
  }

  if (call.name === "shell" && typeof parsed.args.command === "string") {
    const splitRefusal = shellCompoundRefusal(parsed.args.command);
    if (splitRefusal !== undefined) return { result: { ok: false, output: splitRefusal, error: splitRefusal }, expected: true };
  }

  const reconcileBlockRefusal = effectReconcileBlockRefusal(
    deps.workspace,
    deps.sessionId,
    call.name,
    parsed.args,
    deps.effectHost,
    { preflighted: reconcilePreflighted },
  );
  if (reconcileBlockRefusal !== undefined) {
    return {
      result: { ok: false, output: reconcileBlockRefusal, error: reconcileBlockRefusal },
      expected: true,
    };
  }

  const observePendingRefusal = effectReconcileBlockObservePendingRefusal(
    deps.workspace,
    call.name,
    parsed.args,
    deps.effectHost,
  );
  if (observePendingRefusal !== undefined) {
    return {
      result: { ok: false, output: observePendingRefusal, error: observePendingRefusal },
      expected: true,
    };
  }

  const unknownResourceRefusal = r170ResourceGateRefusal(
    call.name,
    parsed.args,
    deps.workspace,
    frozenUnknownResourceKeys(deps.effectHost),
    deps.effectHost,
  );
  if (unknownResourceRefusal !== undefined) {
    return {
      result: { ok: false, output: unknownResourceRefusal, error: unknownResourceRefusal },
      expected: true,
    };
  }

  // P0-1 / ruling 649: under =require, refuse ambient and shape-ineligible tools
  // before Guard ask and pre-tool hooks (hooks must not side-effect a dead path).
  // Under EXTENDED=1 for MCP tools / preview.start, defer until AFTER Guard/hooks.
  const requirePreflight = effectHostKernelRequirePreflight(call.name, parsed.args);
  if (
    requirePreflight !== undefined &&
    deferredKernelMcpRefusal === undefined &&
    deferredKernelPreviewStart === undefined &&
    deferredKernelShellSession === undefined
  ) {
    if (extendedKernelMcp && isMcpToolName(call.name)) {
      deferredKernelMcpRefusal = requirePreflight;
    } else if (
      extendedKernelMcp &&
      call.name === "preview" &&
      typeof parsed.args.action === "string" &&
      parsed.args.action.trim() === "start"
    ) {
      deferredKernelPreviewStart = requirePreflight;
    } else if (
      extendedKernelMcp &&
      call.name === "shell_session" &&
      typeof parsed.args.mode === "string" &&
      (parsed.args.mode.trim() === "start" ||
        parsed.args.mode.trim() === "write" ||
        parsed.args.mode.trim() === "resize")
    ) {
      deferredKernelShellSession = requirePreflight;
    } else {
      deps.effectHost?.recordExecute(
        effectId,
        effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: false }),
      );
      return {
        result: { ok: false, output: requirePreflight, error: requirePreflight },
        expected: true,
      };
    }
  }

  // P0-1 / ruling 653: under =default/=1, refuse never-routable tools before Guard.
  // Under EXTENDED=1 for MCP tools / preview.start (**1106**) / shell_session start|write|resize (**1116**/**1122**), defer until AFTER Guard/hooks.
  const noAmbientTool = effectHostNoAmbientToolPreflight(call.name, process.env, parsed.args);
  if (
    noAmbientTool !== undefined &&
    deferredKernelMcpRefusal === undefined &&
    deferredKernelPreviewStart === undefined &&
    deferredKernelShellSession === undefined
  ) {
    if (extendedKernelMcp && isMcpToolName(call.name)) {
      deferredKernelMcpRefusal = noAmbientTool;
    } else if (
      extendedKernelMcp &&
      call.name === "preview" &&
      typeof parsed.args.action === "string" &&
      parsed.args.action.trim() === "start"
    ) {
      deferredKernelPreviewStart = noAmbientTool;
    } else if (
      extendedKernelMcp &&
      call.name === "shell_session" &&
      typeof parsed.args.mode === "string" &&
      (parsed.args.mode.trim() === "start" ||
        parsed.args.mode.trim() === "write" ||
        parsed.args.mode.trim() === "resize")
    ) {
      deferredKernelShellSession = noAmbientTool;
    } else {
      deps.effectHost?.recordExecute(
        effectId,
        effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: false }),
      );
      return {
        result: { ok: false, output: noAmbientTool, error: noAmbientTool },
        expected: true,
      };
    }
  }

  const admission = admissionFor(call.name, parsed.args, deps.workspace);
  if (admission !== undefined && admission.kind === "guard" && admission.action.kind === "shell.exec") {
    const splitRefusal = shellCompoundRefusal(admission.action.target);
    if (splitRefusal !== undefined) return { result: { ok: false, output: splitRefusal, error: splitRefusal }, expected: true };
  }

  if (admission === undefined) {
    // Fail closed: a tool without an admission never runs. Unmapped is a bug,
    // not a permission.
    const message = `HZ_PRECONDITION_FAILED: no admission mapping for tool "${call.name}"; the call was refused before execution`;
    return { result: { ok: false, output: message, error: message } };
  }
  let leaseId: string | undefined;
  let admitted: GuardAction | undefined;
  /** Full batch the loop admitted (ruling 577): tool-level checks ride any sibling. */
  let admittedBatch: GuardAction[] = [];
  if (admission.kind === "guard") {
    const primary = withCallIntent(admission.action, parsed.args, deps.workspace);
    const extras = (admission.also ?? []).map((a) => withCallIntent(a, parsed.args, deps.workspace));
    const primaryChecks =
      primary.kind === "shell.exec"
        ? guardActionsForShellCommand(primary.target, primary)
        : [primary];
    const toAdmit = [...primaryChecks, ...extras];
    admitted = primary;
    admittedBatch = toAdmit;
    // Multi-resource projector (ruling 563): check every resource first, then
    // fold deny > ask > allow so a later deny never follows a premature ask.
    const batch: Array<{ action: GuardAction; decision: GuardDecision }> = [];
    for (const action of toAdmit) {
      const decision = await gate.check(action);
      leaseId = decision.leaseId ?? gate.leaseFor(action) ?? leaseId;
      await logEffectGuardDecision(deps, faults, {
        effectId,
        callId: call.id,
        tool: call.name,
        action,
        decision: decision.decision,
        reason: decision.reason,
      });
      const policyRev = deps.kernel.drainPolicyRevisionChange();
      if (policyRev !== undefined) {
        await logEvent(
          deps,
          faults,
          EventTypes.policyRevisionChanged,
          {
            scope: "workspace",
            previousRevision: policyRev.previousRevision,
            newRevision: policyRev.newRevision,
            digest: policyRev.digest,
            source: "file",
          },
          { kind: "system", id: "hz-policy" },
        );
      }
      const minted = grantBoundLeaseMint(decision.reason, decision.leaseId);
      if (minted !== undefined && decision.leaseId !== undefined) {
        await logEffectLeaseIssued(deps, faults, {
          effectId,
          callId: call.id,
          tool: call.name,
          leaseId: decision.leaseId,
          kind: action.kind,
          target: action.target,
          source: "grant_bound",
          ...(minted.grantId !== undefined ? { grantId: minted.grantId } : {}),
        });
      }
      batch.push({ action, decision });
    }
    const folded = foldPermissionEffects(
      batch.map((entry) =>
        guardEffectivelyAllows(entry.decision) ? "allow" : (entry.decision.decision as PermissionEffect),
      ),
    );
    if (folded === "deny") {
      const deniedEntry = batch.find((entry) => entry.decision.decision === "deny") ?? batch[0]!;
      const denied = `DENIED by policy: ${deniedEntry.decision.reason ?? deniedEntry.action.kind}`;
      return { result: { ok: false, output: denied, error: denied }, expected: true };
    }
    if (folded === "ask") {
      const resources = toAdmit.map((action) => action.target).filter((target) => target.trim() !== "");
      // Reviewable before writing: a write/edit ask carries the projected diff
      // when it can be computed cheaply; any problem (unreadable file, no
      // exact match) silently omits it — the ask itself is unchanged.
      let approvalPreview: string | undefined;
      if (call.name === "write" || call.name === "edit") {
        const projected = projectChange(call.name, parsed.args, deps.workspace);
        if (projected.ok) approvalPreview = unifiedDiff(projected.before, projected.after, projected.rel, 60);
      }
      const askEntries = batch.filter(
      (entry) => !guardEffectivelyAllows(entry.decision) && entry.decision.decision === "ask",
    );
      // §8 #6 / ruling 577: one human decision covers the whole multi-resource
      // ask batch (projector still lists every resource).
      const primary = askEntries[0]!;
      const request = {
        ...approvalRequestFor(call.name, primary.action, deps.workspace),
        ...(resources.length > 1 ? { resources } : {}),
      };
      const linkLease = primary.decision.leaseId ?? gate.leaseFor(primary.action) ?? leaseId;
      const asked: ApprovalRequest & { preview?: string } = {
        ...request,
        effectId,
        tool: call.name,
        ...(linkLease !== undefined ? { leaseId: linkLease } : {}),
        ...(approvalPreview !== undefined ? { preview: approvalPreview } : {}),
      };
      await logEvent(
        deps,
        faults,
        EventTypes.approvalRequest,
        {
          callId: call.id,
          tool: call.name,
          kind: primary.action.kind,
          target: primary.action.target,
          title: request.title,
          ...(resources.length > 1 ? { resources } : {}),
        },
        { kind: "system", id: "hz-guard" },
      );
      // D-6: a typed, additive `approval` RuntimeEvent for the canonical turn
      // frame layer. The durable hz.guard.approval.* append above is unchanged;
      // an older consumer ignores this variant and the session.event stream
      // keeps its byte-identical shape.
      emit(deps.callbacks, {
        type: "approval",
        message: request.title,
        callId: call.id,
        tool: call.name,
      });
      let approved = false;
      let steeringFeedback: string | undefined;
      let declinedError: unknown;
      try {
        approved = await gate.approve(asked, primary.action);
      } catch (err) {
        if (isPermissionCorrectedError(err)) {
          approved = false;
          steeringFeedback = err.feedback;
        } else if (isPermissionDeclinedError(err)) {
          approved = false;
          declinedError = err;
        } else {
          approved = false;
        }
      }
      // I-4 / ruling 506 residual: `guard.decision` local analytics (terminal
      // is the closed decision token). No tool name / path / preview text is
      // copied — only scalar, content-free fields. Lazy import avoids a module
      // cycle (analytics-log -> event-catalogue -> loop).
      const { appendAnalyticsEvent } = await import("./analytics-log");
      await appendAnalyticsEvent({
        workspace: deps.workspace,
        kernel: deps.kernel,
        event: "guard.decision",
        sessionId: deps.sessionId,
        terminal: approved ? "approved" : "declined",
        errorCode: primary.action.kind,
      });
      for (const entry of askEntries) {
        await logEvent(
          deps,
          faults,
          EventTypes.approvalDecision,
          {
            callId: call.id,
            tool: call.name,
            kind: entry.action.kind,
            decision: approved ? "approved" : steeringFeedback !== undefined ? "corrected" : "declined",
            ...(steeringFeedback !== undefined ? { steering: steeringFeedback } : {}),
            ...(resources.length > 1 ? { resources } : {}),
          },
          { kind: "human", id: "user" },
        );
        await logEffectGuardDecision(deps, faults, {
          effectId,
          callId: call.id,
          tool: call.name,
          action: entry.action,
          decision: approved ? "ask" : "deny",
          reason: approved ? "user_approved" : steeringFeedback !== undefined ? "user_corrected" : "user_declined",
        });
      }
      if (declinedError !== undefined) {
        throw declinedError;
      }
      if (approved && toAdmit.length > 1) {
        // Atomic multi-resource leases (**682** / 577 residual): one yes plans a
        // held one-use lease per admitted exact target; mint is all-or-nothing —
        // partial mint failure drops the batch leases and keeps turn-cache only.
        type BatchLeasePlan = {
          action: (typeof toAdmit)[number];
          existingLeaseId: string | undefined;
          needsMint: boolean;
        };
        const plans: BatchLeasePlan[] = toAdmit.map((action) => {
          const batchEntry = batch.find(
            (entry) => entry.action.kind === action.kind && entry.action.target === action.target,
          );
          const existingLeaseId = batchEntry?.decision.leaseId ?? gate.leaseFor(action);
          const needsMint =
            existingLeaseId === undefined &&
            action.target !== "" &&
            !action.target.endsWith("*") &&
            (KNOWN_GUARD_KINDS as readonly string[]).includes(action.kind);
          return { action, existingLeaseId, needsMint };
        });
        const minted: Lease[] = [];
        let mintFailed = false;
        if (typeof deps.sessionId === "string" && deps.sessionId !== "") {
          try {
            for (const plan of plans) {
              if (!plan.needsMint) continue;
              minted.push(
                await mintHumanApprovalLease(
                  deps.kernel,
                  plan.action.kind,
                  plan.action.target,
                  deps.sessionId,
                  SESSION_LEASE_TTL_MS,
                ),
              );
            }
          } catch {
            mintFailed = true;
            minted.length = 0;
          }
        } else if (plans.some((p) => p.needsMint)) {
          mintFailed = true;
        }
        if (!mintFailed && minted.length > 0) {
          let mintIdx = 0;
          for (let planIdx = 0; planIdx < plans.length; planIdx++) {
            const plan = plans[planIdx]!;
            let actionLeaseId = plan.existingLeaseId;
            if (plan.needsMint) {
              const lease = minted[mintIdx++]!;
              deps.sessionLeases.push(lease);
              actionLeaseId = lease.leaseId;
              if (planIdx > 0) {
                await logEffectLeaseIssued(deps, faults, {
                  effectId,
                  callId: call.id,
                  tool: call.name,
                  leaseId: lease.leaseId,
                  kind: plan.action.kind,
                  target: plan.action.target,
                  expiresAt: lease.expiry,
                  source: "approval_batch",
                });
              }
            }
            gate.markAllowed(plan.action, actionLeaseId);
            if (actionLeaseId !== undefined) leaseId = actionLeaseId;
          }
        } else {
          for (const plan of plans) {
            gate.markAllowed(plan.action, plan.existingLeaseId);
            if (plan.existingLeaseId !== undefined) leaseId = plan.existingLeaseId;
          }
        }
      } else if (approved) {
        for (const entry of askEntries) {
          gate.markAllowed(entry.action);
          leaseId = gate.leaseFor(entry.action) ?? leaseId;
        }
      }
      if (!approved) {
        if (steeringFeedback !== undefined) {
          return {
            result: {
              ok: false,
              output: formatSteeringToolOutput(steeringFeedback),
              error: steeringFeedback,
            },
            expected: true,
          };
        }
        return {
          result: { ok: false, output: "DECLINED by the user", error: "DECLINED by the user" },
          expected: true,
        };
      }
    }
  }

  const reconcilePreToolRefusal = effectReconcileBlockPreToolHookRefusal(
    deps.workspace,
    deps.sessionId,
    hooks,
    deps.effectHost,
  );
  if (reconcilePreToolRefusal !== undefined) {
    return {
      result: { ok: false, output: reconcilePreToolRefusal, error: reconcilePreToolRefusal },
      expected: true,
    };
  }

  // hooks v1: the admitted call, once Guard/approval allowed it. A pre hook can
  // only narrow further (H2 — it never allows what the guard asked or denied);
  // a denying or failed hook sinks into the standard tool-result shape.
  const hookDecision = await runPreToolHooks(hooks, {
    sessionId: deps.sessionId,
    workspace: deps.workspace,
    callId: call.id,
    tool: call.name,
    args: parsed.args,
    onNotice: (message) => emit(deps.callbacks, { type: "notice", message }),
    onEvent: (type, payload) => void logEvent(deps, faults, type, payload, { kind: "system", id: "hz-hook" }),
    admit: hookSpawnAdmission(gate),
    kernelExec: deps.kernelHookExec,
  });
  if (hookDecision.decision === "deny") {
    const denied = `DENIED by hook: ${hookDecision.reason}`;
    return { result: { ok: false, output: denied, error: denied }, expected: true };
  }

  deps.effectHost?.recordAllow(effectId, { leaseId });

  if (deferredKernelMcpRefusal !== undefined) {
    // Rulings **985**/**987**: EXTENDED may metadata-admit or stdio-execute MCP
    // only AFTER admissionFor, GuardGate.check/approve, and runPreToolHooks.
    const mcpRoute = await tryKernelMcpOnEffectHostRefuse(
      deps,
      call.name,
      parsed.args,
      effectId,
      { admittedByLoop: true },
    );
    if (mcpRoute?.kind === "stdio-executed") {
      deps.effectHost?.recordExecute(
        effectId,
        effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: true }),
      );
      return { result: { ok: true, output: mcpRoute.output }, expected: true, leaseId };
    }
    const output =
      mcpRoute?.kind === "metadata-admitted"
        ? `${deferredKernelMcpRefusal} ${mcpRoute.notice}`
        : deferredKernelMcpRefusal;
    deps.effectHost?.recordExecute(
      effectId,
      effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: false }),
    );
    return {
      result: { ok: false, output, error: output },
      expected: true,
      leaseId,
    };
  }

  if (deferredKernelPreviewStart !== undefined) {
    // Ruling **1106**: EXTENDED preview.start OwnerLog after Guard/hooks.
    const command =
      typeof parsed.args.command === "string" && parsed.args.command.trim() !== ""
        ? parsed.args.command.trim()
        : undefined;
    if (command === undefined) {
      const output = `${deferredKernelPreviewStart} (preview.start requires command under EXTENDED OwnerLog route)`;
      deps.effectHost?.recordExecute(
        effectId,
        effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: false }),
      );
      return { result: { ok: false, output, error: output }, expected: true, leaseId };
    }
    const cwd =
      typeof parsed.args.cwd === "string" && parsed.args.cwd.trim() !== ""
        ? parsed.args.cwd.trim()
        : undefined;
    const routed = await tryKernelPreviewStartRoute(
      deps.kernel,
      deps.workspace,
      effectId,
      { command, ...(cwd !== undefined ? { cwd } : {}) },
      { sessionId: deps.sessionId, admittedByLoop: true },
    );
    if (routed?.result.ok === true) {
      // Register in Bun preview map so status/stop work (stop may still use Bun kill;
      // kernel preview.stop is available for the same id under EXTENDED).
      const { registerKernelPreview } = await import("../tools/preview");
      registerKernelPreview({
        id: routed.previewId,
        pid: routed.pid,
        cmd: routed.command,
        cwd: cwd ?? deps.workspace,
        sessionId: deps.sessionId,
        logPath: routed.logPath,
        workspace: deps.workspace,
        kernel: deps.kernel,
      });
      deps.effectHost?.recordExecute(
        effectId,
        effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: true }),
      );
      return { result: { ok: true, output: routed.result.output }, expected: true, leaseId };
    }
    const output =
      routed?.result.error ??
      routed?.result.output ??
      deferredKernelPreviewStart;
    deps.effectHost?.recordExecute(
      effectId,
      effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: false }),
    );
    return { result: { ok: false, output, error: output }, expected: true, leaseId };
  }

  if (deferredKernelShellSession !== undefined) {
    // Ruling **1116**: EXTENDED shell_session start|write OwnerLog after Guard/hooks.
    const mode =
      typeof parsed.args.mode === "string" ? parsed.args.mode.trim() : "";
    if (mode === "start") {
      const command =
        typeof parsed.args.command === "string" && parsed.args.command.trim() !== ""
          ? parsed.args.command.trim()
          : undefined;
      if (command === undefined) {
        const output = `${deferredKernelShellSession} (shell_session.start requires command under EXTENDED OwnerLog route)`;
        deps.effectHost?.recordExecute(
          effectId,
          effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: false }),
        );
        return { result: { ok: false, output, error: output }, expected: true, leaseId };
      }
      const cwd =
        typeof parsed.args.cwd === "string" && parsed.args.cwd.trim() !== ""
          ? parsed.args.cwd.trim()
          : undefined;
      // Ruling 1121: forward optional cols/rows for native PTY TIOCSWINSZ (**1120**).
      const colsRaw = parsed.args.cols;
      const rowsRaw = parsed.args.rows;
      const cols =
        typeof colsRaw === "number" && Number.isFinite(colsRaw) && colsRaw > 0
          ? Math.trunc(colsRaw)
          : typeof colsRaw === "string" && Number.isFinite(Number(colsRaw)) && Number(colsRaw) > 0
            ? Math.trunc(Number(colsRaw))
            : undefined;
      const rows =
        typeof rowsRaw === "number" && Number.isFinite(rowsRaw) && rowsRaw > 0
          ? Math.trunc(rowsRaw)
          : typeof rowsRaw === "string" && Number.isFinite(Number(rowsRaw)) && Number(rowsRaw) > 0
            ? Math.trunc(Number(rowsRaw))
            : undefined;
      const routed = await tryKernelShellSessionStartRoute(
        deps.kernel,
        deps.workspace,
        effectId,
        {
          command,
          ...(cwd !== undefined ? { cwd } : {}),
          ...(cols !== undefined ? { cols } : {}),
          ...(rows !== undefined ? { rows } : {}),
        },
        { sessionId: deps.sessionId, admittedByLoop: true },
      );
      if (routed?.result.ok === true) {
        const { registerKernelShellSession } = await import("../tools/interactive-exec");
        registerKernelShellSession({
          id: routed.sessionId,
          pid: routed.pid,
          command: routed.command,
          ownerSessionId: deps.sessionId,
          workspace: deps.workspace,
          logPath: routed.logPath,
          kernel: deps.kernel,
          pty: routed.pty,
          ptyBackend: routed.ptyBackend,
          cols: routed.cols,
          rows: routed.rows,
          winsizeApplied: routed.winsizeApplied,
          sigwinchSent: routed.sigwinchSent,
          ptyDaemon: routed.ptyDaemon,
        });
        deps.effectHost?.recordExecute(
          effectId,
          effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: true }),
        );
        return { result: { ok: true, output: routed.result.output }, expected: true, leaseId };
      }
      const output =
        routed?.result.error ??
        routed?.result.output ??
        deferredKernelShellSession;
      deps.effectHost?.recordExecute(
        effectId,
        effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: false }),
      );
      return { result: { ok: false, output, error: output }, expected: true, leaseId };
    }
    if (mode === "write") {
      const sessionId =
        typeof parsed.args.sessionId === "string" ? parsed.args.sessionId.trim() : "";
      const input = typeof parsed.args.input === "string" ? parsed.args.input : "";
      if (sessionId === "") {
        const output = `${deferredKernelShellSession} (shell_session.write requires sessionId under EXTENDED OwnerLog route)`;
        deps.effectHost?.recordExecute(
          effectId,
          effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: false }),
        );
        return { result: { ok: false, output, error: output }, expected: true, leaseId };
      }
      const routed = await tryKernelShellSessionWriteRoute(
        deps.kernel,
        deps.workspace,
        effectId,
        { sessionId, input },
        { sessionId: deps.sessionId, admittedByLoop: true },
      );
      if (routed?.result.ok === true) {
        deps.effectHost?.recordExecute(
          effectId,
          effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: true }),
        );
        return { result: { ok: true, output: routed.result.output }, expected: true, leaseId };
      }
      const output =
        routed?.result.error ??
        routed?.result.output ??
        deferredKernelShellSession;
      deps.effectHost?.recordExecute(
        effectId,
        effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: false }),
      );
      return { result: { ok: false, output, error: output }, expected: true, leaseId };
    }
    if (mode === "resize") {
      const sessionId =
        typeof parsed.args.sessionId === "string" ? parsed.args.sessionId.trim() : "";
      if (sessionId === "") {
        const output = `${deferredKernelShellSession} (shell_session.resize requires sessionId under EXTENDED OwnerLog route)`;
        deps.effectHost?.recordExecute(
          effectId,
          effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: false }),
        );
        return { result: { ok: false, output, error: output }, expected: true, leaseId };
      }
      const colsRaw = parsed.args.cols;
      const rowsRaw = parsed.args.rows;
      const cols =
        typeof colsRaw === "number" && Number.isFinite(colsRaw) && colsRaw > 0
          ? Math.trunc(colsRaw)
          : undefined;
      const rows =
        typeof rowsRaw === "number" && Number.isFinite(rowsRaw) && rowsRaw > 0
          ? Math.trunc(rowsRaw)
          : undefined;
      const routed = await tryKernelShellSessionResizeRoute(
        deps.kernel,
        deps.workspace,
        effectId,
        {
          sessionId,
          ...(cols !== undefined ? { cols } : {}),
          ...(rows !== undefined ? { rows } : {}),
        },
        { sessionId: deps.sessionId, admittedByLoop: true },
      );
      if (routed?.result.ok === true) {
        const { updateKernelShellSessionWinsize } = await import("../tools/interactive-exec");
        updateKernelShellSessionWinsize(sessionId, {
          cols: routed.cols,
          rows: routed.rows,
          winsizeApplied: routed.winsizeApplied,
          sigwinchSent: routed.sigwinchSent,
        });
        deps.effectHost?.recordExecute(
          effectId,
          effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: true }),
        );
        return { result: { ok: true, output: routed.result.output }, expected: true, leaseId };
      }
      const output =
        routed?.result.error ??
        routed?.result.output ??
        deferredKernelShellSession;
      deps.effectHost?.recordExecute(
        effectId,
        effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: false }),
      );
      return { result: { ok: false, output, error: output }, expected: true, leaseId };
    }
    const output = `${deferredKernelShellSession} (shell_session OwnerLog route expects mode start|write|resize)`;
    deps.effectHost?.recordExecute(
      effectId,
      effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: false }),
    );
    return { result: { ok: false, output, error: output }, expected: true, leaseId };
  }

  // A default/opt-in KernelClient with no trusted Rust transport may execute
  // through its local Bun fallback. Strict posture must refuse before route
  // helpers can dispatch there, not only after an undefined route result.
  const localFallbackRefusal = effectHostNoAmbientFallbackRefusal(call.name, false, process.env, parsed.args);
  if (localFallbackRefusal && (await deps.kernel.start()) !== "trusted") {
    deps.effectHost?.recordExecute(
      effectId,
      effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: false }),
    );
    return { result: { ok: false, output: localFallbackRefusal, error: localFallbackRefusal }, expected: true, leaseId };
  }

  // An untrusted KernelClient executes fs.edit/fs.write locally. That is still
  // ambient Bun. Refuse shape-eligible ast_edit before that route when
  // EffectHost is on and the Rust kernel is not trusted.
  const astHostMode = effectHostKernelMode();
  if (
    call.name === "ast_edit" &&
    (astHostMode === "default" || astHostMode === "opt-in") &&
    astEditArgsEligibleForKernelRoute(parsed.args) &&
    (await deps.kernel.start()) !== "trusted"
  ) {
    const projectionMiss = await classifyAstEditKernelProjectionMiss(deps.workspace, parsed.args);
    const detail = projectionMiss
      ? astEditProjectionMissRequireDetail(projectionMiss)
      : "kernel route unavailable for a shape-eligible ast_edit";
    const refusal = `[effect-host-kernel] refused ast_edit: ${detail}; ambient fallback is blocked`;
    deps.effectHost?.recordExecute(
      effectId,
      effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: false }),
    );
    return { result: { ok: false, output: refusal, error: refusal }, expected: true, leaseId };
  }

  // write/edit/apply_patch/shell/undo follow the same local KernelClient path.
  // An untrusted kernel would mutate or spawn in-process; EffectHost-on
  // refuses that instead of treating the local fallback as a route.
  if (
    (call.name === "write" || call.name === "edit" || call.name === "apply_patch" || call.name === "shell" || call.name === "undo") &&
    (astHostMode === "default" || astHostMode === "opt-in") &&
    (await deps.kernel.start()) !== "trusted"
  ) {
    const refusal = `[effect-host-kernel] refused ${call.name}: Rust kernel is not trusted; ambient fallback is blocked`;
    deps.effectHost?.recordExecute(
      effectId,
      effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: false }),
    );
    return { result: { ok: false, output: refusal, error: refusal }, expected: true, leaseId };
  }

  let kernelRouted = false;
  if (effectHostKernelMutationEnabled()) {
    let routed:
      | Awaited<ReturnType<typeof tryKernelWriteRoute>>
      | undefined;
    if (call.name === "write" && writeArgsEligibleForKernelRoute(parsed.args)) {
      routed = await tryKernelWriteRoute(deps.kernel, deps.workspace, deps.sessionId, effectId, parsed.args, {
        admittedByLoop: true,
      });
    } else if (call.name === "edit" && editArgsEligibleForKernelRoute(parsed.args)) {
      routed = await tryKernelEditRoute(deps.kernel, deps.workspace, deps.sessionId, effectId, parsed.args, {
        admittedByLoop: true,
      });
    } else if (call.name === "shell" && shellArgsEligibleForKernelRoute(parsed.args)) {
      routed = await tryKernelShellRoute(deps.kernel, deps.workspace, effectId, parsed.args, {
        sessionId: deps.sessionId, admittedByLoop: true,
      });
    } else if (call.name === "apply_patch" && applyPatchArgsEligibleForKernelRoute(parsed.args)) {
      routed = await tryKernelApplyPatchRoute(
        deps.kernel,
        deps.workspace,
        deps.sessionId,
        effectId,
        parsed.args,
        { admittedByLoop: true },
      );
    } else if (call.name === "ast_edit" && astEditArgsEligibleForKernelRoute(parsed.args)) {
      routed = await tryKernelAstEditRoute(
        deps.kernel,
        deps.workspace,
        deps.sessionId,
        effectId,
        parsed.args,
        { admittedByLoop: true },
      );
    } else if (call.name === "undo") {
      routed = await tryKernelUndoRoute(
        deps.kernel,
        deps.workspace,
        deps.sessionId,
        effectId,
        parsed.args,
      );
    }
    if (routed !== undefined) {
      kernelRouted = true;
      if (routed.issuedLease !== undefined) {
        await logEffectLeaseIssued(deps, faults, {
          effectId,
          callId: call.id,
          tool: call.name,
          leaseId: routed.issuedLease.leaseId,
          kind: routed.issuedLease.kind,
          target: routed.issuedLease.target,
          expiresAt: routed.issuedLease.expiresAt,
          source: "kernel_transfer",
        });
        leaseId = routed.issuedLease.leaseId;
      }
      if (routed.journalRecordFailed) {
        emit(deps.callbacks, { type: "notice", message: EFFECT_HOST_KERNEL_JOURNAL_FAIL_NOTICE });
      }
      deps.effectHost?.recordExecute(
        effectId,
        effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: routed.result.ok }),
      );
      return { result: routed.result, leaseId, kernelRouteObserve: routed.kernelObserve };
    }
  }

  if (effectHostKernelRequireMode()) {
    const astEditProjectionMiss =
      call.name === "ast_edit" && !kernelRouted && astEditArgsEligibleForKernelRoute(parsed.args)
        ? await classifyAstEditKernelProjectionMiss(deps.workspace, parsed.args)
        : undefined;
    const applyPatchProjectionMiss =
      call.name === "apply_patch" && !kernelRouted
        ? await classifyApplyPatchKernelProjectionMiss(deps.workspace, parsed.args)
        : undefined;
    const requireRefusal = effectHostKernelRequireRefusal(call.name, parsed.args, kernelRouted, {
      ...(astEditProjectionMiss ? { astEditProjectionMiss } : {}),
      ...(applyPatchProjectionMiss ? { applyPatchProjectionMiss } : {}),
    });
    if (requireRefusal) {
      deps.effectHost?.recordExecute(
        effectId,
        effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: false }),
      );
      return { result: { ok: false, output: requireRefusal, error: requireRefusal }, expected: true, leaseId };
    }
  }

  // Opt-in strict posture for default/opt-in modes: no silent ambient Bun
  // fallback for mutations the kernel could not route. Keep this outside the
  // require-only block; the helper intentionally handles only non-require modes.
  const noAmbientFallback = effectHostNoAmbientFallbackRefusal(call.name, kernelRouted, process.env, parsed.args);
  if (noAmbientFallback) {
    deps.effectHost?.recordExecute(
      effectId,
      effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: false }),
    );
    return { result: { ok: false, output: noAmbientFallback, error: noAmbientFallback }, expected: true, leaseId };
  }

  // Shape-eligible ast_edit that the kernel did not route must not fall
  // through to ambient Bun. That covers invalid UTF-8, other projection
  // misses, and a unique or multi-site plan the kernel could not execute.
  const kernelMode = effectHostKernelMode();
  if (
    !kernelRouted &&
    call.name === "ast_edit" &&
    (kernelMode === "default" || kernelMode === "opt-in") &&
    astEditArgsEligibleForKernelRoute(parsed.args)
  ) {
    const projectionMiss = await classifyAstEditKernelProjectionMiss(deps.workspace, parsed.args);
    const detail = projectionMiss
      ? astEditProjectionMissRequireDetail(projectionMiss)
      : "kernel route unavailable for a shape-eligible ast_edit";
    const refusal = `[effect-host-kernel] refused ast_edit: ${detail}; ambient fallback is blocked`;
    deps.effectHost?.recordExecute(
      effectId,
      effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: false }),
    );
    return { result: { ok: false, output: refusal, error: refusal }, expected: true, leaseId };
  }

  // P0-1 / ruling 652: compound/interpreter shell must not Bun-fallback under =default/=1.
  const noAmbientShell = effectHostNoAmbientCompoundShellRefusal(call.name, parsed.args, kernelRouted);
  if (noAmbientShell) {
    deps.effectHost?.recordExecute(
      effectId,
      effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: false }),
    );
    return { result: { ok: false, output: noAmbientShell, error: noAmbientShell }, expected: true, leaseId };
  }

  // P0-1 / rulings 667, 937: shape-ineligible write/edit/apply_patch/ast_edit must not Bun-fallback under =default/=1.
  const noAmbientShape = effectHostNoAmbientShapeIneligibleMutationRefusal(
    call.name,
    parsed.args,
    kernelRouted,
  );
  if (noAmbientShape) {
    deps.effectHost?.recordExecute(
      effectId,
      effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: false }),
    );
    return { result: { ok: false, output: noAmbientShape, error: noAmbientShape }, expected: true, leaseId };
  }

  const rideParent = (a: GuardAction): GuardAction | undefined =>
    admittedBatch.find((x) => x.kind === a.kind && x.target === a.target) ?? admitted;
  const toolGuard = async (a: GuardAction): Promise<GuardDecision> => {
    const d = await gate.check(a, rideParent(a));
    if (guardEffectivelyAllows(d)) {
      return { ...d, decision: "allow" as GuardDecision["decision"] };
    }
    return d;
  };
  const context: ToolContext = {
    cwd: deps.workspace,
    workspace: deps.workspace,
    sessionId: deps.sessionId,
    permissionMode: deps.permissionMode,
    signal: deps.signal,
    // B-2: the model's context window drives the repo-map no-files budget cap.
    contextWindowTokens: windowForModel(deps.model),
    // A tool-level check rides the loop decision for this call when it admits
    // the same kind+target — including multi-resource siblings (ruling 577).
    guard: toolGuard,
    approve: (req: ApprovalRequest, action?: GuardAction) => gate.approve(req, action),
    receipt: (rec: ReceiptInput) => deps.kernel.issueReceipt(rec),
    delegate: deps.delegate,
    kernel: deps.kernel,
    // Opt-in POST-EDIT notice for apply_patch (diagnostics run only after the
    // edit is on disk; never reject/block). Installed only under the flag so a
    // default run has no hook and no chance to load config or spawn a server.
    postEditDiagnosticsNotice:
      process.env.HZ_APPLY_PATCH_LSP_NOTICE === "1"
        ? createPostEditDiagnosticsNotice({
            sessionId: deps.sessionId,
            workspace: deps.workspace,
            cwd: deps.workspace,
            hooks: {
              guard: toolGuard,
              approve: (req: ApprovalRequest, action?: GuardAction) => gate.approve(req, action),
            },
            signal: deps.signal,
            configLoader: () => loadConfig().lsp,
          })
        : undefined,
    askUser: deps.askUser,
    sessionAccess: createSessionToolAccess(deps.store, deps.workspace),
  };

  try {
    if (call.name === "shell" && (process.env.HZ_SHELL_SNAPSHOT_OBSERVE === "1" || deps.effectHost !== undefined)) {
      parsed.args.__preSnapshot = takeWorkspaceFsSnapshot(deps.workspace);
    }
    const result = normalizeToolResult(
      await executeToolWithDefectTunnel(tool, stripToolOutputContinuationArgs(parsed.args), context),
    );
    const childEffectIds = result.childEffectIds?.length ? [...result.childEffectIds] : undefined;
    deps.effectHost?.recordExecute(
      effectId,
      effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, {
        ok: result.ok,
        ...(childEffectIds?.length ? { childEffectIds } : {}),
      }),
    );
    return { result, leaseId, ...(childEffectIds?.length ? { childEffectIds } : {}) };
  } catch (err) {
    if (isPermissionDeclinedError(err)) {
      deps.effectHost?.recordExecute(
        effectId,
        effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: false }),
      );
      throw err;
    }
    if (isPermissionCorrectedError(err)) {
      deps.effectHost?.recordExecute(
        effectId,
        effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: false }),
      );
      return {
        result: {
          ok: false,
          output: formatSteeringToolOutput(err.feedback),
          error: err.feedback,
        },
        leaseId,
        expected: true,
      };
    }
    const message = errorMessage(err);
    deps.effectHost?.recordExecute(
      effectId,
      effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: false }),
    );
    return { result: { ok: false, output: `Tool ${call.name} failed: ${message}`, error: message }, leaseId };
  }
}

/**
 * Issue one tool receipt and, best-effort, log its issuance. Returns true on
 * success; on failure the per-call notice is kept and the run-level fault is
 * recorded, so a run that lost a receipt can never report success.
 */
async function issueToolReceipt(
  deps: LoopDeps,
  faults: RunFaults,
  call: ToolCall,
  parsed: { args: Record<string, unknown> },
  result: ToolResult,
  leaseId: string | undefined,
  effectId: string,
  kernelRouteObserve?: KernelExecutePostimageObserve,
  childEffectIds?: readonly string[],
  staged?: boolean,
  refusedBeforeExecution?: boolean,
): Promise<{ receiptId: string; receiptSeq: number } | undefined> {
  try {
    const postimageMissing = assessPostimageMissingAtObserve(call.name, parsed.args, deps.workspace, result.ok);
    if (postimageMissing.missing && postimageMissing.path) {
      emit(deps.callbacks, {
        type: "notice",
        message: postimageMissingAtObserveNotice(call.name, postimageMissing.path),
      });
    }
    const postimage =
      postimageMissing.missing
        ? undefined
        : kernelRouteObserve !== undefined &&
            (call.name === "write" ||
              call.name === "edit" ||
              call.name === "apply_patch" ||
              call.name === "ast_edit")
          ? computeReceiptPostimageFromKernel(
              call.name,
              parsed.args,
              deps.workspace,
              result.ok,
              kernelRouteObserve,
            )
          : computeReceiptPostimage(call.name, parsed.args, deps.workspace, result.ok);
    const postimageFields = receiptPostimageFields(postimage);
    if (postimage !== undefined && !postimage.observationStable) {
      emit(deps.callbacks, { type: "notice", message: postimageObservationNotice(postimage) });
    }
    const observedResultDigest = toolResultDigest(result);
    const receipt = await deps.kernel.issueReceipt({
      action: "tool.execute",
      tool: call.name,
      argsDigest: sha256Hex(canonicalJson(parsed.args)),
      resultDigest: observedResultDigest,
      leaseId,
      effectId,
      ...(postimageFields ?? {}),
      ...(childEffectIds?.length ? { childEffectIds: [...childEffectIds] } : {}),
    });
    const digestEvidence = assessResultDigestEvidence(receipt.resultDigest, result);
    const kernelRouteResultDigestUnstable =
      kernelRouteObserve !== undefined &&
      (call.name === "shell" ||
        call.name === "write" ||
        call.name === "edit" ||
        call.name === "apply_patch") &&
      kernelRouteObserve.resultDigestStable === false
        ? false
        : undefined;
    const resultDigestEvidenceStable =
      kernelRouteResultDigestUnstable === false ? false : digestEvidence.stable;
    if (!digestEvidence.stable) {
      emit(deps.callbacks, {
        type: "notice",
        message: resultDigestEvidenceNotice(call.name, receipt.resultDigest, digestEvidence.observedDigest),
      });
    } else if (kernelRouteResultDigestUnstable === false) {
      const detail =
        call.name === "shell"
          ? "kernel shell.exec stream digest observe unstable"
          : call.name === "apply_patch"
            ? "kernel apply_patch aggregated result digest observe unstable"
            : "kernel fs mutation result digest observe unstable";
      emit(deps.callbacks, {
        type: "notice",
        message: `${detail} for ${call.name}; effect marked unknown`,
      });
    }
    deps.effectHost?.recordObserve(effectId, {
      receiptId: receipt.id,
      receiptSeq: receipt.seq,
      postimageDigest: postimageFields?.postimageDigest,
      postimageObservationStable: postimage?.observationStable,
      resultDigestEvidenceStable,
      postimageMissingAtObserve: postimageMissing.missing,
      ...(refusedBeforeExecution === true ? { refusedBeforeExecution: true } : {}),
      resourceKey: postimage?.path ?? postimageMissing.path,
    });
    await logEvent(
      deps,
      faults,
      EventTypes.receiptIssued,
      {
        receiptId: receipt.id,
        seq: receipt.seq,
        tool: call.name,
        callId: call.id,
        effectId,
        ...(postimageFields ?? {}),
        ...(postimage !== undefined && !postimage.observationStable
          ? { postimageObservationUnstable: true, postimagePath: postimage.path }
          : {}),
        ...(postimageMissing.missing && postimageMissing.path
          ? { postimageMissingAtObserve: true, postimagePath: postimageMissing.path }
          : {}),
        ...(!resultDigestEvidenceStable ? { resultDigestEvidenceUnstable: true } : {}),
      },
      { kind: "system", id: "hz-kernel" },
    );
    const verdict = deps.effectHost?.reconcileEffect(effectId) ?? "unknown";
    await mirrorEffectReconcileToKernel(deps.kernel, deps.effectHost?.getRecord(effectId));
    const settlePayload = {
      effectId,
      tool: call.name,
      callId: call.id,
      receiptId: receipt.id,
      receiptSeq: receipt.seq,
      verdict,
      ...(postimageFields ? { postimageDigest: postimageFields.postimageDigest } : {}),
      ...(postimage !== undefined && !postimage.observationStable
        ? { postimageObservationUnstable: true }
        : {}),
      ...(postimageMissing.missing ? { postimageMissingAtObserve: true } : {}),
      ...(!resultDigestEvidenceStable ? { resultDigestEvidenceUnstable: true } : {}),
    };
    if (verdict === "settled") {
      await logEvent(deps, faults, EventTypes.effectSettled, settlePayload, {
        kind: "system",
        id: "hz-effect",
      });
    } else {
      await logEvent(deps, faults, EventTypes.effectUnknown, settlePayload, {
        kind: "system",
        id: "hz-effect",
      });
      emit(deps.callbacks, {
        type: "effect.unknown",
        effectId,
        tool: call.name,
        receiptId: receipt.id,
        callId: call.id,
      });
    }
    deps.effectHost?.persistRecord(effectId, verdict);
    return { receiptId: receipt.id, receiptSeq: receipt.seq };
  } catch (err) {
    faults.noteReceipt(err);
    emit(deps.callbacks, { type: "notice", message: `could not issue a receipt: ${errorMessage(err)}` });
    return undefined;
  }
}

/**
 * What one `runToolCall` reports back to the batch loop: the locally counted
 * context cost, and the two facts the SAFETY-RAILS mistake tracker reads — the
 * tool's ok flag and whether it was a plan-mode staged call (staged calls
 * changed nothing, so they are never a `tool_execution_failed` mistake).
 */
interface ToolCallOutcome {
  tokens: number;
  ok: boolean;
  staged: boolean;
  /**
   * An ok:false that is the system working as designed, not the model
   * mistaking: a guard/hook denial, a user decline, a plan-mode refusal, an
   * edit-ladder miss (the result carries reflection feedback), or an empty
   * tool_search. Such a call neither counts as a mistake nor resets the tracker.
   */
  expected: boolean;
  /** SHA-256 of model-facing tool result text (action-stationarity rail). */
  fingerprint: string;
  /** True when a shell/exec tool exited with a non-zero return code. */
  nonZeroExit?: boolean;
}

/** Tools whose success means the model has seen or changed a path (nested instruction trigger). */
const LAZY_TRIGGER_TOOLS: ReadonlySet<string> = new Set(["read", "write", "edit", "apply_patch", "ast_edit"]);

const EXPECTED_MISS_TOOLS: ReadonlySet<string> = new Set(["edit", "apply_patch", "ast_edit", "tool_search"]);

async function runToolCall(
  deps: LoopDeps,
  gate: GuardGate,
  call: ToolCall,
  faults: RunFaults,
  evidence: RunEvidence,
  hooks: HooksConfig,
  // H9 (docs/15 §2.4): tool.post observation notes are collected here so the
  // next provider request can carry them as an attributed untrusted block.
  hookFragments: HookContextFragment[],
  // Lazy nested-instruction discovery (docs/10): a successful path-touching
  // tool registers the AGENTS.md/CLAUDE.md files above that path.
  lazy?: LazyInstructions,
  // T-4: failed steps still allowed once THIS failure is counted (for a call
  // whose arguments did not parse, the tighter of the mistake and format caps).
  // Absent for callers that run no mistake tracker.
  attemptsAfterFailure?: (formatError: boolean) => number,
  speculation?: TurnSpeculationLane,
  inStreamPrefetched?: ReadonlyMap<string, ToolResult>,
): Promise<ToolCallOutcome> {
  let parsed = parseCall(call);
  let repairNote: string | undefined;
  if (parsed.error === undefined && call.toolInputError === undefined) {
    const activeNames = new Set(
      toolSpecs(deps.sessionId)
        .filter((s) => deps.toolFilter === undefined || deps.toolFilter(s.name))
        .map((s) => s.name),
    );
    const directTool = getTool(call.name);
    if (directTool !== undefined && (deps.toolFilter === undefined || deps.toolFilter(call.name))) {
      activeNames.add(call.name);
    }
    const aliasPass = repairToolInput({
      tool: call.name,
      input: parsed.args,
      availableTools: activeNames,
    });
    const targetTool = getTool(aliasPass.tool);
    const repaired = repairToolInput({
      tool: aliasPass.tool,
      input: aliasPass.input,
      schema: targetTool?.parameters as RepairJsonSchema | undefined,
      availableTools: activeNames,
    });
    if (aliasPass.aliased) {
      call = { ...call, name: aliasPass.tool };
      repairNote = aliasPass.note;
    }
    if (repaired.repaired || aliasPass.repaired) {
      const mergedChanges = [...(parsed.repairs ?? []), ...aliasPass.changes, ...repaired.changes];
      parsed = {
        ...parsed,
        args: repaired.input,
        repaired: true,
        ...(mergedChanges.length > 0 ? { repairs: mergedChanges } : {}),
      };
    }
  }
  // First-admission reconciliation must run BEFORE the current effect begins
  // and before its tool.call event is logged. Otherwise it sees this call's
  // not-yet-issued receipt as an old orphan and latches a healthy session.
  effectReconcileBlockRefusal(deps.workspace, deps.sessionId, call.name, parsed.args, deps.effectHost);
  const effectId = createEffectId();
  deps.effectHost?.begin(effectId, call.name, call.id, deps.sessionId);
  const started = Date.now();
  // NF-069: when the admitted args are a repaired form of the model's bytes the
  // event and both cards say so; the receipt below hashes these same args.
  const repairedMark = parsed.repaired === true ? { repaired: true as const } : {};
  emit(deps.callbacks, {
    type: "tool.card",
    callId: call.id,
    name: call.name,
    args: parsed.args,
    status: "running",
    effectId,
    ...repairedMark,
  });
  await logEvent(
    deps,
    faults,
    EventTypes.toolCall,
    {
      callId: call.id,
      name: call.name,
      args: summarizeToolArgs(parsed.args),
      ...argsAuditFields(parsed.args),
      effectId,
      ...(parsed.repaired === true ? { repaired: true, repairs: parsed.repairs } : {}),
    },
    { kind: "tool", id: call.name },
  );

  const todoVerBefore = todoVersion(deps.sessionId);
  const prefetched = speculation?.consume(call, deps.workspace) ?? inStreamPrefetched?.get(call.id);
  let executed: Awaited<ReturnType<typeof executeTool>>;
  let permissionDeclined: unknown;
  try {
    executed =
      prefetched !== undefined
        ? (() => {
            deps.effectHost?.recordAllow(effectId, { leaseId: undefined });
            deps.effectHost?.recordExecute(
              effectId,
              effectExecuteRecordDetail(call.name, parsed.args, deps.workspace, { ok: prefetched.ok }),
            );
            return { result: prefetched, leaseId: undefined };
          })()
        : await executeTool(deps, gate, call, parsed, faults, hooks, effectId, true);
  } catch (err) {
    if (!isPermissionDeclinedError(err)) throw err;
    permissionDeclined = err;
    const declineMsg = errorMessage(err) || `permission declined for ${call.name}`;
    executed = {
      result: { ok: false, output: declineMsg, error: declineMsg },
      leaseId: undefined,
      expected: true,
    };
  }
  const result = executed.result;
  if (
    result.ok &&
    call.name !== "todo" &&
    call.name !== "todo_write" &&
    todoVersion(deps.sessionId) > todoVerBefore
  ) {
    await logEvent(
      deps,
      faults,
      EventTypes.todoUpdated,
      todoUpdatedEventPayload(deps.sessionId, "added"),
      { kind: "tool", id: call.name },
    );
  }
  // Completion evidence: what this run changed, and whether anything checked it.
  // A staged (plan-mode) write changed nothing on disk, so it is not evidence.
  if (result.ok && executed.staged !== true) {
    if (call.name === "write" || call.name === "edit" || call.name === "ast_edit") {
      evidence.noteMutation(parsed.args.path ?? parsed.args.file_path ?? parsed.args.file);
    } else if (call.name === "apply_patch") {
      const patchInput =
        typeof parsed.args.input === "string"
          ? parsed.args.input
          : typeof parsed.args.patch === "string"
            ? parsed.args.patch
            : "";
      const touched = applyPatchPaths(patchInput);
      if (touched.length > 0) {
        for (const p of touched) evidence.noteMutation(p);
      } else {
        evidence.noteMutation(parsed.args.path ?? parsed.args.file_path ?? "(apply_patch)");
      }
    } else if (call.name === "shell") evidence.noteCommand(parsed.args.command, result.observation?.returncode);
    else if (call.name === "todo" || call.name === "todo_write") {
      evidence.noteTodoCall(parsed.args.action);
      const todoAction = parsed.args.action;
      if (todoAction === "add" || todoAction === "done" || todoAction === "drop" || todoAction === "merge") {
        await logEvent(
          deps,
          faults,
          EventTypes.todoUpdated,
          todoUpdatedEventPayload(deps.sessionId, todoAction === "add" ? "added" : "updated"),
          { kind: "tool", id: "todo" },
        );
      }
    } else if (call.name === "memory_search") {
      const query = typeof parsed.args.query === "string" ? parsed.args.query : "";
      const hitCount =
        result.output === "no memory hits"
          ? 0
          : result.output.split("\n").filter((line) => /^\d+\.\s/.test(line)).length;
      await logEvent(
        deps,
        faults,
        EventTypes.memoryRecalled,
        {
          sessionId: deps.sessionId,
          hitCount,
          queryDigest: sha256Hex(query),
          queryBytes: Buffer.byteLength(query, "utf8"),
        },
        { kind: "tool", id: "memory_search" },
      );
    } else if (call.name === "memory_remember") {
      const content = typeof parsed.args.content === "string" ? parsed.args.content : "";
      const bank =
        typeof parsed.args.bank === "string" && parsed.args.bank.trim() !== ""
          ? parsed.args.bank.trim()
          : "project";
      const changed = !result.output.startsWith("no change");
      await logEvent(
        deps,
        faults,
        EventTypes.memoryRetained,
        {
          sessionId: deps.sessionId,
          bank,
          changed,
          contentDigest: sha256Hex(content),
          contentBytes: Buffer.byteLength(content, "utf8"),
        },
        { kind: "tool", id: "memory_remember" },
      );
    } else if (call.name === "memory_forget") {
      const bank =
        typeof parsed.args.bank === "string" && parsed.args.bank.trim() !== ""
          ? parsed.args.bank.trim()
          : "project";
      const deletedMatch = /^forgot (\d+) fact/.exec(result.output);
      const deleted = deletedMatch ? Number(deletedMatch[1]) : 0;
      await logEvent(
        deps,
        faults,
        EventTypes.memoryExpired,
        { sessionId: deps.sessionId, bank, deleted },
        { kind: "tool", id: "memory_forget" },
      );
    }
  }
  // NF-074(b): cap the model-facing result and spill the full text. The
  // receipt digest below stays the digest of the FULL output — the cap is a
  // context budget, never an evidence change.
  const fullOutput = typeof result.output === "string" ? result.output : "";
  const outputOffset = parseToolOutputContinuationOffset(parsed.args);
  const capOpts = blobSpillEnabled()
    ? { blobCasWorkspace: deps.workspace }
    : {
        spillDir: workspaceSpillDir(deps.workspace),
        displaySpillDir: displaySpillPath(deps.workspace),
      };
  const plan =
    outputOffset !== undefined && outputOffset > 0
      ? planToolOutputFromOffset(fullOutput, outputOffset, capOpts)
      : (() => {
          const outcome = decideContentReplacement(
            getSessionContentReplacementState(deps.sessionId),
            call.id,
            fullOutput,
            capOpts,
          );
          return { text: outcome.content, spill: outcome.spill };
        })();
  if (plan.spill) {
    // Under-admission (ruling 584): Guard fs.write before materialising a spill/blob.
    // Uses the turn's GuardGate so ask can ride the same approve path as tools.
    const spillAction: GuardAction = { kind: "fs.write", target: path.resolve(plan.spill.file) };
    let spillDecision = await gate.check(spillAction);
    if (spillDecision.decision === "ask" && !guardEffectivelyAllows(spillDecision)) {
      let approved = false;
      try {
        approved = await gate.approve(approvalRequestFor("spill", spillAction, deps.workspace), spillAction);
      } catch {
        approved = false;
      }
      if (approved) {
        gate.markAllowed(spillAction);
        spillDecision = {
          decision: "ask",
          g1: "ask",
          leaseId: gate.leaseFor(spillAction) ?? "user-approved",
          reason: "user_approved",
        };
      } else {
        spillDecision = { decision: "deny", g1: "deny", reason: "user_declined" };
      }
    }
    if (!guardEffectivelyAllows(spillDecision)) {
      const why =
        spillDecision.reason !== undefined && spillDecision.reason !== ""
          ? spillDecision.reason
          : spillDecision.decision;
      emit(deps.callbacks, { type: "notice", message: `spill refused: ${why}` });
    } else if (blobSpillEnabled()) {
      try {
        // Ruling 1363: trusted kernel lands the blob via OwnerLog.
        if (deps.kernel.mode === "trusted" && effectHostKernelMode() !== "off") {
          await putBlobGuarded(deps.kernel, deps.workspace, plan.spill.contents);
        } else {
          putBlobForWorkspace(deps.workspace, plan.spill.contents);
        }
      } catch (err) {
        emit(deps.callbacks, {
          type: "notice",
          message: `spill refused: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    } else {
      const refusal =
        deps.kernel.mode === "trusted" && effectHostKernelMode() !== "off"
          ? await writeSpillSafelyGuarded(deps.kernel, deps.workspace, plan.spill.file, plan.spill.contents)
          : writeSpillSafely(plan.spill.file, plan.spill.contents);
      if (refusal !== undefined) emit(deps.callbacks, { type: "notice", message: refusal });
    }
  }
  // The outcome the batch loop's mistake accounting reads. Computed here so the
  // model-facing text can name the remaining budget only for failures that
  // actually count: a guard/hook denial, a plan-mode stage or an edit-ladder
  // miss is the system working as designed and costs no attempt.
  const expected = executed.expected === true || (!result.ok && EXPECTED_MISS_TOOLS.has(call.name));
  const countsAsMistake = !result.ok && !expected && executed.staged !== true;
  // T-4: a model-facing note only. The receipt and event digests above and below
  // are of the tool's own output; the note is appended to the transcript text.
  const attemptsNote =
    countsAsMistake && attemptsAfterFailure !== undefined ? attemptsRemainingNote(attemptsAfterFailure(parsed.error !== undefined)) : "";
  // A truncation repair closed a cut-off blob for a read-only tool: say so to
  // the model, since the card flag is not visible to it (ruling 74).
  const truncationNote = parsed.truncated === true ? `\n${TRUNCATED_ARGS_NOTE}` : "";
  const content = prependToolRepairNote(toolMessageContent(result, plan.text) + truncationNote + attemptsNote, repairNote);
  if (lazy !== undefined && result.ok && LAZY_TRIGGER_TOOLS.has(call.name)) {
    for (const touched of touchedPaths(call.name, parsed.args)) {
      for (const fragment of lazy.discover(touched)) {
        emit(deps.callbacks, { type: "notice", message: `nested instructions loaded: ${fragment.rel}` });
      }
      const skipped = lazy.skippedForBudget().filter((rel) => !lazy.reportedBudgetSkip(rel));
      for (const rel of skipped) {
        emit(deps.callbacks, {
          type: "notice",
          message: `nested instructions NOT loaded: ${rel} (the ${LAZY_TOTAL_CAP / 1024} KB lazy budget is used up)`,
        });
      }
    }
  }

  // hooks v1 post point (H1 tool.post): an observation hook sees the
  // model-facing text; a failure here is a notice, never a blocked step (H4).
  // Any H9 bounded/attributed context notes are collected for the next request.
  const postHookRefusal = effectReconcileBlockObservationHookRefusal(
    deps.workspace,
    deps.sessionId,
    hooks,
    deps.effectHost,
    { point: "postTool", tool: call.name },
  );
  if (postHookRefusal !== undefined) {
    emit(deps.callbacks, { type: "notice", message: postHookRefusal });
  } else {
    const postFragments = await runPostToolHooks(hooks, {
      sessionId: deps.sessionId,
      workspace: deps.workspace,
      callId: call.id,
      tool: call.name,
      args: parsed.args,
      ok: result.ok,
      ms: Date.now() - started,
      outputExcerpt: content,
      onNotice: (message) => emit(deps.callbacks, { type: "notice", message }),
      admit: hookSpawnAdmission(gate),
      onEvent: (type, payload) => void logEvent(deps, faults, type, payload, { kind: "system", id: "hz-hook" }),
      kernelExec: deps.kernelHookExec,
    });
    for (const fragment of postFragments) hookFragments.push(fragment);
  }

  try {
    deps.store.appendMessage(deps.sessionId, { role: "tool", content, toolCallId: call.id, toolName: call.name });
  } catch (err) {
    // The tool already ran through executeTool: for an effectful tool the
    // effect is real (the marker file, the command's side effect) while the
    // transcript row is missing. The card must not stay "running", the result
    // is still audited and its receipt still attempted (best-effort), and the
    // run stops from the batch with a typed error — never a bare
    // "failed unexpectedly" notice.
    faults.noteTranscript(call.name, err);
    const message = `tool ${call.name}: the effect already ran; the transcript write failed (${call.name}: ${errorMessage(err)})`;
    emit(deps.callbacks, { type: "notice", message });
    await logEvent(
      deps,
      faults,
      EventTypes.toolResult,
      toolResultEventPayload({
        callId: call.id,
        name: call.name,
        ok: result.ok,
        outputText: fullOutput,
        previewText: plan.text,
        error: result.error,
        ms: Date.now() - started,
        leaseId: executed.leaseId,
        effectId,
        transcriptWriteFailed: true,
      }),
      { kind: "tool", id: call.name },
    );
    const receipt = await issueToolReceipt(
      deps,
      faults,
      call,
      parsed,
      result,
      executed.leaseId,
      effectId,
      executed.kernelRouteObserve,
      executed.childEffectIds,
      executed.staged,
      executed.expected === true && !result.ok && executed.staged !== true,
    );
    emit(deps.callbacks, {
      type: "tool.card",
      callId: call.id,
      name: call.name,
      args: parsed.args,
      status: "error",
      summary: firstLine(message),
      effectId,
      ...(receipt ?? {}),
    });
    throw new TranscriptAppendError(message);
  }

  await logEvent(
    deps,
    faults,
    EventTypes.toolResult,
    toolResultEventPayload({
      callId: call.id,
      name: call.name,
      ok: result.ok,
      outputText: fullOutput,
      previewText: plan.text,
      error: result.error,
      ms: Date.now() - started,
      leaseId: executed.leaseId,
      effectId,
    }),
    { kind: "tool", id: call.name },
  );

  // The receipt is the durable proof of what ran, with what arguments, to what result.
  const receipt = await issueToolReceipt(
    deps,
    faults,
    call,
    parsed,
    result,
    executed.leaseId,
    effectId,
    executed.kernelRouteObserve,
    executed.childEffectIds,
    executed.staged,
    executed.expected === true && !result.ok && executed.staged !== true,
  );

  emit(deps.callbacks, {
    type: "tool.card",
    callId: call.id,
    name: call.name,
    args: parsed.args,
    ...repairedMark,
    status: result.ok ? "ok" : "error",
    summary: result.ok ? firstLine(content) : firstLine(result.error && result.error !== "" ? result.error : content),
    ...(executed.preview !== undefined ? { preview: executed.preview } : {}),
    detail: cardDetail(call.name, result, Date.now() - started),
    effectId,
    ...(receipt ?? {}),
  });
  if (permissionDeclined !== undefined) {
    throw permissionDeclined;
  }
  // The locally counted context cost of this message (NF-074(a) tail), plus
  // the outcome the mistake-tracker rail needs: a tool that returned ok:false
  // is a `tool_execution_failed` mistake, while a plan-mode staged call changed
  // nothing and is not a failure.
  return {
    tokens: FRAMING_CHARGE_TOKENS + estimateTokens(content),
    ok: result.ok,
    staged: executed.staged === true,
    expected,
    fingerprint: sha256Hex(content),
    nonZeroExit: typeof result.observation?.returncode === "number" && result.observation.returncode !== 0,
  };
}

/** One line appended to the model-facing result when its arguments were cut off and closed. */
const TRUNCATED_ARGS_NOTE = "[arguments were cut off and closed; re-issue the call if the values are incomplete]";

/** Most characters of shell output a finished tool card carries (head and tail kept). */
const CARD_OUTPUT_CAP = 16_000;

/**
 * The UI-facing evidence for a finished card (C1): the duration for every tool,
 * plus the bounded output and exit code for shell tools. Display only; the
 * model-facing result and the receipts are untouched.
 */
function cardDetail(name: string, result: { output?: unknown }, durationMs: number): ToolCardDetail {
  const detail: ToolCardDetail = { durationMs };
  if ((name === "read" || name === "grep" || name === "glob") && typeof result.output === "string") {
    const lines = result.output.split("\n").filter((l) => l !== "" && !/^\[(truncated|incomplete)/.test(l));
    const none = lines.length === 1 && /^(No matches\.|No files matched\.|\(empty file\)|\(no lines at offset)/.test(lines[0] ?? "");
    detail.count = none ? 0 : lines.length;
  }
  if ((name === "shell" || name === "shell_session") && typeof result.output === "string") {
    let text = result.output.replace(/\n+$/, "");
    const m = /(?:^|\n)exit (\d+|null)(?: \(signal [^)]*\))?$/.exec(text);
    if (m) {
      if (m[1] !== "null") detail.exitCode = Number(m[1]);
      text = text.slice(0, m.index);
    }
    if (text.length > CARD_OUTPUT_CAP) {
      text = text.slice(0, 4000) + "\n[output clipped]\n" + text.slice(text.length - (CARD_OUTPUT_CAP - 4000));
    }
    detail.output = text;
  }
  return detail;
}

/**
 * The post-mortem failure class for a non-succeeded exit. Deliberately coarse:
 * the class is a sorting key for the growth loop, not a diagnosis — the
 * record's terminal + detail carry the precise outcome.
 */
function classifyFailure(exit: RunExit): FailureClass {
  switch (exit.detail) {
    case "provider_error":
      return "provider_error";
    case "format_errors":
      return "format";
    case "steps":
    case "tokens":
    case "wall_clock":
      return "budget";
    // SAFETY-RAILS: the two new terminal details map to the existing coarse
    // `unknown` class. FailureClass (postmortem.ts) is a closed set this stream
    // does not own, so no new class is introduced; the exit's terminal + detail
    // already carry the precise outcome, which is all the growth loop needs.
    case "tool_loop":
    case "consecutive_mistakes":
      return "unknown";
    default:
      return "unknown";
  }
}

/**
 * Run one conversation turn to completion. The promise never rejects: failures
 * arrive as error events and the caller gets whatever text was produced.
 */
export async function runTurn(
  deps: LoopDeps,
  userPrompt: string | ChatMsgContent,
): Promise<{ text: string; aborted: boolean; exit: RunExit }> {
  let text = "";
  let aborted = false;
  // Wave-12: one per-run failure ledger. Audit-trail, receipt and transcript
  // failures all prevent a `succeeded` exit; the terminal outcome is decided
  // once, at the end (the exit shape itself is unchanged).
  const faults = new RunFaults();
  const evidence = new RunEvidence();
  let fatal = false;
  // NF-073: one terminal outcome per run, in the RC-7 vocabulary.
  let exit: RunExit = { terminal: "succeeded", detail: "turn_end" };
  let lastProviderFailureCode: ProviderFailureCode | undefined;
  const prompt: ChatMsgContent =
    typeof userPrompt === "string" ? userPrompt.trim() : userPrompt;
  const promptFlat = chatContentText(prompt);
  let unsubscribeJobWake: (() => void) | undefined;
  try {
    // Engineering Brain pre-flight (ruling 639): harness viability gate before
    // mutate ladder. Opt-in via HZ_ENGINEERING_BRAIN or autonomy compose.
    if (engineeringBrainEnabled(process.env) && promptFlat !== "") {
      const viability = assessEngineeringViability(promptFlat);
      if (viability.verdict === "VIABLE_WITH_TRADEOFFS") {
        emit(deps.callbacks, { type: "notice", message: viability.summary });
      } else if (viability.verdict === "NOT_VIABLE") {
        const interrupt = formatViabilityInterrupt(viability);
        emit(deps.callbacks, { type: "notice", message: viability.summary });
        emit(deps.callbacks, { type: "assistant.delta", text: interrupt });
        return {
          text: interrupt,
          aborted: false,
          exit: { terminal: "failed", detail: "engineering_viability" },
        };
      }
    }
    // Model->tool routing (docs/28; research A.7): resolve the rule table ONCE
    // for this run from the active model + provider and fold the decision into
    // deps.toolFilter. The composed filter is consulted at BOTH toolFilter
    // points (the toolSpecs() visibility filter in collectAssistant and the
    // execution gate in executeTool), so a routing-disabled tool is hidden from
    // the model AND refused if it is called anyway, while a subagent's prior
    // tool restriction is preserved (routing only narrows, never widens). A
    // subagent with a fixed systemOverride still routes — the editing dialect
    // follows the model, not the prompt.
    const routing = resolveToolRoutingConfig({ model: deps.model, provider: deps.provider.name });
    const envThinkingCap =
      process.env.HZ_THINKING_BUDGET_TOKENS &&
      Number.isFinite(parseInt(process.env.HZ_THINKING_BUDGET_TOKENS, 10)) &&
      parseInt(process.env.HZ_THINKING_BUDGET_TOKENS, 10) > 0
        ? parseInt(process.env.HZ_THINKING_BUDGET_TOKENS, 10)
        : undefined;
    const runThinkingBudget =
      deps.thinkingBudget ?? (envThinkingCap !== undefined ? createThinkingBudget({ capTokens: envThinkingCap }) : undefined);
    if (runThinkingBudget !== undefined) {
      runThinkingBudget.resetOnUserTurn();
    }
    deps = {
      ...deps,
      toolFilter: routing.toToolFilter(deps.toolFilter),
      effectHost: deps.effectHost ?? new EffectHost(),
      ...(runThinkingBudget !== undefined ? { thinkingBudget: runThinkingBudget } : {}),
    };
    await beginUserTurn(deps, faults, prompt);
    unsubscribeJobWake = onJobWake((wakeEvent) => {
      const jobPid = /^\d+$/.test(wakeEvent.jobId) ? Number(wakeEvent.jobId) : undefined;
      const ownerSession =
        (wakeEvent as { sessionId?: string }).sessionId ??
        (jobPid !== undefined ? backgroundCapture(jobPid)?.sessionId : undefined);
      if (ownerSession !== undefined && ownerSession !== deps.sessionId) return;
      const detail =
        wakeEvent.trigger === "exit"
          ? `exited (code ${wakeEvent.exitCode ?? "unknown"})`
          : wakeEvent.trigger === "match" || wakeEvent.trigger === "every_n_matches"
            ? `matched ${wakeEvent.matchedPattern ?? "pattern"}`
            : `silent for ${wakeEvent.silenceMs ?? 0}ms`;
      emit(deps.callbacks, {
        type: "notice",
        message: `background job ${wakeEvent.jobId} wake (${wakeEvent.trigger}): ${detail}`,
      });
    });
    // Read once per run, from the store: the task statement survives a trim and
    // a resume alike, and it is the FIRST user turn that is the task — not the
    // user turn this call is processing.
    const pinned = pinnedTaskStatement(deps.store.history(deps.sessionId));

    // Project memory (docs/10 R121-R123): the AGENTS.md/ZH.md hierarchy, loaded
    // once per run so every dispatch carries the same bytes. A subagent's fixed
    // prompt is deliberately not modified (`systemOverride` wins). Truncation,
    // skips and AGENTS/ZH conflicts are reported, never silent.
    let lazy: LazyInstructions | undefined;
    const instructions = ((): string => {
      // A subagent (systemOverride) inherits the same project memory but stays
      // quiet: the parent already reported truncation and skips.
      const isChild = deps.systemOverride !== undefined && deps.systemOverride !== "";
      const loaded = loadInstructionBlocks(deps.workspace);
      const { report } = loaded;
      lazy = lazyInstructionsFor(deps.workspace, deps.sessionId, loaded.blocks);
      if (!isChild && (report.truncated > 0 || report.totalCapped || report.skipped.length > 0 || report.conflicts > 0)) {
        const parts = [`project instructions: ${report.files} file(s), ${report.totalBytes} bytes`];
        if (report.conflicts > 0) parts.push(`${report.conflicts} AGENTS/ZH conflict(s)`);
        if (report.truncated > 0) parts.push(`${report.truncated} truncated at the 32 KB cap`);
        if (report.totalCapped) parts.push("the 128 KB total cap stopped the rest");
        if (report.skipped.length > 0) parts.push(`skipped: ${report.skipped.join("; ")}`);
        emit(deps.callbacks, { type: "notice", message: parts.join(" \u2014 ") });
      }
      const projectBlocks = instructionPrompt(loaded.blocks, report);
      // Per-model prompt selection (docs §1.7; fail-soft): the active model's
      // tailored block (e.g. the apply_patch grammar for the GPT/HorizonCode family)
      // rides every non-override dispatch, appended after the project-memory
      // blocks. A miss returns "" and warns via console — it never throws, so a
      // table defect degrades to the base prompt rather than failing the run.
      // A plain miss is normal (most models have no tailored block) and must not
      // write to stderr, which headless/pipe consumers treat as a clean channel;
      // only a resolution FAILURE surfaces, as a runtime notice.
      const perModel = resolveModelInstructions({
        model: deps.model,
        provider: deps.provider.name,
        warn: (message) => {
          if (!message.startsWith("no per-model instruction template")) emit(deps.callbacks, { type: "notice", message });
        },
      });
      const mem = memoryPromptSection(deps.workspace, promptFlat);
      if (deps.onInstructionsAssembled !== undefined) {
        const sections: InstructionSectionInput[] = [];
        if (projectBlocks !== "") sections.push({ key: "agents:project", kind: "agents", content: projectBlocks });
        if (perModel !== "") sections.push({ key: "system:model", kind: "system", content: perModel });
        if (mem !== undefined && mem !== "") sections.push({ key: "custom:memory", kind: "custom", content: mem });
        if (deps.systemExtra !== undefined && deps.systemExtra !== "") {
          sections.push({ key: "skill:extra", kind: "skill", content: deps.systemExtra });
        }
        try {
          void deps.onInstructionsAssembled(sections);
        } catch {
          /* instruction delta telemetry is fail-soft */
        }
      }
      const base = perModel === "" ? projectBlocks : `${projectBlocks}\n\n${perModel}\n`;
      if (mem === undefined) return base;
      return `${base}\n\n${mem}\n`;
    })();

    const gate = new GuardGate(
      deps.workspace,
      deps.kernel,
      deps.sessionLeases,
      () => deps.approve ?? getApprovalHandler(),
      deps.sessionId,
      deps.permissionMode,
      deps.autonomy,
      (message) => emit(deps.callbacks, { type: "notice", message }),
    );
    const speculationLane = TurnSpeculationLane.create(deps, gate, faults);
    // Plan mode rides the system rail: the model is told what staging means on
    // every step, so a long planning turn cannot drift into treating a staged
    // change as applied (the rail survives trims; history does not).
    const planLine =
      deps.planMode === true
        ? "PLAN MODE is ON (the user's setting): write and edit calls are STAGED, not applied — the user reviews them with /changes and applies with /apply; shell, undo, preview, mutating agent (read-only subagents `explore`, `review`, and `never` are allowed), and code_mode calls are refused while planning."
        : undefined;
    // Hooks are config-backed and loaded ONCE per run (absent config = zero
    // cost, zero spawns). A malformed config is a fail-closed refusal state
    // carried by the loader, not an exception here.
    const loadedHooks =
      deps.hooks ??
      loadHooks(
        deps.workspace,
        hooksLoadOptions(deps.workspace, { trustedWorkspaceHooks: deps.trustedWorkspaceHooks }, (message) =>
          emit(deps.callbacks, { type: "notice", message }),
        ),
      );
    // P0-1 / rulings 651+666+976: whenever EffectHost is on, ambient Bun hook
    // spawns are suppressed. Ruling **984**: EXTENDED restores hooks.json via
    // kernel hook.exec + stdin (never ambient Bun).
    const hooksSuppressed = effectHostRequireSuppressHooks(loadedHooks);
    let hooks = hooksSuppressed.hooks;
    if (
      hooksSuppressed.suppressed &&
      effectHostKernelExtendedHooksEnabled() &&
      loadedHooks.state === "ready"
    ) {
      hooks = loadedHooks;
      deps.kernelHookExec = makeKernelHookExec(deps);
      emit(deps.callbacks, { type: "notice", message: EFFECT_HOST_KERNEL_EXTENDED_HOOKS_ROUTED_NOTICE });
    } else if (hooksSuppressed.suppressed) {
      emit(deps.callbacks, { type: "notice", message: effectHostHooksSuppressedNotice() });
    }
    // H9 (docs/15 §2.4): observation-hook context notes gathered this run,
    // carried into the NEXT provider request as one attributed untrusted block
    // (never a forgeable user turn). Fragments are consumed once rendered.
    const hookFragments: HookContextFragment[] = [];
    // One minimal emitter for the OBSERVATION lifecycle points this stream
    // wires (H1: step.start/end via turn.start/end, compact.pre/post). A
    // lifecycle hook may observe and may return an H9 note; it can never block
    // (H4), so its only effect here is a notice/event and a collected fragment.
    const emitLifecycle = async (point: "turnStart" | "turnEnd" | "compactPre" | "compactPost", detail?: Record<string, unknown>): Promise<void> => {
      const lifecycleRefusal = effectReconcileBlockObservationHookRefusal(
        deps.workspace,
        deps.sessionId,
        hooks,
        deps.effectHost,
        { point },
      );
      if (lifecycleRefusal !== undefined) {
        emit(deps.callbacks, { type: "notice", message: lifecycleRefusal });
        return;
      }
      const fragments = await runLifecycleHooks(hooks, {
        point,
        sessionId: deps.sessionId,
        workspace: deps.workspace,
        detail,
        onNotice: (message) => emit(deps.callbacks, { type: "notice", message }),
        onEvent: (type, payload) => void logEvent(deps, faults, type, payload, { kind: "system", id: "hz-hook" }),
        admit: hookSpawnAdmission(gate),
        kernelExec: deps.kernelHookExec,
      });
      for (const fragment of fragments) hookFragments.push(fragment);
    };
    // H1 step.start (turn.start): fire once per turn, after the user message is
    // appended and before the dispatch loop. Observation-only (H4).
    await emitLifecycle("turnStart");
    // NF-073: one ledger for the run tree (the main turn and every subagent it
    // spawns); a caller that passes its own ledger shares one ceiling.
    const ledger =
      deps.ledger ??
      new BudgetLedger(
        deps.budget ??
          {
            maxSteps:
              deps.maxProviderCalls !== undefined && deps.maxProviderCalls > 0
                ? deps.maxProviderCalls
                : MAX_PROVIDER_CALLS,
          },
      );
    // Backlog C-5: workspace-wide spend ceiling. A per-run BudgetLedger only
    // bounds this turn; a durable ledger bounds every concurrent runtime in the
    // workspace. It is constructed only when a ceiling is configured, so the
    // default path pays nothing.
    const spendLimitMicroUsd = spendLimitMicroFromEnv(process.env);
    // Under-admission (ruling 583): Guard before durable spend.json mutate.
    if (spendLimitMicroUsd > 0) {
      const spendRefused = await admitSpendLedgerWrite(deps.workspace);
      if (spendRefused !== undefined) {
        emit(deps.callbacks, { type: "notice", message: `spend ledger refused: ${spendRefused}` });
        return { text: "", aborted: false, exit: { terminal: "failed", detail: "spend_ledger_refused" } };
      }
    }
    const spendLedger = spendLimitMicroUsd > 0
      ? new SpendLedger(deps.workspace, { limitMicroUsd: spendLimitMicroUsd })
      : undefined;
    let spendReservationId: string | undefined;
    let spendReservedUsd = 0;

    let calls = 0;
    let consecutiveFormatErrors = 0;
    let corrective: string | undefined;
    // SAFETY-RAILS (rail 1): the loop-detection soft nudge, on its own channel
    // so the format-error corrective reset cannot clear it. It rides the next
    // step's system rail alongside `corrective`.
    let loopNudge: string | undefined;
    // C-10 / 491: consecutive failing tool batches (repeated-tool-error rail)
    // and a one-shot near-budget nudge. Both ride the system rail like loopNudge.
    let consecutiveToolErrorBatches = 0;
    let budgetNudgeSent = false;
    const appendLoopNudge = (note: string): void => {
      loopNudge = loopNudge !== undefined && loopNudge !== "" ? `${loopNudge}\n${note}` : note;
    };
    // T-3: the end-of-turn pending-todos reminder fires at most once per run.
    let todoReminderSent = false;
    // Lecture 09: Three-Layer Termination Gate reminder fires at most once per run.
    let terminationReminderSent = false;
    // Ruling 74: the reminder fires only if this run modified the todo list.
    const todoVersionAtStart = todoVersion(deps.sessionId);
    // One report per run, not one per dispatch: the compaction numbers describe
    // the view the run works from, and a notice per step would be a notice storm.
    let compactionAnnounced = false;
    let historyLimit = HISTORY_LIMIT;
    let contextWindowRecoveryAttempts = 0;
    let consecutiveTransientRetries = 0;
    const maxTransientRetries = resolveLoopTransientRetries(deps.maxTransientRetries);
    let emergencyHistoryCap: number | undefined;
    let pendingCompactionTrigger: CompactionTrigger | undefined;
    const compactionHold = compactionHoldEnabled() ? new CompactionHoldBuffer() : undefined;
    // B-5 / rulings 482, 489: provider-facing history sync cursor (append-only
    // syncMessages) with a frozen system+tools StablePrefix and a per-provider
    // gate resolved from LOCAL data only (no live calls). After compactHistory
    // (and after steer appends land in the store), keep the longest byte-stable
    // prefix of the prior dispatch instead of handing the provider a fully
    // fresh array. A change in the frozen prefix rebuilds the log.
    const syncGate = resolveHistorySyncGate(deps.provider.name);
    const prefixParts = (): { system: string; tools: readonly unknown[] } => ({
      system: deps.systemOverride ?? "",
      tools: toolSpecs(deps.sessionId).map((spec) => spec.name),
    });
    const initialParts = prefixParts();
    const historySync = new ProviderHistorySync({
      gate: syncGate,
      stablePrefix: freezeStablePrefix(initialParts.system, initialParts.tools),
      currentPrefix: prefixParts,
    });
    let prefixInvalidationReported = false;
    // Per-run compaction breaker: after repeated failed LLM compactions, skip
    // further attempts (fall back to deterministic summariseElided) so a broken
    // summariser cannot burn provider calls (compaction-llm, ruling 850).
    const compactionBreaker = new CompactionBreaker({ threshold: 3 });
    // Phase 2B: 12-signal prompt-cache break forensics + 3-failure auto-compact
    // circuit breaker + cold-path micro-compact timestamp tracking.
    const cacheForensics = new PromptCacheForensics();
    const autoCompactBreaker = new AutoCompactCircuitBreaker();
    let lastAssistantTsMs = deps.lastAssistantTsMs ?? lastAssistantTimestampMs(deps.store, deps.sessionId);
    const microCompactGapThresholdMinutes = resolveMicroCompactGapThresholdMinutes(deps);
    let pendingEmergencyCompact = false;
    let autoCompactTripAnnounced = false;
    let autoCompactionPaused = false;
    // NF-074(a): the newest provider usage anchor and the locally counted tail.
    let anchorBase: number | undefined;
    let anchorUsage: Usage | undefined;
    let anchorMessageCount = 0;
    let appendedTokens = 0;
    // SAFETY-RAILS (FEAT-002): one instance of each guard per run. A runTurn
    // call processes exactly one new user prompt, so a fresh guard set is itself
    // the per-prompt clear the repeat-tool rail requires; clear() below is the
    // explicit statement of that, so the semantics do not depend on scope alone.
    const loopDetection = new LoopDetectionTracker();
    const actionStationarity = new ActionStationarityTracker();
    const thinkingLoop = new ThinkingLoopTracker();
    const emptyResponse = new EmptyResponseTracker();
    const mistakes = new MistakeTracker();
    const repeatTool = new RepeatToolGuard();
    repeatTool.clear();
    const loopMonitor = createAgentLoopMonitor();
    let monitorStepOpen = false;
    // Wave 7: freeze the initial budget countdown line for the turn so
    // `req.system` stays byte-identical across steps (no mid-turn `systemHash`
    // KV cache break); when budget gets low (<=2 steps or <=30s), the existing
    // `budgetExhaustionInterruptNudge` nudges the model to wrap up.
    let frozenBudgetLine: string | undefined;
    // Wave 7: resolve incremental environment delta ONCE per user turn so every
    // tool-calling step inside `for (;;)` keeps a byte-identical system prefix
    // (eliminating mid-turn `systemHash` KV prompt cache breaks).
    const turnEnvSlot = deps.promptEnvironmentSlot;
    let turnEnvBaseline = turnEnvSlot?.current;
    if (turnEnvSlot !== undefined) {
      turnEnvSlot.turns = (turnEnvSlot.turns ?? 0) + 1;
      const refresh = environmentRefreshDue(turnEnvSlot.turns, process.env);
      if (turnEnvBaseline === undefined || refresh) {
        const turnSpecs = toolSpecs(deps.sessionId).filter(
          (spec) => deps.toolFilter === undefined || deps.toolFilter(spec.name),
        );
        const turnKernelMode = (deps.kernel as { mode?: unknown } | undefined)?.mode;
        turnEnvSlot.current = makeEnvironmentInfo(deps.workspace, new Date(), {
          tools: turnSpecs.map((spec) => spec.name),
          kernelMode: typeof turnKernelMode === "string" ? turnKernelMode : "untrusted",
          planMode: deps.planMode === true,
        });
      }
      if (refresh) turnEnvBaseline = undefined;
    }

    if (process.env.HZ_REEXECUTE_UNPAIRED_TOOL_TAIL === "1") {
      const tail = unpairedToolCallTail(deps.store.history(deps.sessionId));
      if (tail.length > 0) {
        emit(deps.callbacks, {
          type: "notice",
          message: `re-executing ${tail.length} unpaired tool-call tail row(s) before provider dispatch (C-8)`,
        });
        for (const call of tail) {
          await runToolCall(deps, gate, call, faults, evidence, hooks, hookFragments, lazy);
        }
      }
    }

    for (;;) {
      if (monitorStepOpen) {
        loopMonitor.onStepEnd(1, calls);
        monitorStepOpen = false;
      }
      // The single sentinel: budgets are checked before every dispatch, under
      // one convention — 0 (or absent) is unlimited. Wall clock is never reset.
      if (deps.signal.aborted) {
        aborted = true;
        exit = { terminal: "interrupted", detail: "aborted" };
        break;
      }
      if (drainInterjectionsAtSafePoint(deps, faults)) continue;
      // Atomically check + reserve one step across the parent->child ledger
      // chain before dispatching (closes subagent TOCTOU; never burns a step
      // for a queued interjection that skipped the provider call above).
      const stop = await ledger.tryReserveStep();
      if (stop) {
        exit = { terminal: stop === "wall_clock" ? "timeout" : "budget_exhausted", detail: stop };
        emit(deps.callbacks, {
          type: "notice",
          message: `budget: ${stop === "wall_clock" ? "wall clock" : stop} exhausted — stopping at a clean boundary`,
        });
        break;
      }
      calls += 1;
      loopMonitor.onStepStart(1, calls);
      monitorStepOpen = true;

      // C-10 / 491: budget-exhaustion class — one soft nudge when the ledger
      // reports the run nearly out (≤2 steps or ≤30s wall), before the hard
      // `budget_exhausted` stop at the next sentinel. No extra deps, no live call.
      if (!budgetNudgeSent) {
        const countdown = ledger.countdown();
        const lowSteps = countdown.steps !== undefined && countdown.steps > 0 && countdown.steps <= 2;
        const lowWall = countdown.wallMs !== undefined && countdown.wallMs > 0 && countdown.wallMs <= 30_000;
        if (lowSteps || lowWall) {
          budgetNudgeSent = true;
          const remaining = budgetCountdownLine(countdown).replace(/^Budget remaining: /, "");
          appendLoopNudge(budgetExhaustionInterruptNudge(remaining));
          emit(deps.callbacks, { type: "notice", message: "budget nearly exhausted: nudging the model to wrap up" });
        }
      }

      // The window is compacted, not sliced: the turn that stated the task, the
      // constraints later turns stated and a labelled summary of what left the
      // window ride with it (compaction.ts). The store is never rewritten — this
      // view is re-derived from the rows on every dispatch, so a resume after a
      // crash recomputes the same pinned block.
      // The window IS the loop's history limit: a transcript at or under it is
      // untouched. (Live-run finding, 2026-11-09: this call omitted the options
      // object, so `limit` fell back to 1 in compaction.ts and every dispatch
      // elided the whole transcript down to one message. No typecheck existed
      // to catch the missing argument; the pipeline now has one.)
      const rawHistory = deps.store.history(deps.sessionId);
      // Phase 2B: cold-path MicroCompact reclaims stale tool results when the
      // prompt cache is already cold before full history compaction runs.
      let effectiveHistory = rawHistory;
      if (process.env.HZ_MICRO_COMPACT !== "0" && lastAssistantTsMs !== undefined) {
        const gapMinutes = Math.max(0, (Date.now() - lastAssistantTsMs) / 60_000);
        if (gapMinutes >= microCompactGapThresholdMinutes) {
          const microResult = microCompactColdPath(rawHistory, {
            gapMinutes,
            gapThresholdMinutes: microCompactGapThresholdMinutes,
          });
          if (microResult.clearedCount > 0) {
            effectiveHistory = microResult.messages;
            emit(deps.callbacks, {
              type: "notice",
              message: `micro-compact (cold path): cleared ${microResult.clearedCount} stale tool result${microResult.clearedCount === 1 ? "" : "s"} (~${microResult.bytesReclaimed} bytes reclaimed, idle ${gapMinutes.toFixed(1)}m)`,
            });
          }
        }
      }
      // Ruling 668: token-aware message window (not only fixed HISTORY_LIMIT=80).
      const baseLimit =
        process.env.HZ_TOKEN_AWARE_HISTORY === "0"
          ? HISTORY_LIMIT
          : tokenAwareHistoryLimit(
              effectiveHistory,
              deps.contextWindowTokens ?? windowForModel(deps.model),
              { defaultLimit: HISTORY_LIMIT },
            );
      historyLimit =
        emergencyHistoryCap !== undefined ? Math.min(baseLimit, emergencyHistoryCap) : baseLimit;
      const llmCompactionActive = llmCompactionEnabled(deps) && !autoCompactionPaused;
      let elidedSummariser: Awaited<ReturnType<typeof resolveLlmCompactionSummariser>> = undefined;
      if (llmCompactionActive) {
        const autoCompactDecision = autoCompactBreaker.canAttempt();
        if (!autoCompactDecision.allowed) {
          if (!autoCompactTripAnnounced) {
            autoCompactTripAnnounced = true;
            emit(deps.callbacks, {
              type: "notice",
              message: autoCompactDecision.reason ?? "auto-compact circuit breaker tripped",
            });
          }
        } else {
          const compactionChunkSize = Math.max(1, Math.floor(historyLimit / 4));
          const pendingElided = elidedPrefixForCompaction(effectiveHistory, historyLimit, compactionChunkSize);
          const willAttemptLlm = pendingElided !== null && !compactionHold?.wouldSwap(pendingElided);
          try {
            elidedSummariser = await resolveLlmCompactionSummariser(
              deps,
              effectiveHistory,
              historyLimit,
              compactionHold,
              compactionBreaker,
              compactionChunkSize,
            );
            if (willAttemptLlm) {
              if (elidedSummariser !== undefined) {
                autoCompactBreaker.recordSuccess();
              } else {
                const tripped = autoCompactBreaker.recordFailure("llm auto-compaction returned no summary");
                if (tripped && !autoCompactTripAnnounced) {
                  autoCompactTripAnnounced = true;
                  emit(deps.callbacks, {
                    type: "notice",
                    message:
                      autoCompactBreaker.canAttempt().reason ??
                      "auto-compact circuit breaker tripped after consecutive failures",
                  });
                }
              }
            }
          } catch (err) {
            if (willAttemptLlm) {
              const tripped = autoCompactBreaker.recordFailure(errorMessage(err));
              if (tripped && !autoCompactTripAnnounced) {
                autoCompactTripAnnounced = true;
                emit(deps.callbacks, {
                  type: "notice",
                  message:
                    autoCompactBreaker.canAttempt().reason ??
                    "auto-compact circuit breaker tripped after consecutive failures",
                });
              }
            }
          }
        }
      }
      const compactionOptions = {
        limit: historyLimit,
        chunkSize: Math.max(1, Math.floor(historyLimit / 4)),
        holdBuffer: compactionHold,
        ...(elidedSummariser !== undefined ? { elidedSummariser } : {}),
      };
      const contextWindowForHistory = deps.contextWindowTokens ?? windowForModel(deps.model);
      const fitted = compactHistoryWithTokenFit(effectiveHistory, compactionOptions, contextWindowForHistory);
      historyLimit = fitted.limit;
      const tokenFitCompaction = fitted.tokenFitApplied;
      const view = fitted.result;
      if (view.compacted) {
        const postCompactTokens = tokensIn(view.history);
        const preCompactTokens = view.elidedTokens + postCompactTokens;
        const thresholdTokens = Math.floor(contextWindowForHistory * 0.85);
        const guardDecision = guardPostCompactLoop({
          breaker: compactionBreaker,
          outcome: "compacted",
          postCompactTokens,
          thresholdTokens,
          preCompactTokens,
        });
        if (guardDecision.disposition === "pause_auto_compaction") {
          autoCompactionPaused = true;
          autoCompactBreaker.recordFailure(guardDecision.reason ?? "futile compaction paused auto-compaction");
          if (!autoCompactTripAnnounced) {
            autoCompactTripAnnounced = true;
            emit(deps.callbacks, {
              type: "notice",
              message: guardDecision.reason ?? "futile compaction detected; pausing auto-compaction",
            });
          }
        }
      }
      // B-5: sync rewritten provider view to the longest byte-stable prefix of
      // the previous dispatch (compact / emergency shrink / steer append).
      const synced = historySync.sync(view.history);
      const history = synced.messages;
      // B-5 / 489: a drifted frozen prefix (system/tools changed, e.g. a tool
      // was discovered mid-run) rebuilt the append-only log. Report it once.
      if (!prefixInvalidationReported && historySync.prefixInvalidations() > 0) {
        prefixInvalidationReported = true;
        emit(deps.callbacks, {
          type: "notice",
          message: "provider prefix fingerprint changed (system/tools); rebuilt append-only history log",
        });
      }
      if (view.compacted && !compactionAnnounced) {
        // The elision is reported, never silent: a notice for the human of this
        // run, and an audit-trail event with the counts for the log.
        compactionAnnounced = true;
        // H1 compact.pre/compact.post: bound to the one-report-per-run
        // compaction guard, so the pair fires exactly once — only when a
        // compaction actually happened, never a per-dispatch storm.
        // Observation-only (H4). compactHistory is synchronous, so the window
        // is already computed; pre carries the pending counts, post the result.
        await emitLifecycle("compactPre", { window: historyLimit, dropped: view.dropped, kept: view.kept });
        emit(deps.callbacks, { type: "notice", message: view.notice });
        await logEvent(
          deps,
          faults,
          COMPACTION_EVENT,
          {
            window: historyLimit,
            dropped: view.dropped,
            kept: view.kept,
            elidedTokens: view.elidedTokens,
            droppedByRole: view.droppedByRole,
            scannedMessages: view.pinned?.scannedMessages ?? 0,
            pinnedConstraints: view.pinned?.constraints.length ?? 0,
            constraintsDropped: view.pinned?.constraintsDropped ?? 0,
            taskStatementPinned: view.pinned !== null && view.pinned.taskStatement !== null,
          },
          { kind: "system", id: "hz-loop" },
        );
        // H1 compact.post: the compaction settled; fire the post half of the
        // pair (observation-only, H4).
        await emitLifecycle("compactPost", { window: historyLimit, dropped: view.dropped, kept: view.kept });
        const trigger: CompactionTrigger =
          pendingCompactionTrigger ?? (view.holdSwap ? "hold-swap" : "history-window");
        pendingCompactionTrigger = undefined;
        const compactionInput = {
          sessionId: deps.sessionId,
          trigger,
          tokensBefore: view.elidedTokens + tokensIn(view.history),
          tokensAfter: tokensIn(view.history),
          dropped: view.dropped,
          kept: view.kept,
          window: historyLimit,
          summaryDigest: sha256Hex(view.summary ?? ""),
        };
        // Ruling 1370: compaction ledger + head land via kernel OwnerLog when trusted.
        if (deps.kernel.mode === "trusted" && effectHostKernelMode() !== "off") {
          await appendCompactionRecordGuarded(deps.kernel, deps.workspace, compactionInput);
        } else {
          appendCompactionRecord(deps.workspace, compactionInput);
        }
      }
      const quirksPreview =
        deps.providerBaseUrl !== undefined
          ? previewQuirks({ provider: deps.provider.name, model: deps.model, baseUrl: deps.providerBaseUrl })
          : [];
      await logEvent(deps, faults, EventTypes.messageStart, {
        role: "assistant",
        model: deps.model,
        turn: calls,
        ...(quirksPreview.length > 0 ? { quirks: quirksPreview } : {}),
      });
      const combinedCorrective = [corrective, loopNudge].filter((part) => part !== undefined && part !== "").join("\n");
      // H9: drain any hook context notes collected so far into one attributed
      // untrusted block for THIS request; clearing them means each note is
      // injected once, not re-sent on every dispatch.
      const hookContext = renderHookContextBlock(hookFragments);
      hookFragments.length = 0;
      if (spendLedger !== undefined) {
        const inputEstimate =
          tokensIn(history) +
          estimateTokens(instructions) +
          estimateTokens(planLine ?? "") +
          estimateTokens(hookContext) +
          4096;
        const outputCap = fitMaxOutputTokens(
          inputEstimate,
          deps.contextWindowTokens ?? windowForModel(deps.model),
        );
        spendReservedUsd = estimateStepCostUsd(inputEstimate, outputCap, deps.provider.name, deps.model);
        try {
          // Ruling 1357: trusted kernel + EffectHost-on routes the ledger
          // write through OwnerLog; otherwise the sync path (which
          // refuses ambient under EffectHost-on, fail-closed).
          const reservation =
            deps.kernel.mode === "trusted" && effectHostKernelMode() !== "off"
              ? await spendLedger.reserveGuarded(deps.kernel, spendReservedUsd, {
                  sessionId: deps.sessionId,
                  note: `step ${calls} ${deps.provider.name}/${deps.model}`,
                })
              : spendLedger.reserve(spendReservedUsd, {
                  sessionId: deps.sessionId,
                  note: `step ${calls} ${deps.provider.name}/${deps.model}`,
                });
          spendReservationId = reservation.id;
        } catch (err) {
          const message = errorMessage(err);
          emit(deps.callbacks, {
            type: "notice",
            message:
              err instanceof SpendLimitError
                ? `spend ceiling: stopping before provider call — ${message}`
                : `spend ledger: refusing to dispatch — ${message}`,
          });
          await logEvent(deps, faults, EventTypes.error, {
            message,
            detail: err instanceof SpendLimitError ? "spend_limit" : "spend_ledger_corrupt",
          });
          exit = {
            terminal: err instanceof SpendLimitError ? "budget_exhausted" : "failed",
            detail: err instanceof SpendLimitError ? "spend" : "internal_error",
          };
          break;
        }
      }
      let turn: Awaited<ReturnType<typeof collectAssistant>>;
      const finalStepReached = ledger.countdown().steps === 0;
      const inStreamPrefetched = new Map<string, ToolResult>();
      const inStreamFingerprints = new Map<string, string>();
      const inStreamReadExecutor =
        process.env.HZ_STREAMING_TOOL_EXEC !== "0" && !finalStepReached && speculationLane === undefined
          ? new StreamingToolExecutor({
              maxConcurrency: DEFAULT_MAX_BATCH_CONCURRENCY,
              signal: deps.signal,
            })
          : undefined;
      const inStreamHost = inStreamReadExecutor !== undefined ? buildSpeculationHost(deps, gate, faults) : undefined;
      try {
        turn = await collectAssistant(deps, faults, history, speculationLane, {
          pinned,
          budgetLine: (frozenBudgetLine ??= budgetCountdownLine(ledger.countdown())),
          corrective: combinedCorrective === "" ? undefined : combinedCorrective,
          anchorBase,
          anchorUsage,
          anchorMessageCount,
          cacheForensics,
          appendedTokens,
          instructions,
          planLine,
          hookContext,
          nestedInstructions: lazy === undefined ? undefined : renderLazyInstructionBlock(lazy.all()),
          historyLimit,
          defaultHistoryLimit: HISTORY_LIMIT,
          ...(tokenFitCompaction ? { tokenFitCompaction: true } : {}),
          ...(llmCompactionActive ? { llmCompactionActive: true } : {}),
          ...(finalStepReached ? { toolChoice: "none" as const, finalStepPrompt: MAX_STEPS_FINAL_PROMPT } : {}),
          onFirstToken: () => loopMonitor.onFirstToken(1, calls),
          onToolCall: (call) => {
            if (inStreamReadExecutor === undefined || inStreamHost === undefined) return;
            if (inStreamReadExecutor.hasEnqueued(call.id)) return;
            const parsed = parseCall(call);
            if (parsed.error !== undefined) return;
            const effect = speculationEffectForToolCall(call.name, parsed.args, deps.workspace);
            if (effect === undefined) return;
            const candidate = makeCandidate({ id: call.id, name: call.name, args: parsed.args, effect });
            inStreamFingerprints.set(call.id, candidate.fingerprint);
            inStreamReadExecutor.enqueue({
              id: call.id,
              name: call.name,
              concurrencyClass: "shared",
              execute: async () => {
                const r = await inStreamHost.run(candidate);
                return { ok: r.ok, output: r.output, error: r.error };
              },
            });
          },
          turnEnvBaseline,
          turnEnvResolved: true,
        });
      } catch (err) {
        inStreamReadExecutor?.discard("provider-stream-threw");
        if (spendLedger !== undefined && spendReservationId !== undefined) {
          try {
            if (deps.kernel.mode === "trusted" && effectHostKernelMode() !== "off") {
              await spendLedger.settleGuarded(deps.kernel, spendReservationId, spendReservedUsd, "provider call threw");
            } else {
              spendLedger.settle(spendReservationId, spendReservedUsd, "provider call threw");
            }
          } catch (settleErr) {
            emit(deps.callbacks, { type: "notice", message: `spend ledger settle failed: ${errorMessage(settleErr)}` });
          }
          spendReservationId = undefined;
        }
        throw err;
      }
      loopMonitor.onAssistantMessage(1, calls, turn.usage?.outputTokens ?? null);
      if (speculationLane !== undefined && turn.toolCalls.length > 0) {
        await speculationLane.finalize(turn.toolCalls, deps.workspace);
      }
      if (inStreamReadExecutor !== undefined) {
        if (turn.error || deps.signal.aborted || finalStepReached || turn.toolCalls.length === 0) {
          inStreamReadExecutor.discard("turn-ended-without-tool-dispatch");
        } else {
          const drained = await inStreamReadExecutor.drainResults();
          const committedById = new Map<string, ToolCall>(turn.toolCalls.map((c) => [c.id, c]));
          for (const entry of drained) {
            if (entry.aborted || entry.discarded) continue;
            const committed = committedById.get(entry.id);
            if (!committed) continue;
            const parsed = parseCall(committed);
            if (parsed.error !== undefined) continue;
            const effect = speculationEffectForToolCall(committed.name, parsed.args, deps.workspace);
            if (effect === undefined) continue;
            const fp = fingerprintCandidate(committed.name, parsed.args, effect);
            if (inStreamFingerprints.get(entry.id) === fp) {
              inStreamPrefetched.set(entry.id, entry.result);
            }
          }
        }
      }
      if (spendLedger !== undefined && spendReservationId !== undefined) {
        const actualUsd = turn.usage
          ? enrichUsageCost(turn.usage, deps.provider.name, deps.model).cost?.totalUsd ?? spendReservedUsd
          : spendReservedUsd;
        try {
          const status =
            deps.kernel.mode === "trusted" && effectHostKernelMode() !== "off"
              ? await spendLedger.settleGuarded(deps.kernel, spendReservationId, actualUsd, `step ${calls}`)
              : spendLedger.settle(spendReservationId, actualUsd, `step ${calls}`);
          emit(deps.callbacks, {
            type: "notice",
            message: `spend: step ${calls} ~$${actualUsd.toFixed(4)} (workspace spent $${status.spentUsd.toFixed(4)}${Number.isFinite(status.remainingUsd) ? `, remaining $${status.remainingUsd.toFixed(2)}` : ""})`,
          });
        } catch (err) {
          emit(deps.callbacks, { type: "notice", message: `spend ledger settle failed: ${errorMessage(err)}` });
        }
        spendReservationId = undefined;
      }
      if (turn.usage) {
        await ledger.chargeTokens((turn.usage.inputTokens ?? 0) + (turn.usage.outputTokens ?? 0));
        const reportedInput = turn.usage.inputTokens ?? 0;
        if (reportedInput > 0) {
          // The next request's prompt will include this turn's output and calls.
          anchorBase = reportedInput + (turn.usage.outputTokens ?? 0);
          appendedTokens = FRAMING_CHARGE_TOKENS + estimateTokens(turn.text);
          for (const call of turn.toolCalls) appendedTokens += estimateTokens(call.arguments);
        }
        const reportedPromptTotal =
          reportedInput +
          (turn.usage.cacheReadInputTokens ?? 0) +
          (turn.usage.cacheCreationInputTokens ?? 0);
        if (reportedPromptTotal > 0 && !turn.error && turn.stopReason !== "abort") {
          anchorUsage = turn.usage;
          anchorMessageCount = history.length;
        }
        if (!turn.error) {
          const breakReport = cacheForensics.checkResponseForCacheBreak(turn.usage, Date.now());
          if (breakReport !== null) {
            const dropPct = (breakReport.cacheReadDropPct * 100).toFixed(1);
            const toolsPart =
              breakReport.changedTools.length > 0
                ? ` (tools: ${breakReport.changedTools.join(", ")})`
                : "";
            emit(deps.callbacks, {
              type: "notice",
              message: `prompt cache break detected: cache read dropped ${breakReport.cacheReadDropTokens} tokens (${dropPct}%, ${breakReport.previousCacheReadTokens} -> ${breakReport.currentCacheReadTokens}); signals: ${breakReport.changedSignals.join(", ")}${toolsPart}`,
            });
          }
        }
        const costFields = usageCostEventFields(turn.usage, deps.provider.name, deps.model);
        // I-4 / ruling 506 residual: emit the allowlisted `provider.usage` local
        // analytics name from the provider-turn call site. Only scalar,
        // non-content fields cross into the NDJSON log (no text/keys/paths).
        // Lazy import avoids a module cycle (analytics-log -> event-catalogue -> loop).
        const { appendAnalyticsEvent } = await import("./analytics-log");
        await appendAnalyticsEvent({
          workspace: deps.workspace,
          event: "provider.usage",
          sessionId: deps.sessionId,
          provider: deps.provider.name,
          model: deps.model,
          stepCount: calls,
          ...(costFields?.costMicroUsd !== undefined ? { costMicroUsd: costFields.costMicroUsd } : {}),
        });
        // V-14 (ruling 913): impossible usage arithmetic is reported, never
        // rewritten. One notice per dispatch; violations ride the existing usage
        // event as an additive field (no new event name).
        const usageInvariant = checkUsageInvariant(turn.usage);
        if (!usageInvariant.ok) {
          emit(deps.callbacks, { type: "notice", message: formatUsageInvariantNotice(usageInvariant) });
        }
        await logEvent(deps, faults, EventTypes.usageRecorded, {
          sessionId: deps.sessionId,
          provider: deps.provider.name,
          model: deps.model,
          ...(usageInvariant.ok ? {} : { usageInvariant: usageInvariant.violations }),
          inputTokens: turn.usage.inputTokens ?? 0,
          outputTokens: turn.usage.outputTokens ?? 0,
          ...(turn.usage.cacheReadInputTokens !== undefined
            ? { cacheReadInputTokens: turn.usage.cacheReadInputTokens }
            : {}),
          ...(turn.usage.cacheCreationInputTokens !== undefined
            ? { cacheCreationInputTokens: turn.usage.cacheCreationInputTokens }
            : {}),
          ...(costFields ?? {}),
        });
        if ((turn.usage.cacheReadInputTokens ?? 0) > 0 || (turn.usage.cacheCreationInputTokens ?? 0) > 0) {
          const enriched = enrichUsageCost(turn.usage, deps.provider.name, deps.model);
          const total = enriched.cost?.totalUsd;
          if (total !== undefined) {
            emit(deps.callbacks, {
              type: "notice",
              message: `provider usage: cache read ${turn.usage.cacheReadInputTokens ?? 0}, cache write ${turn.usage.cacheCreationInputTokens ?? 0}, ~$${total.toFixed(4)} (harness estimate)`,
            });
          }
        }
        // F-4: surface the SAME provider-reported usage as a harness-side
        // facade event so the eval executor can attribute a cost with an
        // explicit source. The kernel `usage.recorded` event above stays the
        // durable record; this event is the in-process projection of it.
        emit(deps.callbacks, {
          type: "usage",
          usage: turn.usage,
          provider: deps.provider.name,
          model: deps.model,
        });
      }

      if (turn.text !== "") text = text === "" ? turn.text : `${text}\n${turn.text}`;
      if (finalStepReached && turn.toolCalls.length > 0) {
        emit(deps.callbacks, {
          type: "notice",
          message: `budget: steps exhausted — final step reached (toolChoice=none): dropped ${turn.toolCalls.length} tool call${turn.toolCalls.length === 1 ? "" : "s"} without execution`,
        });
        turn.toolCalls = [];
        if (turn.stopReason === "tool_use") turn.stopReason = "end";
        exit = { terminal: "budget_exhausted", detail: "steps" };
      }
      if (turn.toolCalls.length > 0 && turn.stopReason !== "max_tokens") {
        // max_tokens owns its own batch policy below: it names the cause, fails
        // only the truncated/unsafe calls, executes complete ones and continues.
        const wireSplit = partitionWireCompleteToolCalls(turn.toolCalls);
        if (wireSplit.incomplete.length > 0) {
          emit(deps.callbacks, {
            type: "notice",
            message: `refused ${wireSplit.incomplete.length} tool call${wireSplit.incomplete.length === 1 ? "" : "s"} with incomplete wire JSON (re-issue on the next step)`,
          });
          await failTruncatedToolBatch(deps, faults, wireSplit.incomplete);
        }
        turn.toolCalls = wireSplit.ready;
      }
      // ADDITIVE (signed thinking echo): thread a `done.thinking` echo into the
      // assistant ChatMsg so `toAnthropicMessages` can replay the signed blocks
      // verbatim on the next turn. A signature without its text (or vice versa)
      // is not a valid replay block, so both must be present; redacted thinking
      // carries its own opaque data. With no echo these fields are absent and
      // the stored message is byte-identical to before.
      const echo = turn.thinkingEcho;
      const thinkingFields =
        echo !== undefined
          ? {
              ...(echo.text !== undefined && echo.text !== "" && echo.signature !== undefined && echo.signature !== ""
                ? { thinking: echo.text, thinkingSignature: echo.signature }
                : {}),
              ...(echo.redacted !== undefined && echo.redacted !== "" ? { redactedThinking: echo.redacted } : {}),
            }
          : undefined;
      const hasThinkingFields = thinkingFields !== undefined && Object.keys(thinkingFields).length > 0;
      if (turn.error && turn.thinkingText !== "" && !hasThinkingFields) {
        const tombstoned = tombstonePartialAssistantMessage({
          role: "assistant",
          content: turn.text,
          thinking: turn.thinkingText,
        });
        emit(deps.callbacks, {
          type: "notice",
          message: `streaming fallback: tombstoned partial assistant thinking (${tombstoned.metadata?.tombstoneReason ?? "partial_assistant_invalid_thinking"})`,
        });
      }
      if (turn.text !== "" || turn.toolCalls.length > 0) {
        deps.store.appendMessage(deps.sessionId, {
          role: "assistant",
          content: turn.text,
          toolCalls: turn.toolCalls.length > 0 ? turn.toolCalls : undefined,
          ...(hasThinkingFields ? thinkingFields : {}),
        });
        lastAssistantTsMs = Date.now();
      }
      if (!turn.error && pendingEmergencyCompact) {
        autoCompactBreaker.recordSuccess();
        pendingEmergencyCompact = false;
      }
      await logEvent(deps, faults, EventTypes.messageEnd, {
        role: "assistant",
        stopReason: deps.signal.aborted ? "abort" : turn.stopReason,
        text: turn.text,
        toolCalls: turn.toolCalls.map((call) => ({ id: call.id, name: call.name })),
        usage: turn.usage,
        ...(turn.quirks !== undefined && turn.quirks.length > 0 ? { quirks: turn.quirks } : {}),
      });
      emit(deps.callbacks, { type: "assistant.done", text: turn.text });
      // D-6: a final assistant question is the harness's real clarification
      // path. Emit a typed, additive `clarify` event so the frame layer does not
      // have to guess; the assistant.done above is unchanged for old consumers.
      const clarify = clarifyPromptFor(turn.text);
      if (clarify !== undefined) {
        emit(deps.callbacks, { type: "clarify", message: clarify });
      }

      if (turn.error) {
        if (isContextWindowExceededCode(turn.failureCode)) {
          if (pendingEmergencyCompact) {
            autoCompactBreaker.recordFailure(turn.error);
            pendingEmergencyCompact = false;
          }
          const autoCompactDecision = autoCompactBreaker.canAttempt();
          if (!autoCompactDecision.allowed) {
            emit(deps.callbacks, {
              type: "notice",
              message:
                autoCompactDecision.reason ??
                "auto-compact circuit breaker tripped after consecutive failures",
            });
          } else if (contextWindowRecoveryAttempts < EMERGENCY_SHRINK_LADDER.length) {
            const rawCount = deps.store.history(deps.sessionId).length;
            const nextLimit = emergencyHistoryLimit(
              historyLimit,
              rawCount,
              contextWindowRecoveryAttempts,
            );
            if (nextLimit !== null) {
              const limitBefore = historyLimit;
              contextWindowRecoveryAttempts += 1;
              emergencyHistoryCap = nextLimit;
              historyLimit = nextLimit;
              anchorBase = undefined;
              anchorUsage = undefined;
              anchorMessageCount = 0;
              appendedTokens = 0;
              compactionAnnounced = false;
              pendingEmergencyCompact = true;
              pendingCompactionTrigger = "emergency-context-window";
              // C-10: one prompt file per failure class — rides the retry step's system rail.
              corrective = contextOverflowInterruptNudge();
              emit(deps.callbacks, { type: "notice", message: CONTEXT_WINDOW_COMPACTION_NOTICE });
              await logEvent(deps, faults, EventTypes.error, {
                message: turn.error,
                code: turn.failureCode,
                compactionPending: true,
                historyLimitBefore: limitBefore,
                historyLimitAfter: nextLimit,
                shrinkStep: contextWindowRecoveryAttempts,
              });
              continue;
            }
          }
        }
        if (
          !deps.signal.aborted &&
          turn.failureCode !== undefined &&
          isRetryableFailureCode(turn.failureCode) &&
          consecutiveTransientRetries < maxTransientRetries
        ) {
          consecutiveTransientRetries += 1;
          const waitMs = loopTransientRetryDelayMs(
            consecutiveTransientRetries,
            deps.transientRetryDelaysMs,
          );
          const waitLabel =
            waitMs >= 1000 ? `${(waitMs / 1000).toFixed(1)}s` : `${waitMs}ms`;
          emit(deps.callbacks, {
            type: "notice",
            message: `transient LLM error (${turn.failureCode}: ${turn.error}); retrying step in ${waitLabel} (attempt ${consecutiveTransientRetries} of ${maxTransientRetries})`,
          });
          await logEvent(deps, faults, EventTypes.error, {
            message: turn.error,
            code: turn.failureCode,
            retrying: true,
            retryAttempt: consecutiveTransientRetries,
            maxRetries: maxTransientRetries,
            delayMs: waitMs,
          });
          await retryDelay(waitMs, deps.signal);
          if (deps.signal.aborted) {
            aborted = true;
            exit = { terminal: "interrupted", detail: "aborted" };
            break;
          }
          continue;
        }
        if (turn.failureCode !== undefined) lastProviderFailureCode = turn.failureCode;
        emit(deps.callbacks, {
          type: "error",
          message: turn.error,
          ...(turn.failureCode !== undefined ? { code: turn.failureCode } : {}),
        });
        await logEvent(deps, faults, EventTypes.error, {
          message: turn.error,
          ...(turn.failureCode !== undefined ? { code: turn.failureCode } : {}),
        });
        // SAFETY-RAILS: a provider error is an `api_error` mistake. The run
        // always ends here on the FIRST provider error with the existing
        // `provider_error` detail; the tracker only changes the detail once the
        // consecutive-mistake limit is reached across turns of the same run.
        const outcome = mistakes.record({ reason: "api_error", details: turn.error });
        exit =
          outcome.action === "stop"
            ? { terminal: "failed", detail: "consecutive_mistakes" }
            : { terminal: "failed", detail: "provider_error" };
        if (outcome.action === "stop") {
          emit(deps.callbacks, { type: "error", message: outcome.message });
          await logEvent(deps, faults, EventTypes.error, { message: outcome.message });
        }
        break;
      }
      consecutiveTransientRetries = 0;
      if (deps.signal.aborted || turn.stopReason === "abort") {
        aborted = true;
        exit = { terminal: "interrupted", detail: "aborted" };
        break;
      }
      if (turn.stopReason === "max_tokens") {
        emit(deps.callbacks, { type: "notice", message: "the model hit its output limit for this turn" });
        if (turn.toolCalls.length > 0) {
          const toFail: ToolCall[] = [];
          const toRun: ToolCall[] = [];
          for (const call of turn.toolCalls) {
            if (call.toolInputError !== undefined) {
              toRun.push(call);
              continue;
            }
            const parsed = parseCall(call);
            if (parsed.error !== undefined || parsed.truncated === true) toFail.push(call);
            else toRun.push(call);
          }
          if (toFail.length > 0) {
            emit(deps.callbacks, {
              type: "notice",
              message: `max_tokens: ${toFail.length} tool call${toFail.length === 1 ? "" : "s"} failed without dispatch (incomplete or unsafe args)`,
            });
            await failTruncatedToolBatch(deps, faults, toFail);
          }
          if (toRun.length === 0) {
            continue;
          }
          emit(deps.callbacks, {
            type: "notice",
            message: `max_tokens: executing ${toRun.length} tool call${toRun.length === 1 ? "" : "s"} with complete wire arguments despite the output limit`,
          });
          turn.toolCalls = toRun;
          turn.stopReason = "tool_use";
        }
      }
      if (turn.stopReason !== "tool_use" || turn.toolCalls.length === 0) {
        if (drainInterjectionsAtSafePoint(deps, faults)) continue;
        // C-10: repeated thinking / no-tool stalls → system-interrupt nudge (or hard stop).
        if (process.env.HZ_THINKING_LOOP !== "0") {
          const thinkingVerdict = thinkingLoop.inspect({
            toolCallCount: turn.toolCalls.length,
            thinkingText: turn.thinkingText,
            assistantText: turn.text,
          });
          if (thinkingVerdict.kind === "hard") {
            emit(deps.callbacks, {
              type: "error",
              message: thinkingVerdict.message ?? "thinking loop detected",
            });
            await logEvent(deps, faults, EventTypes.error, {
              message: thinkingVerdict.message,
              detail: "thinking_loop",
            });
            exit = { terminal: "failed", detail: "thinking_loop" };
            break;
          }
          if (thinkingVerdict.kind === "soft" && thinkingVerdict.message !== undefined) {
            loopNudge = thinkingLoopInterruptNudge();
            emit(deps.callbacks, { type: "notice", message: thinkingVerdict.message });
            continue;
          }
        }
        // C-10 residual: an empty response (no text, no thinking, no tool) makes
        // no progress — soft nudge first, bounded hard stop after MAX empties.
        // A genuine `end` (or `abort`) with terse/empty text is a COMPLETION, not
        // a stall: never nudge it (that would add spurious turns to every run).
        const stopReasonForEmptyGuard: string = turn.stopReason;
        if (
          process.env.HZ_EMPTY_RESPONSE !== "0" &&
          stopReasonForEmptyGuard !== "end" &&
          stopReasonForEmptyGuard !== "abort"
        ) {
          const emptyVerdict = emptyResponse.inspect({
            toolCallCount: turn.toolCalls.length,
            thinkingText: turn.thinkingText,
            assistantText: turn.text,
          });
          if (emptyVerdict.kind === "hard") {
            emit(deps.callbacks, { type: "error", message: emptyVerdict.message ?? "empty response" });
            await logEvent(deps, faults, EventTypes.error, {
              message: emptyVerdict.message,
              detail: "empty_response",
            });
            exit = { terminal: "failed", detail: "empty_response" };
            break;
          }
          if (emptyVerdict.kind === "soft" && emptyVerdict.message !== undefined) {
            loopNudge = emptyResponseInterruptNudge(emptyVerdict.count, MAX_EMPTY_RESPONSES);
            emit(deps.callbacks, { type: "notice", message: emptyVerdict.message });
            continue;
          }
        }
        // T-3: the model is ending its turn. If the session todo list still has
        // open items, give it ONE more step with a bounded reminder before the
        // run settles (the exit-status gate below keeps `unknown` as the
        // terminal if it stops again). Skip re-entry on the final step.
        if (!finalStepReached) {
          const pending = todoReminderSent ? undefined : pendingTodosReminder(deps.sessionId, todoVersionAtStart);
          if (pending !== undefined) {
            todoReminderSent = true;
            try {
              deps.store.appendMessage(deps.sessionId, { role: "user", content: pending.text });
            } catch (err) {
              faults.noteTranscript("todo", err);
              break;
            }
            emit(deps.callbacks, { type: "notice", message: `${pending.open} todo item(s) still open: giving the model one more step` });
            await logEvent(deps, faults, PENDING_TODOS_EVENT, { open: pending.open }, { kind: "system", id: "hz-loop" });
            continue;
          }

          // Lecture 09: Three-Layer Termination Gate (Premature Victory Prevention).
          // If the agent mutated files and verification has not passed, intercept
          // completion before turn.done and provide actionable repair feedback.
          if (terminationGateEnabled(process.env) && !terminationReminderSent) {
            const evalResult = evaluateTerminationGate({
              changedPaths: evidence.changedPaths(),
              verifiedCommand: evidence.verifiedCommand(),
              lastCommandExitCode: evidence.lastVerifiedExitCode(),
              workspace: deps.workspace,
            });
            if (!evalResult.canTerminate && evalResult.feedback) {
              terminationReminderSent = true;
              try {
                deps.store.appendMessage(deps.sessionId, { role: "user", content: evalResult.feedback });
              } catch (err) {
                faults.noteTranscript("termination-gate", err);
                break;
              }
              if (evalResult.notice) emit(deps.callbacks, { type: "notice", message: evalResult.notice });
              await logEvent(
                deps,
                faults,
                TERMINATION_GATE_INTERCEPT_EVENT,
                { failingLayer: evalResult.failingLayer, changed: evidence.changedPaths() },
                { kind: "system", id: "hz-loop" },
              );
              continue;
            }
          }
        } else if (!todoReminderSent && pendingTodosReminder(deps.sessionId, todoVersionAtStart) !== undefined) {
          // Final step reached with open todos: skip reminder re-entry cleanly
          // and report budget_exhausted so step-budget contracts stay truthful.
          exit = { terminal: "budget_exhausted", detail: "steps" };
        }
        break;
      }

      // SAFETY-RAILS (rail 1): Grok-style tiered identical-step detection, BEFORE
      // the batch is dispatched. One provider turn (parallel calls included) is
      // one step; tight tiers apply when every call is read/plan-style.
      thinkingLoop.reset();
      emptyResponse.reset();
      loopNudge = undefined;
      const loopCalls = turn.toolCalls.map((call) => ({ name: call.name, input: parseCall(call).args }));
      const callStepSignature = stepSignature(loopCalls);
      const loopVerdict = loopDetection.inspectStep(loopCalls);
      if (loopVerdict.kind === "hard") {
        emit(deps.callbacks, { type: "error", message: loopVerdict.message ?? "tool-call loop detected" });
        await logEvent(deps, faults, EventTypes.error, { message: loopVerdict.message, detail: "tool_loop" });
        exit = { terminal: "failed", detail: "tool_loop" };
        break;
      }
      if (loopVerdict.kind === "soft" && loopVerdict.message !== undefined) {
        const label = loopVerdict.toolLabel ?? "tool";
        const count = loopVerdict.consecutiveCount ?? 0;
        loopNudge = loopDetectionInterruptNudge(label, count);
        emit(deps.callbacks, { type: "notice", message: loopVerdict.message });
      }
      // FEAT-003: capture the journal boundary just before the turn's tool
      // batch runs. The entries this session can see now are the "before" set;
      // anything appended while the batch runs is a change THIS turn made. Plan
      // mode stages writes without recording to the journal, so a plan-mode
      // turn produces no new entries and therefore no turn.diff.
      const journalBoundary = new Set(liveEntries(deps.sessionId).map((e) => (e as { id?: string }).id));

      // NF-072: shared calls in a segment run concurrently; an exclusive call
      // is its own barrier. All-settled: one call's failure cancels no sibling.
      // SAFETY-RAILS (rails 2/3): the per-call ok flag is captured here but the
      // repeat-tool reminder and the `tool_execution_failed` mistake accounting
      // run AFTER the batch settles, iterating turn.toolCalls in order, so the
      // chain and the tracker stay deterministic regardless of concurrency.
      const toolOk = new Map<string, boolean>();
      const stepOutcomeParts: { name: string; fingerprint: string }[] = [];
      const answeredCallIds = new Set<string>();
      let permissionDeclined = false;
      const activeToolRuns = new Set<ToolRun>();
      let stopPromise: Promise<unknown> | undefined;
      const onBatchAbort = (): void => {
        if (activeToolRuns.size > 0 && stopPromise === undefined) {
          stopPromise = cooperativeStop([...activeToolRuns]);
        }
      };
      deps.signal.addEventListener("abort", onBatchAbort, { once: true });
      let batchFifo: Awaited<ReturnType<typeof runClassedToolBatchFifo>>;
      const executeSingleBatchCall = async (
        call: ToolCall,
        callSignal?: AbortSignal,
      ): Promise<ToolResult> => {
        let resolveSettle!: () => void;
        const settlePromise = new Promise<void>((resolve) => {
          resolveSettle = resolve;
        });
        let cancelled = false;
        const runHandle: ToolRun = {
          triggerCancel: () => {
            cancelled = true;
            return true;
          },
          settle: () => settlePromise,
          interrupt: () => {
            aborted = true;
          },
        };
        activeToolRuns.add(runHandle);
        loopMonitor.onToolCall(call.id, call.name, parseCall(call).args);
        let monitorRecorded = false;
        try {
          const callDeps =
            callSignal !== undefined && callSignal !== deps.signal
              ? { ...deps, signal: callSignal }
              : deps;
          const outcome = await runToolCall(
            callDeps,
            gate,
            call,
            faults,
            evidence,
            hooks,
            hookFragments,
            lazy,
            (formatError) => {
              const mistakeLeft = mistakes.remaining - 1;
              return formatError ? Math.min(mistakeLeft, MAX_CONSECUTIVE_FORMAT_ERRORS - consecutiveFormatErrors - 1) : mistakeLeft;
            },
            speculationLane,
            inStreamPrefetched,
          );
          loopMonitor.onToolResult(call.id, outcome.ok);
          monitorRecorded = true;
          answeredCallIds.add(call.id);
          appendedTokens += outcome.tokens;
          if (outcome.fingerprint !== "") {
            stepOutcomeParts.push({ name: call.name, fingerprint: outcome.fingerprint });
          }
          // A plan-mode staged call changed nothing: not a failure. A
          // call whose arguments did not parse is a FORMAT error, counted
          // by the format cap / `invalid_tool_call` axis below — not a
          // `tool_execution_failed` mistake, so it is excluded here to
          // avoid double-counting the same batch on both axes.
          if (!outcome.staged && !(outcome.expected && !outcome.ok) && parseCall(call).error === undefined) {
            toolOk.set(call.id, outcome.ok);
          }
          if (cancelled) aborted = true;
          const streamingOk = outcome.ok && outcome.nonZeroExit !== true;
          return {
            ok: streamingOk,
            output: "",
            ...(streamingOk ? {} : { error: `${call.name} failed` }),
          };
        } finally {
          if (!monitorRecorded) loopMonitor.onToolResult(call.id, false);
          activeToolRuns.delete(runHandle);
          resolveSettle();
        }
      };
      const handleBatchCallError = (call: ToolCall, err: unknown): void | "fatal" => {
        if (err instanceof TranscriptAppendError) {
          // The tool's effect already happened while its result is not
          // in the transcript: stop at this boundary instead of
          // replaying a history that no longer matches what ran. The
          // fault (named for the run by faults.failureMessage at the
          // end) is already recorded and noticed in runToolCall.
          return "fatal";
        }
        if (isPermissionDeclinedError(err)) {
          // runToolCall already appended the declined tool result row,
          // issued the receipt, and emitted the final error tool.card.
          answeredCallIds.add(call.id);
          permissionDeclined = true;
          emit(deps.callbacks, { type: "notice", message: `permission declined for ${call.name}` });
          return "fatal";
        }
        emit(deps.callbacks, { type: "notice", message: `tool ${call.name} failed unexpectedly: ${errorMessage(err)}` });
        return undefined;
      };
      try {
        if (process.env.HZ_STREAMING_TOOL_EXEC !== "0") {
          // Phase 2B: StreamingToolExecutor with native shared/exclusive
          // scheduling barriers and shell-only sibling cancellation.
          const executor = new StreamingToolExecutor({
            maxConcurrency: DEFAULT_MAX_BATCH_CONCURRENCY,
            signal: deps.signal,
          });
          let streamFatal = false;
          for (const call of turn.toolCalls) {
            if (deps.signal.aborted || streamFatal || permissionDeclined) break;
            let parsedArgs: Record<string, unknown> | undefined;
            if (typeof call.arguments === "string" && call.arguments.trim() !== "") {
              const repaired = parseToolArguments(call.arguments, call.name);
              if (repaired.error === undefined) {
                parsedArgs = repaired.args;
              }
            }
            const concurrencyClass = concurrencyClassOf(call.name, parsedArgs);
            executor.enqueue({
              id: call.id,
              name: call.name,
              concurrencyClass,
              execute: async (callSignal): Promise<ToolResult> => {
                try {
                  return await executeSingleBatchCall(call, callSignal);
                } catch (err) {
                  const verdict = handleBatchCallError(call, err);
                  if (verdict === "fatal") {
                    streamFatal = true;
                    executor.discard(errorMessage(err));
                  }
                  return { ok: false, output: "", error: errorMessage(err) };
                }
              },
            });
          }
          const drained = await executor.drainResults();
          // Process any short-circuited sibling shell calls in submission order
          // so SQLite never holds an unpaired tool_call and receipts/cards stay complete.
          for (const entry of drained) {
            if (answeredCallIds.has(entry.id)) continue;
            if (permissionDeclined || streamFatal) continue;
            if (entry.aborted && !entry.discarded) {
              const abortMsg = entry.result.error ?? "aborted due to sibling shell tool error";
              try {
                deps.store.appendMessage(deps.sessionId, {
                  role: "tool",
                  content: abortMsg,
                  toolCallId: entry.id,
                  toolName: entry.name,
                });
              } catch (err) {
                faults.noteTranscript(entry.name, err);
              }
              answeredCallIds.add(entry.id);
              toolOk.set(entry.id, false);
              emit(deps.callbacks, {
                type: "tool.card",
                callId: entry.id,
                name: entry.name,
                args: {},
                status: "error",
                summary: abortMsg,
              });
              emit(deps.callbacks, {
                type: "notice",
                message: `sibling shell tool aborted: ${entry.name} (${entry.id})`,
              });
            }
          }
          batchFifo = {
            aborted: Boolean(aborted || deps.signal.aborted),
            fatal: streamFatal,
          };
        } else {
          batchFifo = await runClassedToolBatchFifo(turn.toolCalls, {
            signal: deps.signal,
            runCall: async (call) => {
              await executeSingleBatchCall(call);
            },
            onCallError: handleBatchCallError,
          });
        }
      } finally {
        deps.signal.removeEventListener("abort", onBatchAbort);
        if (stopPromise !== undefined) await stopPromise;
      }
      if (permissionDeclined) {
        // Ensure any remaining unexecuted calls in this batch also receive a
        // declined tool result row so SQLite never holds an unpaired tool_call.
        for (const call of turn.toolCalls) {
          if (answeredCallIds.has(call.id)) continue;
          const skipMsg = "permission declined: skipped remaining tool call in batch";
          try {
            deps.store.appendMessage(deps.sessionId, {
              role: "tool",
              content: skipMsg,
              toolCallId: call.id,
              toolName: call.name,
            });
          } catch (err) {
            faults.noteTranscript(call.name, err);
          }
          emit(deps.callbacks, {
            type: "tool.card",
            callId: call.id,
            name: call.name,
            args: {},
            status: "error",
            summary: skipMsg,
          });
        }
      }
      if (batchFifo.aborted) aborted = true;
      if (batchFifo.fatal) fatal = true;
      const batchHadToolFailure = turn.toolCalls.some((call) => toolOk.get(call.id) === false);
      const batchOutcomesComplete = stepOutcomeParts.length === turn.toolCalls.length;
      if (process.env.HZ_ACTION_STATIONARITY !== "0" && !aborted && !fatal) {
        // NF-072 all-settled: a mixed ok/error batch is not a true-noop repeat.
        if (batchHadToolFailure || !batchOutcomesComplete) {
          actionStationarity.reset();
        } else if (stepOutcomeParts.length > 0) {
          const stationarity = actionStationarity.inspect(callStepSignature, stepOutcomeParts);
          if (stationarity.kind === "hard") {
            emit(deps.callbacks, { type: "error", message: stationarity.message ?? "noop tool loop detected" });
            await logEvent(deps, faults, EventTypes.error, {
              message: stationarity.message,
              detail: "action_stationarity",
            });
            exit = { terminal: "failed", detail: "action_stationarity" };
            break;
          }
          if (stationarity.kind === "soft" && stationarity.message !== undefined) {
            const label = stationarity.toolLabel ?? "tool";
            const count = stationarity.consecutiveCount ?? 0;
            const stationarityNudge = actionStationarityInterruptNudge(label, count);
            loopNudge =
              loopNudge !== undefined && loopNudge !== ""
                ? `${loopNudge}\n${stationarityNudge}`
                : stationarityNudge;
            emit(deps.callbacks, { type: "notice", message: stationarity.message });
          }
        }
      }
      maybeEmitSessionKernelReconcile(deps);
      // FEAT-003: the entries recorded during THIS turn are those appended
      // since the boundary above. Aggregate them into one net diff per file and
      // emit a single turn.diff event, independent of per-tool output. Only
      // when at least one file actually changed (files > 0); a read-only turn,
      // or a plan-mode turn that only staged, emits nothing. This is a UI/
      // runtime facade event (see contracts.ts), not a durable kernel event.
      try {
        const turnEntries = liveEntries(deps.sessionId).filter((e) => !journalBoundary.has((e as { id?: string }).id));
        if (turnEntries.length > 0) {
          const { diff, files, truncated } = computeTurnDiff(turnEntries);
          if (files > 0) {
            emit(deps.callbacks, { type: "turn.diff", turn: calls, files, diff, truncated });
          }
        }
      } catch {
        // The turn diff is a best-effort observability surface: never let it
        // break the run. A failure here just means no turn.diff for this turn.
      }

      if (fatal) {
        compactionHold?.clear();
        exit = permissionDeclined
          ? { terminal: "denied", detail: "user_declined" }
          : { terminal: "failed", detail: "internal_error" };
        break;
      }
      if (aborted) {
        compactionHold?.clear();
        break;
      }

      if (compactionHold) {
        const holdChunkSize = Math.max(1, Math.floor(historyLimit / 4));
        const elided = elidedPrefixForCompaction(deps.store.history(deps.sessionId), historyLimit, holdChunkSize);
        if (elided !== null) {
          const total = deps.store.history(deps.sessionId).length;
          compactionHold.prepareHold(elided, total, historyLimit);
        }
      }

      // SAFETY-RAILS (rail 3): the repeat-tool reminder, POST-execute and in
      // deterministic order, so a denied or failed call still advances the
      // chain. The reminder is advisory — injected as a user message with a
      // clear source marker, never a veto.
      for (const call of turn.toolCalls) {
        const reminder = repeatTool.observe(call.name, parseCall(call).args);
        if (reminder === undefined) continue;
        const content = `[repeat-tool-reminder] ${reminder}`;
        try {
          deps.store.appendMessage(deps.sessionId, { role: "user", content });
        } catch (err) {
          faults.noteTranscript(call.name, err);
        }
        emit(deps.callbacks, { type: "notice", message: reminder });
      }

      // SAFETY-RAILS (rail 2): a tool that returned ok:false is a
      // `tool_execution_failed` mistake; a batch with at least one clean,
      // successful tool call resets the tracker. This axis is SEPARATE from the
      // format cap below (invalid-JSON batches never reach here with a tool
      // result). Recorded once per failing batch, in order.
      let batchHadToolSuccess = false;
      for (const call of turn.toolCalls) {
        const ok = toolOk.get(call.id);
        if (ok === true) batchHadToolSuccess = true;
      }
      if (batchHadToolFailure) {
        const outcome = mistakes.record({ reason: "tool_execution_failed" });
        if (outcome.action === "stop") {
          exit = { terminal: "failed", detail: "consecutive_mistakes" };
          emit(deps.callbacks, { type: "error", message: outcome.message });
          await logEvent(deps, faults, EventTypes.error, { message: outcome.message });
          break;
        }
        if (mistakes.remaining === 1) {
          corrective = consecutiveMistakesInterruptNudge(mistakes.value, mistakes.value + 1);
        }
        // C-10 / 491: repeated-tool-error class — a distinct failure-handling
        // nudge when tool failures recur, before the mistake cap hard-stops.
        consecutiveToolErrorBatches += 1;
        if (consecutiveToolErrorBatches >= 2) {
          appendLoopNudge(repeatedToolErrorInterruptNudge(consecutiveToolErrorBatches, 3));
        }
      } else if (batchHadToolSuccess) {
        mistakes.reset();
        consecutiveToolErrorBatches = 0;
      }

      // NF-073(c): a batch in which no call carried parseable JSON is a
      // format-error step; any clean call resets the streak. The corrective
      // note rides the next step's system rail (mid-history system roles are
      // dropped by some providers, so it cannot be a history message).
      let parseErrors = 0;
      let cleanCalls = 0;
      for (const call of turn.toolCalls) {
        if (parseCall(call).error !== undefined) parseErrors += 1;
        else cleanCalls += 1;
      }
      if (parseErrors > 0 && cleanCalls === 0) {
        consecutiveFormatErrors += 1;
        corrective = formatErrorsInterruptNudge(consecutiveFormatErrors, MAX_CONSECUTIVE_FORMAT_ERRORS);
        emit(deps.callbacks, {
          type: "notice",
          message: `the model sent invalid tool arguments (${consecutiveFormatErrors}/${MAX_CONSECUTIVE_FORMAT_ERRORS})`,
        });
        // SAFETY-RAILS (rail 2): a pure-format-error batch is ALSO an
        // `invalid_tool_call` mistake. This advances the mistake tracker in
        // ADDITION to the format cap below — the two axes are independent and
        // both still fire. The NF-073 format cap keeps priority for a
        // pure-format run (its detail is `format_errors`), so it is checked
        // first; the mistake-tracker stop only takes over when the format cap
        // has not already stopped this run.
        const mistakeOutcome = mistakes.record({ reason: "invalid_tool_call" });
        if (consecutiveFormatErrors >= MAX_CONSECUTIVE_FORMAT_ERRORS) {
          exit = { terminal: "failed", detail: "format_errors" };
          emit(deps.callbacks, {
            type: "error",
            message: `stopping: ${MAX_CONSECUTIVE_FORMAT_ERRORS} consecutive turns of invalid tool arguments`,
          });
          await logEvent(deps, faults, EventTypes.error, { message: "format_error_cap", count: consecutiveFormatErrors });
          break;
        }
        if (mistakeOutcome.action === "stop") {
          exit = { terminal: "failed", detail: "consecutive_mistakes" };
          emit(deps.callbacks, { type: "error", message: mistakeOutcome.message });
          await logEvent(deps, faults, EventTypes.error, { message: mistakeOutcome.message });
          break;
        }
      } else if (cleanCalls > 0) {
        consecutiveFormatErrors = 0;
        corrective = undefined;
      }

      if (drainInterjectionsAtSafePoint(deps, faults)) continue;
    }
    if (monitorStepOpen) {
      loopMonitor.onStepEnd(1, calls);
      monitorStepOpen = false;
    }
    if (loopMonitor.snapshot().steps > 0) {
      emit(deps.callbacks, { type: "notice", message: loopMonitor.formatStatusLine() });
    }
    // H1 step.end (turn.end): the dispatch loop has left by its single exit
    // path; fire once, before the turn.done emission below. Observation-only
    // (H4) — it carries the terminal outcome for the point but never changes
    // it. Any context note it returns cannot reach this turn (it is over), but
    // is still recorded as an attributed fragment event.
    await emitLifecycle("turnEnd", { terminal: exit.terminal, detail: exit.detail });
  } catch (err) {
    emit(deps.callbacks, { type: "error", message: `runtime error: ${errorMessage(err)}` });
    await logEvent(deps, faults, EventTypes.error, { message: errorMessage(err) });
    exit = { terminal: "failed", detail: "internal_error" };
  } finally {
    unsubscribeJobWake?.();
  }
  // Lecture 09: a run that changed files and verified nothing must not look
  // like a measured success. The blocking half: when the run ALSO marked its
  // own declared work complete (a successful `todo done`, nothing left open),
  // the outcome cannot be proven either way — it exits `unknown` (exit 3,
  // fail-closed), never `succeeded`. The audit event records the files and the
  // claim. This runs BEFORE the fault fold, so a failed event-log write still
  // downgrades the exit below.
  // Engineering Brain adversarial critic (ruling 640): fresh-path harness
  // review of mutations — P0 fails the turn; P1 notices only.
  if (
    engineeringBrainEnabled(process.env) &&
    exit.terminal === "succeeded" &&
    evidence.changedPaths().length > 0
  ) {
    const changed = evidence.changedPaths();
    const symbolImpact = buildMutationSymbolImpact(deps.workspace, changed);
    const critic = await resolveAdversarialCritic({
      input: {
        goal: promptFlat,
        changedPaths: changed,
        verifiedCommand: evidence.verifiedCommand(),
        // Ruling 661: wire evidenceText so enforced_egress_claim can scan added
        // lines / file excerpts (ruling 645). Cap per file to keep the harness cheap.
        evidenceText: criticEvidenceText(deps.workspace, changed),
        symbolImpactSummary: symbolImpact?.summary,
        symbolHighBlastRadius: symbolImpact?.highBlastRadius,
      },
      provider: deps.provider,
      mainModel: deps.model,
      signal: deps.signal,
    });
    if (critic.verdict === "PASS_WITH_NOTES") {
      const notes = symbolImpact?.summary
        ? `${critic.summary}\n${symbolImpact.summary}`
        : critic.summary;
      emit(deps.callbacks, { type: "notice", message: notes });
    } else if (critic.verdict === "FAIL") {
      const interrupt = formatCriticInterrupt(critic, symbolImpact?.summary);
      emit(deps.callbacks, { type: "notice", message: critic.summary });
      emit(deps.callbacks, { type: "assistant.delta", text: interrupt });
      exit = { terminal: "failed", detail: "engineering_critic" };
    }
  }
  const unverified = exit.terminal === "succeeded" ? evidence.unverified() : undefined;
  const claimed = exit.terminal === "succeeded" ? evidence.claimWithoutVerification() : undefined;
  if (claimed !== undefined) exit = { terminal: "unknown", detail: "unverified_completion" };
  if (unverified !== undefined) {
    const shown = unverified.slice(0, 5).join(", ");
    const more = unverified.length > 5 ? ` and ${unverified.length - 5} more` : "";
    emit(deps.callbacks, {
      type: "notice",
      message:
        claimed !== undefined
          ? `unverified completion: this run changed ${unverified.length} file(s) (${shown}${more}), marked its ` +
            `declared work complete and ran nothing verification-shaped — recorded unknown (exit 3), not success`
          : `unverified completion: this run changed ${unverified.length} file(s) (${shown}${more}) and ran nothing ` +
            `verification-shaped — the result is the model's claim, not a measured one`,
    });
    await logEvent(
      deps,
      faults,
      UNVERIFIED_COMPLETION_EVENT,
      { files: unverified, claimed: claimed !== undefined },
      { kind: "system", id: "hz-loop" },
    );
  }
  // An under-finished plan is not a false success, but it must not pass
  // silently either: the run declared items and left some open.
  const open = exit.terminal === "succeeded" ? evidence.openPlan() : undefined;
  if (open !== undefined) {
    emit(deps.callbacks, {
      type: "notice",
      message: `this run left ${open.open} of ${open.added} declared todo item(s) open — the task may be unfinished`,
    });
  }
  // Wave-12: one run-level failure for every class of loss — a run that dropped
  // events, receipts or transcript rows never reports `succeeded`, and the
  // failure message names each count and its first underlying error. The exit
  // detail stays the machine-readable `internal_error` (RunExit's closed
  // vocabulary); the message is where the count and the error are named.
  // Session↔kernel unpaired ledger: notice always; fail the run only under
  // HZ_SESSION_KERNEL_RECONCILE_STRICT=1 (ruling **972**). Checked before the
  // fault demotion so a strict unpaired ledger cannot report `succeeded`.
  const reconcileMsg = sessionKernelReconcileNotice(deps.workspace, deps.sessionId);
  if (reconcileMsg !== undefined) {
    emit(deps.callbacks, { type: "notice", message: reconcileMsg });
    if (sessionKernelReconcileStrictEnabled(process.env) && exit.terminal === "succeeded") {
      exit = { terminal: "failed", detail: "internal_error" };
      emit(deps.callbacks, {
        type: "error",
        message: `${reconcileMsg} (HZ_SESSION_KERNEL_RECONCILE_STRICT=1)`,
      });
    }
  }
  const blockLatch = latchEffectReconcileBlock(deps.workspace, deps.sessionId, deps.effectHost);
  if (blockLatch !== undefined) emit(deps.callbacks, { type: "notice", message: blockLatch });

  const failure = faults.failureMessage();
  if (failure !== undefined) {
    if (exit.terminal === "succeeded") exit = { terminal: "failed", detail: "internal_error" };
    emit(deps.callbacks, { type: "error", message: failure });
  }
  // Post-mortems (internal design spec §4 item 8): a run that did not succeed leaves a
  // record the growth loop can learn from — the RC-7 terminal, a failure
  // class, the transcript range and its digest, tool counts, the task line.
  // Best-effort: failing to record must never take the turn down, and it is
  // noticed rather than swallowed. (A succeeded run records nothing: the
  // lesson store is for failures; "noteworthy ≠ failed" stays available by
  // calling recordPostmortem directly.)
  // Under-admission (ruling 562): Guard fs.write on the postmortems dir before
  // creating a record — deny/ask skip the write and emit a notice.
  if (exit.terminal !== "succeeded") {
    try {
      const stateDir = workspaceStateDir(deps.workspace);
      const pmDir = postmortemsDir(stateDir);
      const action: GuardAction = { kind: "fs.write", target: pmDir };
      let decision: GuardDecision;
      try {
        decision = await deps.kernel.checkGuard(action, scopeFor(action, deps.workspace));
      } catch (err) {
        emit(deps.callbacks, {
          type: "notice",
          message: `could not record a post-mortem: the guard could not decide (${errorMessage(err)})`,
        });
        decision = { decision: "deny", reason: "guard-error" };
      }
      if (!guardEffectivelyAllows(decision)) {
        const why =
          decision.decision === "ask"
            ? "unattended post-mortem never self-approves; allow the path in policy"
            : `denied by policy: ${decision.reason !== undefined && decision.reason !== "" ? decision.reason : "no reason given"}`;
        emit(deps.callbacks, { type: "notice", message: `could not record a post-mortem: ${why}` });
      } else {
        const rows = deps.store.history(deps.sessionId);
        const events: TranscriptEvent[] = rows.map((msg, index) => ({
          seq: index + 1,
          role: msg.role,
          text: typeof msg.content === "string" ? msg.content : "",
        }));
        const toolCounts: Record<string, number> = {};
        for (const msg of rows) {
          const toolName = (msg as { toolName?: unknown }).toolName;
          if (msg.role === "tool" && typeof toolName === "string" && toolName !== "") {
            toolCounts[toolName] = (toolCounts[toolName] ?? 0) + 1;
          }
        }
        const postmortemInput = {
          stateDir,
          sessionId: deps.sessionId,
          terminal: exit.terminal,
          detail: exit.detail,
          transcript: events,
          toolCalls: toolCounts,
          failureClass: classifyFailure(exit),
        };
        // Ruling 1371: post-mortem lands via kernel OwnerLog when trusted (guard-admitted above).
        if (deps.kernel.mode === "trusted" && effectHostKernelMode() !== "off") {
          await recordPostmortemGuarded(deps.kernel, deps.workspace, postmortemInput);
        } else {
          await recordPostmortem(postmortemInput);
        }
      }
    } catch (err) {
      emit(deps.callbacks, { type: "notice", message: `could not record a post-mortem: ${errorMessage(err)}` });
    }
  }
  await maybeAutoEmitVerificationArtifactAfterTurn({
    workspace: deps.workspace,
    sessionId: deps.sessionId,
    goal: promptFlat,
    exitTerminal: exit.terminal,
    changedPaths: evidence.changedPaths(),
    verifiedCommand: evidence.verifiedCommand(),
    onNotice: (message) => emit(deps.callbacks, { type: "notice", message }),
    env: process.env,
    kernel: deps.kernel,
  });
  try {
    await logEvent(
      deps,
      faults,
      RUN_COMPLETE_EVENT,
      buildRunCompletePayload(exit, undefined, {
        ...(lastProviderFailureCode !== undefined && exit.detail === "provider_error"
          ? { providerFailureCode: lastProviderFailureCode }
          : {}),
      }),
    );
  } catch {
    /* logEvent already accounts for faults */
  }
  emit(deps.callbacks, { type: "turn.done" });
  return { text, aborted: Boolean(aborted || deps.signal?.aborted), exit };
}

/** Mid-batch pairing notice only — end-of-turn owns strict fail-closed (ruling **972**). */
function maybeEmitSessionKernelReconcile(deps: LoopDeps): void {
  const msg = sessionKernelReconcileNotice(deps.workspace, deps.sessionId);
  if (msg !== undefined) emit(deps.callbacks, { type: "notice", message: msg });
  const block = latchEffectReconcileBlock(deps.workspace, deps.sessionId, deps.effectHost);
  if (block !== undefined) emit(deps.callbacks, { type: "notice", message: block });
}

export { batchSegments, concurrencyClassOf } from "./tool-batch-fifo";
