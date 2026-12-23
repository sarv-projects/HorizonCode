/**
 * event-catalogue.ts — shipped kernel event type names + hz.* RC mapping
 * (docs/06 J4, docs/_conventions.md §6, docs/33 §6.3, RC-18).
 *
 * These are the dotted names the TypeScript runtime emits today. They are NOT
 * the full 44-name `hz.*` design catalogue; RC-18 maps each shipped name onto
 * zero-or-more canonical `hz.*` facts (many design events remain unimplemented).
 */

import { EventTypes } from "../contracts";
import { COMPACTION_EVENT } from "./compaction";
import { PENDING_TODOS_EVENT, UNVERIFIED_COMPLETION_EVENT } from "./loop";

/** Event type strings the runtime may append to the kernel log (2026-11-10). */
export const SHIPPED_EVENT_CATALOGUE: readonly string[] = [
  EventTypes.sessionStart,
  EventTypes.sessionPromptAdmitted,
  EventTypes.sessionClaimAcquired,
  EventTypes.sessionBusyEntered,
  EventTypes.sessionBusyLeft,
  EventTypes.sessionClaimReleased,
  EventTypes.sessionEnd,
  EventTypes.sessionFork,
  EventTypes.messageStart,
  EventTypes.stepLlmDelta,
  EventTypes.partUpdated,
  EventTypes.messageEnd,
  EventTypes.toolCall,
  EventTypes.toolResult,
  EventTypes.approvalRequest,
  EventTypes.approvalDecision,
  EventTypes.receiptIssued,
  EventTypes.effectDecisionMade,
  EventTypes.effectLeaseIssued,
  EventTypes.effectSettled,
  EventTypes.effectUnknown,
  EventTypes.effectReconciled,
  EventTypes.agentSpawned,
  EventTypes.agentCompleted,
  EventTypes.agentMessageSent,
  EventTypes.todoUpdated,
  EventTypes.skillInvoked,
  EventTypes.skillInstalled,
  EventTypes.usageRecorded,
  EventTypes.memoryRetained,
  EventTypes.memoryRecalled,
  EventTypes.memoryExpired,
  EventTypes.sessionCheckpointCreated,
  EventTypes.policyRevisionChanged,
  EventTypes.providerAccountRotated,
  EventTypes.learnProposalCreated,
  EventTypes.learnEvalCompleted,
  EventTypes.learnTrajectoryRecorded,
  EventTypes.goalUpdated,
  EventTypes.sessionMoved,
  EventTypes.sessionInstructionsUpdated,
  EventTypes.error,
  COMPACTION_EVENT,
  "hook.decision",
  "hook.failure",
  PENDING_TODOS_EVENT,
  UNVERIFIED_COMPLETION_EVENT,
  "rewind.plan",
  "rewind.apply",
  "rewind.conversation",
  "plan.apply",
] as const;

/** Reserved in contracts but not emitted yet (docs/33 §6.3). */
export const RESERVED_UNEMITTED_EVENT_TYPES: readonly string[] = [EventTypes.messageDelta];

/* ------------------------- local analytics catalogue ---------------------- */

/**
 * I-4: the LOCAL-ONLY analytics event catalogue (`analytics.ndjson`).
 *
 * These are privacy-bounded observation names, NOT kernel log types and NOT the
 * canonical `hz.*` facts above. A row is written to a file under workspace
 * state and never sent anywhere — `analytics-log.ts` opens no socket. The
 * names describe *what happened* (session/batch/eval boundaries, a CLI flag, a
 * guard/config fact); the field allowlist below carries only scalar counts and
 * stable ids, never code, chat text, API keys or secret paths.
 */
export const LOCAL_ANALYTICS_EVENTS = [
  "session.start",
  "session.end",
  "cli.flag",
  "batch.start",
  "batch.row",
  "batch.end",
  "eval.completed",
  "provider.usage",
  "config.invalid",
  "guard.decision",
] as const;

export type LocalAnalyticsEvent = (typeof LOCAL_ANALYTICS_EVENTS)[number];

/**
 * The only optional fields an analytics row may carry, with their primitive
 * shape. `analytics-log.ts` copies a field into a row ONLY when it appears here
 * AND its value matches the declared shape; anything else (including a string
 * that looks like a key or a path) is silently dropped. Counts/costs are
 * integers, terminal/errorCode are closed-vocabulary-ish short tokens, and
 * `flag` is an observability flag name — never argv or a secret.
 */
export const LOCAL_ANALYTICS_FIELDS = {
  sessionId: "string",
  provider: "string",
  model: "string",
  kernelMode: "string",
  flag: "string",
  terminal: "string",
  errorCode: "string",
  durationMs: "number",
  toolCount: "number",
  stepCount: "number",
  batchSize: "number",
  batchDone: "number",
  batchFailed: "number",
  costMicroUsd: "number",
} as const;

export type LocalAnalyticsField = keyof typeof LOCAL_ANALYTICS_FIELDS;

/**
 * The 44 canonical `hz.*` names from docs/_conventions.md §6 (RC-1, RC-10).
 * Order matches the conventions list.
 */
export const HZ_CANONICAL_EVENTS: readonly string[] = [
  "hz.session.created",
  "hz.session.prompt.admitted",
  "hz.session.claim.acquired",
  "hz.session.claim.released",
  "hz.session.busy.entered",
  "hz.session.busy.left",
  "hz.step.started",
  "hz.step.llm.requested",
  "hz.step.llm.delta",
  "hz.step.llm.completed",
  "hz.step.tool.requested",
  "hz.step.tool.completed",
  "hz.part.created",
  "hz.part.updated",
  "hz.plan.updated",
  "hz.todo.updated",
  "hz.goal.updated",
  "hz.effect.decision.made",
  "hz.effect.lease.issued",
  "hz.effect.settled",
  "hz.effect.unknown",
  "hz.effect.reconciled",
  "hz.session.compacted",
  "hz.session.checkpoint.created",
  "hz.session.rewound",
  "hz.session.forked",
  "hz.session.moved",
  "hz.agent.spawned",
  "hz.agent.completed",
  "hz.agent.message.sent",
  "hz.memory.retained",
  "hz.memory.recalled",
  "hz.memory.expired",
  "hz.skill.invoked",
  "hz.skill.installed",
  "hz.learn.trajectory.recorded",
  "hz.learn.proposal.created",
  "hz.learn.eval.completed",
  "hz.permission.asked",
  "hz.permission.answered",
  "hz.policy.revision.changed",
  "hz.provider.account.rotated",
  "hz.error.raised",
  "hz.usage.recorded",
] as const;

export type ShippedToHzRelation =
  | "equivalent"
  | "subset"
  | "superset_ui"
  | "unmapped_shipped"
  | "unimplemented_hz";

export interface ShippedToHzMapEntry {
  shipped: string;
  hz: readonly string[];
  relation: ShippedToHzRelation;
  note: string;
}

/**
 * RC-18 mapping: each shipped runtime log type → the canonical hz.* fact(s) it
 * approximates today. Empty `hz` means the shipped type is an honest extension
 * not yet promoted into the closed 44 (hooks / pending-todos / unverified).
 */
export const SHIPPED_TO_HZ_MAP: readonly ShippedToHzMapEntry[] = [
  { shipped: EventTypes.sessionStart, hz: ["hz.session.created"], relation: "subset", note: "session.start omits claim/busy events" },
  { shipped: EventTypes.sessionPromptAdmitted, hz: ["hz.session.prompt.admitted"], relation: "equivalent", note: "literal canonical event emitted after durable FIFO begin; audit append required before provider dispatch" },
  {
    shipped: EventTypes.sessionClaimAcquired,
    hz: ["hz.session.claim.acquired"],
    relation: "equivalent",
    note: "turn claim after FIFO begin; claimId=admissionId (440 reduced — not crash-surviving write-ahead store)",
  },
  { shipped: EventTypes.sessionBusyEntered, hz: ["hz.session.busy.entered"], relation: "equivalent", note: "turn busy bracket after claim.acquired (439)" },
  { shipped: EventTypes.sessionBusyLeft, hz: ["hz.session.busy.left"], relation: "equivalent", note: "turn busy bracket after runTurn settles (439)" },
  {
    shipped: EventTypes.sessionClaimReleased,
    hz: ["hz.session.claim.released"],
    relation: "equivalent",
    note: "turn claim release after busy.left; claimId=admissionId (440 reduced)",
  },
  { shipped: EventTypes.sessionEnd, hz: ["hz.session.busy.left"], relation: "subset", note: "legacy lifecycle end; literal busy.left also per turn" },
  { shipped: EventTypes.sessionFork, hz: ["hz.session.forked"], relation: "equivalent", note: "first event of forked child stream" },
  { shipped: EventTypes.messageStart, hz: ["hz.step.started", "hz.step.llm.requested"], relation: "subset", note: "folds step+llm request; no separate part stream" },
  {
    shipped: EventTypes.stepLlmDelta,
    hz: ["hz.step.llm.delta"],
    relation: "equivalent",
    note: "one coalesced durable row per assistant step with text chunks (445); not per-token fan-out",
  },
  {
    shipped: EventTypes.partUpdated,
    hz: ["hz.part.updated"],
    relation: "equivalent",
    note: "one coalesced append row per assistant text step (446); pairs with llm.delta; not ≤4/s live projector",
  },
  { shipped: EventTypes.messageEnd, hz: ["hz.step.llm.completed", "hz.part.created"], relation: "subset", note: "assistant/user turn close; literal part.updated on text stream (446)" },
  { shipped: EventTypes.toolCall, hz: ["hz.step.tool.requested"], relation: "equivalent", note: "model tool call admitted" },
  { shipped: EventTypes.toolResult, hz: ["hz.step.tool.completed"], relation: "equivalent", note: "tool finished (status in payload)" },
  { shipped: EventTypes.approvalRequest, hz: ["hz.permission.asked"], relation: "equivalent", note: "literal hz.permission.asked on guard ask path (393)" },
  { shipped: EventTypes.approvalDecision, hz: ["hz.permission.answered"], relation: "equivalent", note: "literal hz.permission.answered on user answer (393)" },
  { shipped: EventTypes.effectDecisionMade, hz: ["hz.effect.decision.made"], relation: "equivalent", note: "guard check + post-ask re-eval on executeTool path (407)" },
  {
    shipped: EventTypes.effectLeaseIssued,
    hz: ["hz.effect.lease.issued"],
    relation: "equivalent",
    note: "grant mintBoundLease + kernel shell-transfer makeLease on executeTool path (444); reduced payload",
  },
  { shipped: EventTypes.receiptIssued, hz: ["hz.effect.settled"], relation: "subset", note: "receipt chain; paired with literal hz.effect.settled after EffectHost reconcile" },
  { shipped: EventTypes.effectSettled, hz: ["hz.effect.settled"], relation: "equivalent", note: "EffectHost reconcile settled after allow/execute/observe+receipt" },
  { shipped: EventTypes.effectUnknown, hz: ["hz.effect.unknown"], relation: "equivalent", note: "EffectHost reconcile unknown (missing phase or receipt)" },
  { shipped: EventTypes.effectReconciled, hz: ["hz.effect.reconciled"], relation: "equivalent", note: "durable ledger attach: prior unknown/open effect now settled from logs" },
  { shipped: EventTypes.error, hz: ["hz.error.raised"], relation: "equivalent", note: "runtime/provider/tool error" },
  { shipped: EventTypes.sessionInstructionsUpdated, hz: [], relation: "unmapped_shipped", note: "content-addressed instruction snapshot is a shipped extension not yet in the closed canonical 44" },
  { shipped: COMPACTION_EVENT, hz: ["hz.session.compacted"], relation: "equivalent", note: "context compaction view" },
  {
    shipped: "hook.decision",
    hz: ["hz.permission.answered"],
    relation: "subset",
    note: "hook allow/deny/observe audit rows; not literal hz.permission.answered emission",
  },
  {
    shipped: "hook.failure",
    hz: ["hz.error.raised"],
    relation: "subset",
    note: "hook script failure audit row; distinct from EventTypes.error provider/tool failures",
  },
  { shipped: PENDING_TODOS_EVENT, hz: ["hz.todo.updated"], relation: "subset", note: "pending-todos rail reminder only; literal hz.todo.updated on todo tool mutate (386)" },
  { shipped: EventTypes.todoUpdated, hz: ["hz.todo.updated"], relation: "equivalent", note: "todo tool add/done/drop" },
  {
    shipped: UNVERIFIED_COMPLETION_EVENT,
    hz: ["hz.effect.unknown"],
    relation: "subset",
    note: "completion-evidence rail; may downgrade terminal to unknown — not EffectHost reconcile",
  },
  { shipped: "rewind.plan", hz: ["hz.session.rewound"], relation: "subset", note: "plan-only rewind preview" },
  { shipped: "rewind.apply", hz: ["hz.session.rewound"], relation: "subset", note: "workspace rewind apply" },
  { shipped: "rewind.conversation", hz: ["hz.session.rewound"], relation: "subset", note: "conversation rewind" },
  { shipped: "plan.apply", hz: ["hz.plan.updated"], relation: "subset", note: "staged plan apply" },
  { shipped: EventTypes.agentSpawned, hz: ["hz.agent.spawned"], relation: "equivalent", note: "parent stream at runNested start; pairs with UI subagent.start" },
  { shipped: EventTypes.agentCompleted, hz: ["hz.agent.completed"], relation: "equivalent", note: "parent stream at runNested end; pairs with UI subagent.end" },
  {
    shipped: EventTypes.agentMessageSent,
    hz: ["hz.agent.message.sent"],
    relation: "subset",
    note: "parent stream instruction (task digest) + result (answer digest) on delegation; no bodyRef/mailbox yet (413)",
  },
  { shipped: EventTypes.skillInvoked, hz: ["hz.skill.invoked"], relation: "equivalent", note: "slash-skill activate on send (399)" },
  {
    shipped: EventTypes.skillInstalled,
    hz: ["hz.skill.installed"],
    relation: "equivalent",
    note: "once-per-runtime discovery of workspace/builtin skills on send (448); not skill_manage registry",
  },
  {
    shipped: EventTypes.usageRecorded,
    hz: ["hz.usage.recorded"],
    relation: "equivalent",
    note: "per-LLM-step provider token usage after chargeTokens (441)",
  },
  {
    shipped: EventTypes.memoryRetained,
    hz: ["hz.memory.retained"],
    relation: "equivalent",
    note: "memory_remember bank write; digest only, no plaintext (442)",
  },
  {
    shipped: EventTypes.memoryRecalled,
    hz: ["hz.memory.recalled"],
    relation: "equivalent",
    note: "memory_search hit count; query digest only (442)",
  },
  {
    shipped: EventTypes.memoryExpired,
    hz: ["hz.memory.expired"],
    relation: "equivalent",
    note: "memory_forget deleted count; no fact bodies (442)",
  },
  {
    shipped: EventTypes.sessionCheckpointCreated,
    hz: ["hz.session.checkpoint.created"],
    relation: "equivalent",
    note: "turn-boundary recordCheckpoint after runTurn (443); label digest only",
  },
  {
    shipped: EventTypes.policyRevisionChanged,
    hz: ["hz.policy.revision.changed"],
    relation: "equivalent",
    note: "policy.json (or override) digest change observed on guard.check (447); reduced revision=digest",
  },
  {
    shipped: EventTypes.providerAccountRotated,
    hz: ["hz.provider.account.rotated"],
    relation: "equivalent",
    note: "OAuth refresh success notifies Runtime via refresh listeners (449); reduced account refs",
  },
  {
    shipped: EventTypes.learnProposalCreated,
    hz: ["hz.learn.proposal.created"],
    relation: "equivalent",
    note: "curate() notify + Runtime session projection (450)",
  },
  {
    shipped: EventTypes.learnEvalCompleted,
    hz: ["hz.learn.eval.completed"],
    relation: "equivalent",
    note: "runEvalSet notify + Runtime session projection (451)",
  },
  {
    shipped: EventTypes.learnTrajectoryRecorded,
    hz: ["hz.learn.trajectory.recorded"],
    relation: "equivalent",
    note: "Runtime.send post-turn reduced trajectory digest (452)",
  },
  {
    shipped: EventTypes.goalUpdated,
    hz: ["hz.goal.updated"],
    relation: "equivalent",
    note: "Runtime.setGoal / /goal slash (453); reduced statement+status",
  },
  {
    shipped: EventTypes.sessionMoved,
    hz: ["hz.session.moved"],
    relation: "equivalent",
    note: "logSessionStart when prior session.start workspace path differs (454)",
  },
] as const;

/** Canonical hz.* names with no shipped runtime emitter yet. */
export function unimplementedHzEvents(): string[] {
  const covered = new Set<string>();
  for (const row of SHIPPED_TO_HZ_MAP) for (const h of row.hz) covered.add(h);
  return HZ_CANONICAL_EVENTS.filter((h) => !covered.has(h));
}

/** Evidence-aware RC-18 counts. The 23 *shipped* names are NOT 23
 * canonical events. A subset mapping is not an actual canonical emitter,
 * and even an equivalent alias is not a literal hz.* log entry. These
 * buckets deliberately cannot be merged into one misleading fraction. */
export interface HzEventCoverageReport {
  canonicalTotal: number;
  shippedTypes: number;
  literalCanonicalEmitted: string[];
  mappedCanonicalNames: string[];
  equivalentCanonicalNames: string[];
  subsetOnlyCanonicalNames: string[];
  unmappedCanonicalNames: string[];
}

export function hzEventCoverageReport(): HzEventCoverageReport {
  const shipped = new Set(SHIPPED_EVENT_CATALOGUE);
  const mapped = new Set<string>();
  const equivalent = new Set<string>();
  for (const row of SHIPPED_TO_HZ_MAP) {
    for (const canonical of row.hz) {
      if (!HZ_CANONICAL_EVENTS.includes(canonical)) {
        throw new Error(`RC-18 mapping names unknown canonical event ${canonical}`);
      }
      mapped.add(canonical);
      if (row.relation === "equivalent") equivalent.add(canonical);
    }
  }
  const literalCanonicalEmitted = HZ_CANONICAL_EVENTS.filter((name) => shipped.has(name));
  const mappedCanonicalNames = HZ_CANONICAL_EVENTS.filter((name) => mapped.has(name));
  return {
    canonicalTotal: HZ_CANONICAL_EVENTS.length,
    shippedTypes: SHIPPED_EVENT_CATALOGUE.length,
    literalCanonicalEmitted,
    mappedCanonicalNames,
    equivalentCanonicalNames: HZ_CANONICAL_EVENTS.filter((name) => equivalent.has(name)),
    subsetOnlyCanonicalNames: mappedCanonicalNames.filter((name) => !equivalent.has(name)),
    unmappedCanonicalNames: HZ_CANONICAL_EVENTS.filter((name) => !mapped.has(name)),
  };
}

/** Lookup helper for tooling / doctor. */
export function hzNamesForShipped(shipped: string): readonly string[] {
  const row = SHIPPED_TO_HZ_MAP.find((r) => r.shipped === shipped);
  return row?.hz ?? [];
}
