/**
 * HorizonCode — frozen interface contracts, v0.1
 *
 * LAW: Both the Rust kernel (kernel/) and the TypeScript runtime (app/src/core)
 * implement the exact hashing / canonicalization / protocol rules defined here.
 * Implementation agents import these types; do not change signatures casually.
 *
 * Canonical JSON rules (used for every hash in the system):
 *  - objects: keys sorted lexicographically by UTF-8 bytes, compact, no whitespace
 *  - arrays: order preserved; numbers/strings/bools/null as native JSON
 *  - undefined is serialized as null (defensive; callers should omit undefined fields)
 *  - numbers are exact for integers; non-integer formatting is not part of the v0.1
 *    interop contract (the Rust kernel notes the same in kernel/src/canon.rs)
 *  - resulting string is UTF-8 encoded, SHA-256 hashed, hex lowercase
 *
 * Event hash input = canonical JSON of ALL envelope fields EXCEPT `hash`
 * (i.e. id, seq, ts, stream, type, actor, payload, prevHash).
 * Receipt hash input = canonical JSON of ALL receipt fields EXCEPT `hash`.
 *
 * NF-073 budget rails: `RunBudget` / `RunExit` are the v0.1 shape of the loop
 * safety rails (docs/24 §B NF-073; docs/28 §3 ruling 15).
 *
 * Provider credentials: `Credential` (Providers section) is the additive v0.1
 * shape for how a provider is authenticated. v1 implements `apiKey` and `none`
 * fully (the existing env/config key resolution feeds `apiKey`; `ollama` is
 * `none`). The `oauth` arm is RESERVED, not yet used by any code path — it is
 * declared now so later additive OAuth work (PKCE loopback + token refresh,
 * following HorizonCode `plugin/provider/chatgpt.ts`) extends an existing contract
 * rather than making a second breaking change to this LAW file.
 *
 * Kernel state layout (under --state-dir; default `<workspace>/.hz/state/kernel`
 * canonical, or `<workspace>/.hzcode/kernel` in a legacy workspace, honoured in
 * place — the rule lives in app/src/core/paths.ts):
 *   events/<stream-sanitized>.jsonl   append-only chained event streams
 *   receipts.jsonl                    append-only chained receipts
 *   policy.json                       optional policy override (see DEFAULT_POLICY)
 * Stream name "session:abc" -> file "session%3Aabc.jsonl" (injective percent-encoding, e.g. ":" -> "%3A"; see kernel/src/eventlog.rs & kernel-receipts.ts).
 *
 * Kernel protocol: NDJSON over stdio. One request per line:
 *   {"id": <number>, "method": "<name>", "params": {..}}   ->
 *   {"id": <number>, "result": {..}}  or  {"id": <number>, "error": {"message": ".."}}
 */

import { createHash, randomUUID } from "node:crypto";

export type ActorKind = "human" | "agent" | "tool" | "system";
export interface ActorRef {
  kind: ActorKind;
  id: string;
}

export interface EventEnvelope<P = unknown> {
  id: string;
  seq: number; // 1-based, monotonic per stream
  ts: string; // ISO-8601 UTC
  stream: string; // e.g. "session:<sessionId>"
  type: string; // dot-namespaced, see EventTypes
  actor: ActorRef;
  payload: P;
  prevHash: string | null;
  hash: string; // hex sha256, canonical rules above
}

/** Caller-provided part of an event; the log assigns seq, prevHash, hash. */
export type EventSeed = Pick<EventEnvelope, "id" | "ts" | "stream" | "type" | "actor" | "payload">;

export const EventTypes = {
  sessionStart: "session.start",
  /** RC-18 literal event on successful per-session FIFO admission (ruling 359). */
  sessionPromptAdmitted: "hz.session.prompt.admitted",
  /** RC-18 literal busy bracket around a turn (ruling 439). */
  sessionBusyEntered: "hz.session.busy.entered",
  sessionBusyLeft: "hz.session.busy.left",
  /** RC-18 literal turn claim bracket (ruling 440; claimId = admissionId reduced). */
  sessionClaimAcquired: "hz.session.claim.acquired",
  sessionClaimReleased: "hz.session.claim.released",
  sessionEnd: "session.end",
  // Additive (session fork): the FIRST event of a forked session's own stream;
  // payload is a SessionForkPayload naming the parent stream and its seq.
  sessionFork: "session.fork",
  messageStart: "message.start",
  messageDelta: "message.delta",
  /** RC-18 literal LLM stream coalesce (ruling 445; one row per step). */
  stepLlmDelta: "hz.step.llm.delta",
  /** RC-18 literal part stream coalesce (ruling 446; pairs with llm.delta). */
  partUpdated: "hz.part.updated",
  messageEnd: "message.end",
  toolCall: "tool.call",
  toolResult: "tool.result",
  /** RC-18 literal permission ask (ruling 393); replaces legacy `approval.request` wire name. */
  approvalRequest: "hz.permission.asked",
  /** RC-18 literal permission answer (ruling 393); replaces legacy `approval.decision`. */
  approvalDecision: "hz.permission.answered",
  receiptIssued: "receipt.issued",
  /** Literal hz.* settle observation (EffectHost; docs/28). */
  /** Guard / policy decision on an effect intent (Wave 0 RC-18 ruling 407). */
  effectDecisionMade: "hz.effect.decision.made",
  /** One-use lease mint (grant-bound or kernel transfer; ruling 444). */
  effectLeaseIssued: "hz.effect.lease.issued",
  effectSettled: "hz.effect.settled",
  effectUnknown: "hz.effect.unknown",
  effectReconciled: "hz.effect.reconciled",
  /** Literal hz.* subagent boundary (parent stream; ruling 385). */
  agentSpawned: "hz.agent.spawned",
  agentCompleted: "hz.agent.completed",
  /** Literal hz.* parent↔child message bus (reduced: digest only; ruling 413). */
  agentMessageSent: "hz.agent.message.sent",
  /** Literal hz.* todo list mutation (todo tool add/done/drop; ruling 386). */
  todoUpdated: "hz.todo.updated",
  /** Literal hz.* slash-skill activation on `Runtime.send` (ruling 399). */
  skillInvoked: "hz.skill.invoked",
  /** Literal hz.* skill discovery/install announcement (ruling 448). */
  skillInstalled: "hz.skill.installed",
  /** Literal hz.* per-step provider usage (ruling 441). */
  usageRecorded: "hz.usage.recorded",
  /** Literal hz.* memory bank write (ruling 442). */
  memoryRetained: "hz.memory.retained",
  /** Literal hz.* memory BM25 recall (ruling 442). */
  memoryRecalled: "hz.memory.recalled",
  /** Literal hz.* memory forget (ruling 442). */
  memoryExpired: "hz.memory.expired",
  /** Literal hz.* turn checkpoint (ruling 443). */
  sessionCheckpointCreated: "hz.session.checkpoint.created",
  /** Literal hz.* policy.json digest change (ruling 447). */
  policyRevisionChanged: "hz.policy.revision.changed",
  /** Literal hz.* OAuth/account credential rotation (ruling 449). */
  providerAccountRotated: "hz.provider.account.rotated",
  /** Literal hz.* curator proposal append (ruling 450). */
  learnProposalCreated: "hz.learn.proposal.created",
  /** Literal hz.* eval set completion (ruling 451). */
  learnEvalCompleted: "hz.learn.eval.completed",
  /** Literal hz.* turn trajectory digest (ruling 452; reduced). */
  learnTrajectoryRecorded: "hz.learn.trajectory.recorded",
  /** Literal hz.* session goal statement (ruling 453; reduced). */
  goalUpdated: "hz.goal.updated",
  /** Literal hz.* workspace relocation for a resumed session (ruling 454). */
  sessionMoved: "hz.session.moved",
  /** Literal hz.* content-addressed instruction section delta (cache-stable prefixes). */
  sessionInstructionsUpdated: "hz.session.instructions.updated",
  error: "error",
} as const;
export type EventType = (typeof EventTypes)[keyof typeof EventTypes] | string;

/* ------------------------------- Guard ------------------------------- */

export type GuardKind = "fs.read" | "fs.write" | "shell.exec" | "net.fetch" | "spawn" | "mcp.invoke" | "sqlite.exec";
export interface GuardAction {
  kind: GuardKind;
  target: string; // path for fs.*, command for shell.exec, url for net.fetch, <serverId>:<toolName> for mcp.invoke
  detail?: Record<string, unknown>;
}
/** G1 / ruling 637 (owner-approved breaking removal of `"allow"`): wire guard decisions are Ask/Deny-only; admission is `"ask"` with a non-empty `leaseId`. */
export type GuardDecisionValue = "ask" | "deny";
/** On-disk policy / allowlist rule intent vocabulary (`policy.json`, `DEFAULT_POLICY`, `allowlist.json`). */
export type PolicyRuleDecision = "allow" | "ask" | "deny";
/** G1 / ruling 637 — Ask/Deny-only projection (identical to `GuardDecisionValue`). */
export type GuardG1Decision = "ask" | "deny";
/** Reduced attribution stamp for approval-path lease/grant mints (not attestation). */
export const HUMAN_APPROVAL_PRINCIPAL = "human" as const;
/** fd-3 parent-control mint attribution — controlling Bun parent, not a human (ruling 720). */
export const PARENT_CONTROL_PRINCIPAL = "parent" as const;
/** Policy/allowlist/egress allow citation — not cryptographic human identity (ruling 1098). */
export const POLICY_ALLOW_PRINCIPAL = "policy" as const;

export interface GuardDecision {
  decision: GuardDecisionValue;
  reason?: string;
  leaseId?: string;
  /**
   * Additive citation attribution (ruling 1098). `policy` when a one-use
   * policy/allowlist/egress allow lease was minted — not human/parent.
   */
  principal?: typeof POLICY_ALLOW_PRINCIPAL | string;
  /** Additive Ask/Deny-only vocabulary (docs/11 G1); omit on legacy clients. */
  g1?: GuardG1Decision;
}

/** H-31 / ruling 636 — optional workspace identity stamped on held leases. */
export interface LeaseWorkspaceBinding {
  root: string;
  device: number;
  inode: number;
}
export interface Lease {
  leaseId: string;
  kind: GuardKind;
  pattern: string; // exact match, or a trailing "*" wildcard prefix (guard.rs rules)
  expiry: string; // ISO-8601
  /**
   * Session or attribution owner at mint. `human:<sessionId>` marks a
   * TUI/runtime approval path mint (reduced — not cryptographic human identity).
   */
  owner?: string;
  /** Present when minted from the human approval path only (additive audit). */
  principal?: typeof HUMAN_APPROVAL_PRINCIPAL | string;
  /** Present when the kernel had a launch-time workspace binding at mint. */
  workspaceBinding?: LeaseWorkspaceBinding;
}

export type PolicyScope = "workspace" | "outside" | "*";
export interface PolicyRule {
  kind: GuardKind | "*";
  scope: PolicyScope;
  decision: PolicyRuleDecision;
}

/**
 * Command allowlist (FEAT-002) — mirrors kernel/src/execpolicy.rs byte-for-byte
 * in semantics. The kernel reads these shapes from <state-dir>/allowlist.json
 * (a bare array, or { rules, networkRules }) and the runtime amends them through
 * "guard.allowlist.amend". shell.exec consults the allowlist BEFORE the policy
 * rules: a matching deny wins (docs/11 R1), a matching allow admits, a non-match
 * or ask falls through to the policy flow unchanged. No GuardDecision wire field
 * was added — the decision still carries only {decision, reason, leaseId?}; the
 * allowlist surfaces through the existing reason string.
 */
export type AllowlistRuleKind = "prefix" | "network";
/** An argv-token pattern: a literal, or a one-of alternation. */
export type AllowlistPatternToken = string | string[];
export interface AllowlistPrefixRule {
  program: string; // the first argv token, keyed
  args?: AllowlistPatternToken[]; // trailing-arg pattern (per-token match)
  decision: PolicyRuleDecision;
  canonicalMatching?: boolean; // default true: Unicode-caseless match
  match?: string[][]; // argv lines that MUST match (validated at load)
  notMatch?: string[][]; // argv lines that MUST NOT match
}
export type AllowlistNetworkProtocol = "http" | "https" | "socks5_tcp" | "socks5_udp";
export interface AllowlistNetworkRule {
  host: string; // normalized: scheme/path/port stripped, no wildcards/whitespace, lowercased
  protocol?: AllowlistNetworkProtocol; // default "https"
  decision: PolicyRuleDecision;
  justification?: string;
}

/**
 * Per-origin egress decision shape (FEAT-003) — mirrors kernel/src/egress.rs
 * byte-for-byte in semantics. The kernel reads these shapes from
 * <state-dir>/egress.json and consults the decider for net.fetch BEFORE the
 * policy rules (the FEAT-002 pattern). Composition, documented so it is
 * unambiguous: an egress policy file that is ABSENT means the decider is not
 * consulted and net.fetch keeps its policy-layer ask (DEFAULT_POLICY below is
 * unchanged — net.fetch=ask). When the file is PRESENT the decider is
 * default-deny (docs/11 N1): a Deny returns deny with its DenySource BEFORE
 * policy, an Allow admits, an Ask or an observe-mode AllowAndRecord falls
 * through to the net.fetch policy flow. No GuardDecision wire field was added —
 * the decision still carries only {decision, reason, leaseId?}; the egress
 * outcome surfaces through the existing reason string (as with FEAT-002).
 *
 * An origin is the (scheme, host, port) triple a rule is keyed on (docs/11 N2).
 */
export interface EgressOrigin {
  scheme: string; // lowercased (e.g. "https")
  host: string; // normalized bare host, lowercased
  port: number; // explicit, defaulted per scheme (443 https, 80 http)
}
/** Where a deny came from (HorizonCode DenySource): a per-host row, or the org denylist. */
export type EgressDenySource = "deny_row" | "web_fetch_denylist";
/** What enforce mode WOULD have done, recorded by observe mode (HorizonCode WouldBe). */
export type EgressWouldBe =
  | { kind: "allowed" }
  | { kind: "denied"; source: EgressDenySource }
  | { kind: "asked" };
/**
 * The four decider outcomes (HorizonCode Decision). `allow_and_record` is observe
 * mode: it ADMITS (never blocks) but records what enforce mode would have done.
 */
export type EgressDecision =
  | { kind: "allow" }
  | { kind: "deny"; source: EgressDenySource }
  | { kind: "ask" }
  | { kind: "allow_and_record"; would: EgressWouldBe };
/** The stable outcome tag that appears in an EgressBlockedRequest.decided. */
export type EgressOutcome = "allow" | "deny" | "ask" | "allow_and_record";
/** The base decision a per-origin egress rule carries (no observe variant). */
export type EgressBaseDecision = "allow" | "deny" | "ask";
/**
 * A per-origin egress rule in <state-dir>/egress.json. A null/absent scheme or
 * port matches any; a present one must match exactly. Rules default to DENY
 * (docs/11 N1): an unmatched origin is denied.
 */
export interface EgressOriginRule {
  host: string; // normalized bare host (as AllowlistNetworkRule.host)
  scheme?: string | null; // exact scheme match, or any when absent
  port?: number | null; // exact port match (0..=65535), or any when absent
  decision: EgressBaseDecision;
}
/**
 * The egress policy document. A bare array is the `rules` list (enforce mode,
 * empty denylist). The object form adds the org web-fetch denylist and the
 * observe-mode flag.
 */
export interface EgressPolicyDoc {
  rules: EgressOriginRule[];
  disallowedWebFetchDomains?: string[]; // org denylist -> DenySource "web_fetch_denylist"
  observe?: boolean; // safe-rollout: record would-be answers without blocking
  blockNonPublicIps?: boolean; // SSRF guard: deny loopback/RFC1918/link-local/metadata/CGNAT/NAT64 -> DenySource "non_public_ip"
}
/**
 * A CONTENT-FREE record of a decided egress request (HorizonCode BlockedRequest).
 * Carries ONLY the routing triple, the call tag, the outcome, and the hold
 * timing — deliberately NO path/headers/body, so a record can never leak a
 * secret-bearing URL query, auth header, or request body. The buffer is bounded
 * to EGRESS_BLOCKED_REQUEST_CAPACITY (256) most-recent records.
 */
export interface EgressBlockedRequest {
  host: string;
  port: number;
  call: string; // command tag / call id (NOT a URL)
  decided: EgressOutcome;
  holdMs: number;
  deadlineUnix: number;
}
/** HorizonCode DEFAULT_MAX_HELD: proxy-wide concurrent-hold ceiling. */
export const EGRESS_DEFAULT_MAX_HELD = 16;
/** HorizonCode DEFAULT_MAX_HELD_PER_CALL: per command-tag concurrent-hold ceiling. */
export const EGRESS_DEFAULT_MAX_HELD_PER_CALL = 8;
/** HorizonCode DEFAULT_HOLD_TIMEOUT (seconds): a held request auto-denies after this. */
export const EGRESS_DEFAULT_HOLD_TIMEOUT_SECS = 600;
/** HorizonCode BLOCKED_REQUEST_CAPACITY: bounded record-buffer size. */
export const EGRESS_BLOCKED_REQUEST_CAPACITY = 256;

/**
 * Fail-closed per-call SandboxMode ladder (FEAT-004) — mirrors
 * kernel/src/sandbox.rs byte-for-byte in semantics. Modeled on dsh's
 * escalation.ts (HorizonCode architecture spec). The kernel reports
 * the enforcement posture of a requested mode against the LIVE host
 * capabilities over the additive "sandbox.report" method and FAILS CLOSED: a
 * mode that requires FS confinement unavailable on the host returns a typed
 * SANDBOX_UNAVAILABLE (HZ_PRECONDITION_FAILED class), NEVER a silent "enforced",
 * NEVER silently unconfined (docs/11 S1/S4). No GuardDecision wire field was
 * added — the decision still carries only {decision, reason, leaseId?}; this
 * contract is the sandbox report shape only. DEFAULT_POLICY is unchanged.
 */
export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";
/**
 * The strictly-WIDER modes a one-shot escalation may target FROM a mode (dsh
 * WIDER_MODES). read-only is the floor (nothing escalates TO it);
 * danger-full-access is the ceiling (nothing is wider).
 */
export const SANDBOX_WIDER_MODES: Record<SandboxMode, SandboxMode[]> = {
  "read-only": ["workspace-write", "danger-full-access"],
  "workspace-write": ["danger-full-access"],
  "danger-full-access": [],
};
/**
 * The schema-enum escalation targets (dsh ESCALATION_TARGETS): the modes a
 * caller may ask to escalate to. read-only is the floor and is deliberately
 * absent — nothing escalates to it.
 */
export const SANDBOX_ESCALATION_TARGETS: SandboxMode[] = ["workspace-write", "danger-full-access"];
/**
 * The model-facing denial marker (dsh sandboxDenialMarker(mode)), byte-for-byte
 * from escalation.ts: `[sandbox: file access denied under ${mode} mode]`.
 */
export function sandboxDenialMarker(mode: SandboxMode): string {
  return `[sandbox: file access denied under ${mode} mode]`;
}
/**
 * The model-facing escalation-hint marker (dsh escalationHintMarker(subject)),
 * byte-for-byte from escalation.ts. The source separates "available" from
 * "retry" with an EM DASH (U+2014) — preserved exactly, as this is model-facing
 * text. Matches kernel/src/sandbox.rs::escalation_hint_marker byte-for-byte.
 */
export function escalationHintMarker(subject: string): string {
  return `[sandbox: escalation available \u2014 retry this exact ${subject} once with sandbox_permissions (the narrowest wider mode that suffices) + justification; the approval prompt asks the user]`;
}
/**
 * The paired escalation arguments that widen a single call (dsh
 * sandbox_permissions + justification). They travel TOGETHER and the
 * justification is non-empty (validateEscalationArgs). sandbox_permissions is a
 * strictly-wider mode per SANDBOX_WIDER_MODES.
 */
export interface SandboxEscalationArgs {
  sandbox_permissions: SandboxMode;
  justification: string; // non-empty
}
/**
 * Per-call enforcement completeness (dsh full|partial). A consumer needing the
 * absolute boundary can reject "partial".
 */
export type EnforcementCompleteness = "full" | "partial";
/**
 * The guarantee level for a single sandbox dimension (docs/11 S2/S3 guarantee
 * vector). Below "enforced" the DimensionReport.residual is non-empty.
 */
export type SandboxGuarantee = "enforced" | "best_effort" | "unsupported";
/**
 * One dimension of the guarantee vector. `residual` is NON-EMPTY whenever the
 * guarantee is below "enforced" (docs/11 S2/S3); `backend` is an explicit
 * mechanism name or "none" (docs/11 S5: no silent fallback).
 */
export interface SandboxDimensionReport {
  dimension: string; // e.g. "filesystem" | "network" | "process" | "resources"
  guarantee: SandboxGuarantee;
  backend: string; // explicit mechanism name or "none"
  residual: string; // non-empty when guarantee !== "enforced"
  /**
   * Whether the HOST offers the mechanism for this dimension (capability
   * detection). Informational only: available NEVER implies "enforced". The
   * kernel applies no OS confinement mechanism today (docs/28 ruling 44).
   */
  available?: boolean;
}
/**
 * What the host OFFERS (detection only, not enforcement). Additive field on
 * both sandbox.report outcomes; mirrors kernel Capabilities::to_json.
 */
export interface SandboxHostCapabilities {
  landlockFs: boolean;
  bwrapPresent: boolean;
  userns: boolean;
  seccomp: boolean;
  rlimits: boolean;
  netns: boolean;
}
/**
 * A per-call enforcement report for a requested mode (status "report"). backend
 * is the primary confinement backend name or "none" (S5). unavailableReason is
 * present when a required mechanism was absent but a partial boundary was
 * tolerated (so completeness is "partial" rather than SANDBOX_UNAVAILABLE).
 * danger-full-access reports NO dimension as "enforced" (S4).
 */
export interface EnforcementReport {
  status: "report";
  mode: SandboxMode;
  completeness: EnforcementCompleteness;
  backend: string;
  dimensions: SandboxDimensionReport[];
  unavailableReason?: string;
  hostCapabilities?: SandboxHostCapabilities;
  /** Cross-platform honesty — informational only; never implies enforcement. */
  platformNotes?: string[];
}
/**
 * The typed SANDBOX_UNAVAILABLE outcome (status "sandbox_unavailable"): a mode
 * requires a dimension the host cannot enforce, so the kernel FAILS CLOSED
 * rather than running unconfined (HZ_PRECONDITION_FAILED class, docs/11 S1/S4).
 */
export interface SandboxUnavailable {
  status: "sandbox_unavailable";
  mode: SandboxMode;
  reason: string; // typed SANDBOX_UNAVAILABLE reason
  hostCapabilities?: SandboxHostCapabilities;
  platformNotes?: string[];
}
/** The sandbox.report outcome: either a report (possibly partial) or unavailable. */
export type EnforcementOutcome = EnforcementReport | SandboxUnavailable;

/**
 * Built-in policy used when <state-dir>/policy.json is absent.
 * Evaluation: deny > lease > ask > allow (docs/11 R1; docs/28 ruling 23).
 * Any matching deny wins; then an unexpired matching lease; then any matching
 * ask rule; then an allow rule; otherwise ask. "workspace" scope = the target
 * path resolves inside the workspace root, through symlinks; anything else is
 * "outside".
 */
export const DEFAULT_POLICY: PolicyRule[] = [
  { kind: "fs.read", scope: "workspace", decision: "allow" },
  { kind: "fs.write", scope: "workspace", decision: "allow" },
  { kind: "fs.read", scope: "outside", decision: "ask" },
  { kind: "fs.write", scope: "outside", decision: "ask" },
  { kind: "shell.exec", scope: "*", decision: "ask" },
  { kind: "net.fetch", scope: "*", decision: "ask" },
  { kind: "spawn", scope: "*", decision: "ask" },
  // docs/09 §4.7: `mcp.invoke` covers every MCP tool call, keyed by
  // `<serverId>:<toolName>`. Connects are admitted as `spawn`.
  { kind: "mcp.invoke", scope: "*", decision: "ask" },
];

/* ------------------------------ Receipts ------------------------------ */

export interface ReceiptInput {
  /** Additive v2 receipt: sidecars are covered by hash; absent = frozen v1. */
  schemaVersion?: 2;
  action: string; // e.g. "tool.execute"
  tool: string; // tool name
  argsDigest: string; // sha256 hex of canonical JSON of args
  resultDigest: string; // sha256 hex of result output
  leaseId?: string;
  /**
   * Additive (EffectHost precursor): sha256 of bytes independently re-read from
   * the workspace after a mutating file tool. Absent when observation is skipped
   * or impossible. Does not replace resultDigest.
   */
  postimageDigest?: string;
  /** Absolute path that was hashed for postimageDigest, when present. */
  postimagePath?: string;
  /**
   * Additive (ruling **964**): resultant directory rows for a reduced `mkdir -p`
   * observation. Absent on every other receipt. Bound into a v2 hash when present.
   * Not proof that each ancestor was newly created.
   */
  postimageRows?: { path: string; digest: string; state: "present" }[];
  /**
   * Additive (EffectHost precursor): correlates this receipt with the in-run
   * allow→execute→observe ledger. Unhashed in historical v1, bound in v2.
   */
  effectId?: string;
  /**
   * Additive (R172): child spawn/subagent effect ids observed for this parent receipt.
   * Unhashed in historical v1; bound into a v2 receipt hash.
   */
  childEffectIds?: string[];
  /**
   * Additive (R172 / ruling **657**): parent receipt id for nested/subagent linkage.
   * Bound into v2 hash when present; mutual-link verify vs parent's childEffectIds.
   */
  parentReceiptId?: string;
  /**
   * Additive (R172): HMAC-SHA256 stamp over `hash` using kernel state
   * `.receipt-issuer.key`. Not in the receipt hash; verifiable by session verify.
   */
  issuerStamp?: string;
}
export interface Receipt extends ReceiptInput {
  id: string;
  seq: number;
  ts: string;
  prevHash: string | null;
  hash: string;
}

/* ------------------------------- Tools ------------------------------- */

/** One presented choice (`ask_user` reduced form of docs/09 structured options). */
export interface AskUserOption {
  label: string;
  description?: string;
  recommended?: boolean;
}

/** Structured user question (ask_user tool / runtime-injected handler). */
export interface AskUserRequest {
  question: string;
  options?: AskUserOption[];
  /** Optional background (≤ 4 KiB in the tool). */
  context?: string;
  /** When the user accepts without picking, or on binary-approve fallback. */
  defaultOption?: string;
  /** Additive: allow selecting multiple options. */
  multiSelect?: boolean;
  /** Additive: timeout in milliseconds before falling back or failing. */
  timeoutMs?: number;
}

export type AskUserHandler = (req: AskUserRequest) => Promise<string>;

export interface ApprovalRequest {
  title: string;
  detail?: string;
  kind: GuardKind | "other";
  /** Advisory guardian line (`· guardian: flag - reason`); additive, never changes the decision. */
  guardian?: string;
  /** EffectHost id for the guarded tool call (docs/28 ruling 254); prompt-only. */
  effectId?: string;
  /** Kernel lease covering the action when known at ask time; prompt-only. */
  leaseId?: string;
  /** Dispatch tool name (e.g. `shell`, `write`); prompt-only linkage to the call card. */
  tool?: string;
  /**
   * Multi-resource projector (internal design spec §8 #6 residual; ruling 563): every
   * concrete resource the admission batch covers. Prompt-only; when absent the
   * card falls back to `detail` as the single resource.
   */
  resources?: string[];
}
export type ApprovalHandler = (req: ApprovalRequest) => Promise<boolean>;

/**
 * A nested delegation run: the `agent` tool asks the runtime to execute `task`
 * in its own child session and return the subagent's final report. The runtime
 * supplies it on the tool context; a tool without one cannot delegate.
 * `profile` (additive, docs/15 §3.6) names a narrowing preset for the child.
 * `opts.workspace` (additive, ruling 728) runs the child against a sibling worktree root.
 */
export type DelegateOptions = { workspace?: string };
export type DelegateRunner = (
  task: string,
  maxSteps?: number,
  profile?: string,
  opts?: DelegateOptions,
) => Promise<ToolResult>;

/**
 * Opt-in post-edit LSP notice for `apply_patch` (POST-EDIT ONLY — the edit is
 * already on disk; this can never reject or block it). The runtime supplies a
 * bound caller that has resolved the LSP config, a per-session diagnostics
 * ledger and the guard hooks; it returns an already-formatted
 * `<lsp-diagnostics>` block, or "" when there is nothing fresh to report.
 * Absent means "no notice" and keeps existing tool output byte-identical.
 */
export type PostEditDiagnosticsNotice = (absPaths: readonly string[]) => Promise<string>;

export interface ToolContext {
  cwd: string;
  workspace: string;
  sessionId: string;
  /** Active permission posture, used by tools that must fail closed under full-auto. */
  permissionMode?: "default" | "plan" | "accept-edits" | "full-auto" | "read-only" | "bypass-permissions";
  signal: AbortSignal;
  guard(action: GuardAction): Promise<GuardDecision>;
  approve(req: ApprovalRequest, action?: GuardAction): Promise<boolean>;
    /** Optional Rust-kernel fast glob RPC when kernelMode === 'trusted'. */
  kernelFastGlob?: (params: { root: string; pattern?: string; maxResults?: number }) => Promise<{ matches: string[]; count: number; truncated: boolean } | undefined>;
  /** Optional Rust-kernel fast grep RPC when kernelMode === 'trusted'. */
  /** Optional Rust-kernel edit-repair ladder RPC when kernelMode === 'trusted'. */
  kernelEditRepair?: (params: { content: string; oldString: string; newString?: string }) => Promise<{ matched: boolean; start?: number; end?: number; replacement?: string; reason?: string } | undefined>;
  kernelFastGrep?: (params: { root: string; query: string; glob?: string; caseSensitive?: boolean; maxResults?: number }) => Promise<{ matches: Array<{ path: string; line: number; text: string }>; count: number; truncated: boolean } | undefined>;
  receipt(rec: ReceiptInput): Promise<Receipt>;
  /**
   * Model context window in tokens, used by the repo-map no-files budget cap
   * (B-2, HorizonCode `max_context_window - padding`). Absent = the shipped default.
   */
  contextWindowTokens?: number;
  /** Present when the runtime supports delegation (the `agent` tool). */
  delegate?: DelegateRunner;
  /** Optional: used to decide hz-sandbox-exec wrapping on shell spawns (docs/33 §5.3). */
  kernel?: SandboxSpawnKernel;
  /**
   * Optional confinement override for a controlled, already-guarded command.
   * `danger-full-access` is used only by the worktree bootstrap: `git worktree
   * add` must create a sibling directory outside the workspace fence. The
   * command is still admitted by the guard and receipted; it is not ambient
   * model authority.
   */
  sandboxMode?: "read-only" | "workspace-write" | "danger-full-access";
  /** Optional opt-in post-edit LSP notice hook (apply_patch). Absent = no notice. */
  postEditDiagnosticsNotice?: PostEditDiagnosticsNotice;
  /** Optional structured user-input path (`ask_user`); absent = approve fallback. */
  askUser?: AskUserHandler;
  /** Optional workspace-scoped session access for `session_search`, `session_read`, and `ctx_inspect`. */
  sessionAccess?: SessionToolAccess;
}

/** Workspace-scoped session summary surfaced to bounded lookback tools. */
export interface SessionToolSummary {
  id: string;
  title: string;
  created: string;
  updated: string;
  messageCount: number;
  snippet?: string;
}

/** Read-only workspace-scoped session access injected into ToolContext by the loop. */
export interface SessionToolAccess {
  getSession(idOrPrefix: string): { session?: SessionToolSummary; ambiguous?: string[] };
  listSessions(limit?: number): SessionToolSummary[];
  searchSessions(query: string, limit?: number): SessionToolSummary[];
  history(sessionId: string): ChatMsg[];
  inWindowMessageCount?(): number;
}

/** Minimal kernel surface for spawn sandbox routing (avoids a contracts → core import). */
export interface SandboxSpawnKernel {
  readonly mode: string;
  sandboxReport(mode: SandboxMode, opts?: { allowPartial?: boolean }): Promise<EnforcementOutcome>;
}

/**
 * D-5 uniform observation contract (HorizonCode implementation mini-swe-agent `environments/local.py`
 * and `docker.py`): every execution backend returns these keys, including on
 * failure, so the agent/prompt layers never branch on transport type.
 * `output` is combined stdout/stderr; `returncode` is -1 when no exit code
 * exists (still running / killed without a status); `exception_info` is "" on
 * a clean execution; `extra` carries typed failure detail.
 */
export interface ObservationV1 {
  output: string;
  returncode: number;
  exception_info: string;
  extra?: Record<string, unknown>;
}

export interface ToolResult {
  ok: boolean;
  output: string;
  error?: string;
  /** D-5: the uniform 4-key observation envelope (shell/exec backends). */
  observation?: ObservationV1;
  /** Child effect ids spawned during this tool (e.g. `agent` / subagent; R172). */
  childEffectIds?: string[];
  /** 3-channel Tool.make: structured machine value for Code Mode / programmatic callers. */
  data?: unknown;
  /** 3-channel Tool.make: bounded/spooled model-facing content channel (defaults to `output`). */
  content?: string;
  /** 3-channel Tool.make: compact UI-only metadata (never injected into model history). */
  metadata?: Record<string, unknown>;
}

/**
 * Tool exposure class (research §1.6, HorizonCode ToolExposure reference). Controls
 * which specs the model sees in the default tool list; it never changes a
 * tool's dispatch resolution (getTool resolves any registered tool by name).
 *
 *  - "direct"         initial spec list — the model sees it from turn one.
 *  - "deferred"       absent from the default specs; discovered at runtime via
 *                     the `tool_search` meta-tool (matched over its searchInfo),
 *                     then visible+callable for the rest of that session.
 *  - "code_mode_only" only exposed inside a nested code-mode child tool list.
 *  - "hidden"         never exposed in any spec list.
 */
export type ToolExposure = "direct" | "deferred" | "code_mode_only" | "hidden";

export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema object
  /**
   * NF-072 batch scheduling class. "shared" (the default when absent) lets
   * concurrent siblings in one batch run together; "exclusive" makes the call
   * its own barrier. Mutating and lifecycle tools are exclusive.
   */
  concurrencyClass?: "shared" | "exclusive";
  /**
   * Exposure class (research §1.6). ADDITIVE and optional: absent === "direct",
   * exactly as an absent `concurrencyClass` === "shared". A tool that sets no
   * exposure keeps today's behavior unchanged — it appears in the default spec
   * list and is callable. Only non-Direct tools (deferred/hidden/code_mode_only)
   * are gated out of the default specs; see tools/index.ts toolSpecs().
   */
  exposure?: ToolExposure;
  /**
   * Discovery surface for Deferred tools (research §1.6). ADDITIVE and optional.
   * `name` and `description` already live on Tool; `keywords` is the extra
   * matching surface the data-driven `tool_search` scores a query against.
   * Only meaningful for exposure === "deferred".
   */
  searchInfo?: { keywords: string[] };
    /** Optional single-source GuardAction builder owned by the tool definition. */
  guardAction?(args: Record<string, unknown>, workspace: string): GuardAction | undefined;
  /** Optional single-source admission hook owned by the tool definition. */
  admit?(args: Record<string, unknown>, workspace: string): { kind: "guard"; action: GuardAction; also?: GuardAction[] } | { kind: "session-state" } | undefined;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

/* ------------------------------ Providers ------------------------------ */

/**
 * ADDITIVE (Track A): structured strict-parse error attached to a tool call
 * whose final accumulated arguments failed strict JSON object parsing.
 */
export interface ToolInputError {
  code: "tool_input_error";
  message: string;
  rawInput: string;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string; // raw JSON string as produced by the model
  /** ADDITIVE (Track A): present when final argument JSON failed strict object parsing. */
  toolInputError?: ToolInputError;
}

/** ADDITIVE multimodal part — string-only callers remain valid on `ChatMsg.content`. */
export type ChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: "low" | "high" | "auto" } }
  | { type: "image"; media_type?: string; base64?: string; path?: string };

export type ChatMsgContent = string | ChatContentPart[];

/** Multimodal content helpers live in `app/src/core/chat-content.ts` (`chatContentText`, `chatContentHasImage`). */

export interface ChatMsg {
  role: "system" | "user" | "assistant" | "tool";
  content: ChatMsgContent;
  toolCallId?: string;
  toolName?: string;
  toolCalls?: ToolCall[];
  /**
   * ADDITIVE (Anthropic extended thinking): accumulated thinking text from a
   * prior signed thinking block, replayed as a `thinking` block when a
   * signature is present. Display-only streams that never captured a signature
   * leave these fields unset and behave exactly as before.
   */
  thinking?: string;
  /** ADDITIVE: signature from Anthropic `signature_delta` for `thinking`. */
  thinkingSignature?: string;
  /** ADDITIVE: opaque data from an Anthropic `redacted_thinking` block. */
  redactedThinking?: string;
}

/** ADDITIVE: signed thinking state captured from a provider stream. */
export interface ThinkingEcho {
  text?: string;
  signature?: string;
  redacted?: string;
}
export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}
export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  /** Provider-reported cache creation tokens (Anthropic / OpenAI prompt cache), when present. */
  cacheCreationInputTokens?: number;
  /** Provider-reported cache read tokens, when present. */
  cacheReadInputTokens?: number;
  /**
   * ADDITIVE (HorizonCode mapUsage): reasoning / thinking tokens inside
   * `outputTokens` (OpenAI `completion_tokens_details.reasoning_tokens`).
   */
  reasoningTokens?: number;
  /**
   * ADDITIVE (HorizonCode mapUsage): `inputTokens` minus cache-read and
   * cache-write tokens — the non-overlapping billable input breakdown.
   */
  nonCachedInputTokens?: number;
  /**
   * ADDITIVE (HorizonCode mapUsage): provider-reported total tokens when present,
   * otherwise `inputTokens + outputTokens`.
   */
  totalTokens?: number;
  /**
   * ADDITIVE (HorizonCode mapUsage): cache-write tokens on OpenAI-compatible hosts
   * that report them (`cache_write_tokens` / `cache_created_input_tokens`).
   */
  cacheWriteInputTokens?: number;
}

/**
 * Stable provider failure taxonomy (additive; internal design spec §8 #12, HorizonCode +
 * HorizonCode convergence). Route retry and compaction on `code`, not message text.
 */
export type ProviderFailureCode =
  | "NO_ADAPTER"
  | "MISSING_CREDENTIAL"
  | "INVALID_CREDENTIAL"
  | "AUTH"
  | "RATE_LIMIT"
  | "OVERLOADED"
  | "TRANSIENT"
  | "CONTEXT_WINDOW_EXCEEDED"
  | "QUOTA"
  | "ACCOUNT_QUOTA"
  | "EMPTY_RESPONSE"
  | "IMAGE_OFFLOAD_REQUIRED"
  | "UNKNOWN";

export type ProviderEvent =
  | { type: "text"; text: string }
  // ADDITIVE (TUI part 3, C3): streamed reasoning (openai-compatible
  // `reasoning_content`, anthropic `thinking_delta`). Display-only: the loop
  // never stores it in history. Providers without reasoning never emit it.
  | { type: "thinking"; text: string }
  | { type: "tool_call"; id: string; name: string; arguments: string; toolInputError?: ToolInputError }
  | { type: "notice"; message: string }
  /** Per-request provider quirk ids (forge T-8; docs/33 §5.10). */
  | { type: "quirks"; applied: string[] }
  | { type: "done"; stopReason: "end" | "tool_use" | "max_tokens" | "abort"; usage?: Usage; thinking?: ThinkingEcho }
  | { type: "error"; message: string; code?: ProviderFailureCode };

/**
 * ADDITIVE (mid-stream live steering): one claim a live-steering
 * provider may take from the turn queue while streaming. `accept` records the
 * text as delivered into the in-flight response; `reject` defers it to the
 * next step boundary. Real Responses WebSocket wire is not required here.
 */
export interface LiveSteerClaim {
  messages: string[];
  accept: () => void;
  reject: () => void;
}

/** ADDITIVE: provider-side pull API for mid-stream steer (LiveSteering). */
export interface LiveSteering {
  wait(signal: AbortSignal): Promise<void>;
  claim(signal: AbortSignal): Promise<LiveSteerClaim | undefined>;
}

/** ADDITIVE (Track A): tool-choice directive for provider requests. */
export type ToolChoice = "auto" | "none" | "required";

export interface ProviderRequest {
  model: string;
  system: string;
  messages: ChatMsg[];
  tools: ToolSpec[];
  /**
   * ADDITIVE (Track A): optional tool-choice directive. Passing `"none"` while
   * keeping `tools` intact disables tool calls without invalidating the
   * provider's prompt-cache prefix.
   */
  toolChoice?: ToolChoice;
  maxTokens?: number;
  /** C-11 reduced: explicit effort only (`reasoning_effort` on OpenAI-compatible hosts). */
  reasoningEffort?: string;
  signal: AbortSignal;
  /**
   * ADDITIVE (C-9): optional live-steering source when the provider opts in via
   * {@link Provider.liveSteering}. Ignored by chat-completions providers.
   */
  liveSteering?: LiveSteering;
}
/**
 * ADDITIVE (plan Task 4): provider-level capability descriptor. Distinct from
 * the model-level catalog capabilities in core/catalog/catalog.ts. Absent =
 * permissive legacy behavior; shared code must not branch on a provider/model id.
 */
export interface ProviderCapabilities {
  streaming: boolean;
  tools: boolean;
  thinking: boolean;
  usage: boolean;
  toolCallIds: boolean;
  partialJson: boolean;
  steer: boolean;
}

export interface Provider {
  name: string;
  stream(req: ProviderRequest): AsyncIterable<ProviderEvent>;
  /**
   * ADDITIVE (C-9): when true, `stream` may claim {@link ProviderRequest.liveSteering}
   * mid-flight (mid-stream live steering). The loop skips hard stream-cut
   * while the buffer can still be claimed live.
   */
  liveSteering?: boolean;
  /** ADDITIVE; absent = permissive legacy behavior (see ProviderCapabilities). */
  capabilities?: ProviderCapabilities;
}

/**
 * How a provider is authenticated (additive v0.1 shape; see the file header).
 * v1 implements `apiKey` and `none`; OAuth is used by the PKCE/device auth
 * flows and token refresh. Optional account identity and pin metadata are
 * additive and remain absent when a provider does not supply stable identity.
 */
export type Credential =
  | { kind: "apiKey"; value: string }
  | { kind: "oauth"; accessToken: string; refreshToken?: string; expiresAt?: string; accountId?: string; credentialPinHash?: string }
  | { kind: "none" };

/* -------------------------- Runtime facade (UI) -------------------------- */

export type KernelMode = "trusted" | "untrusted";

/**
 * The harness's estimate of what the next provider dispatch will carry — the
 * `/context` report. Harness-side numbers only: no provider call decides them.
 */
export interface ContextUsage {
  model: string;
  /** The model's context window in tokens. */
  window: number;
  /** Estimated prompt tokens for the dispatch (whole-prompt estimate, or the
   * newest provider usage anchor plus the locally counted tail). */
  estimatedInput: number;
  /** The output cap fitted to the remaining window for this dispatch. */
  maxOutput: number;
  /** Messages the dispatch carried (the compacted view's length). */
  messages: number;
  /** Token-aware message window used for this dispatch (may differ from default). */
  historyLimit: number;
  /** Fixed message-count default before token-aware adjustment (usually 80). */
  defaultHistoryLimit?: number;
  /** Extra shrink after compaction so the provider view fits the token budget. */
  tokenFitCompaction?: boolean;
  /** Elided summary used LLM semantic compaction (`HZ_LLM_COMPACTION`). */
  llmCompactionActive?: boolean;
}

/** Optional evidence on a finished `tool.card` (see the C1 note on the event). */
export interface ToolCardDetail {
  durationMs?: number;
  output?: string;
  exitCode?: number;
  /** read: lines returned; grep: matching lines; glob: paths listed (notices excluded). */
  count?: number;
}

export type RuntimeEvent =
  | { type: "assistant.delta"; text: string }
  | { type: "assistant.done"; text: string }
  // ADDITIVE (TUI part 3, C3): streamed reasoning for display only. Optional:
  // consumers that do not know it ignore it, and a provider that never streams
  // reasoning never emits it (the UI then shows only its `Thinking…` label).
  | { type: "assistant.thinking"; text: string }
  | {
      type: "tool.card";
      callId: string;
      name: string;
      args: Record<string, unknown>;
      status: "running" | "ok" | "error";
      // ADDITIVE (NF-069): the admitted args are a repaired/coerced form of the
      // model's raw argument bytes (src/core/json-repair.ts). Old consumers ignore it.
      repaired?: true;
      summary?: string;
      // ADDITIVE (TUI part 2, C1): evidence for the finished-card renderer.
      // Present only on a final (ok|error) card: `durationMs` for every tool,
      // `output` (bounded combined stdout/stderr, trailing `exit N` line
      // removed) and `exitCode` for shell tools, `count` for read/grep/glob. Old consumers ignore it.
      detail?: ToolCardDetail;
      // ADDITIVE (docs/28 ruling 250): EffectHost linkage for the ToolCallCard.
      // `effectId` from tool start; `receiptId` / `receiptSeq` after issuance.
      effectId?: string;
      receiptId?: string;
      receiptSeq?: number;
    }
  | { type: "notice"; message: string }
  // ADDITIVE (D-6 / ruling 492 residual): typed user-input prompts. The frame
  // layer used to infer these from `notice` prefixes ("approval:"/"clarify:");
  // a real approval ask now emits `approval`, and a final assistant question
  // emits `clarify`. Both are harness-side facade events (NOT kernel events —
  // the 44-name catalogue is unchanged). The loop ALSO keeps the durable
  // `hz.guard.approval.*` event appends, so this is purely additive: an older
  // consumer ignores these variants and the `session.event` stream is unchanged.
  | {
      type: "approval";
      /** The user-facing question, already rendered (never raw argv/secrets). */
      message: string;
      callId?: string;
      tool?: string;
    }
  | { type: "clarify"; message: string; callId?: string }
  // ADDITIVE (docs/28 ruling 235): EffectHost unknown/reconciled for TUI status.
  // Harness-side facade events only; the kernel catalogue is unchanged.
  | { type: "effect.unknown"; effectId: string; tool: string; receiptId?: string; callId?: string }
  | { type: "effect.reconciled"; effectId: string }
  // ADDITIVE (internal design spec §8 #8 / C-9): mid-turn steer admitted to the transcript.
  // `text` is the raw user body (display); the stored message carries the
  // synthetic envelope. Ignored by consumers that do not render interjections.
  | { type: "interjection.queued"; text: string }
  | { type: "interjection.admitted"; text: string }
  | { type: "error"; message: string; code?: ProviderFailureCode }
  | ({ type: "context.usage" } & ContextUsage)
  // ADDITIVE (F-4): provider-reported token usage for one model turn. A
  // harness-side facade event exactly like `context.usage` above (the closed
  // 44-name KERNEL event catalogue is unchanged). Emitted ONLY when the
  // provider actually reports usage on its `done` event; consumers that do not
  // know it ignore it. This is what the eval executor captures to attribute a
  // USD cost to a case with an explicit source (none / harness-estimate /
  // reported), rather than fabricating $0.
  | { type: "usage"; usage: Usage; provider: string; model: string }
  // ADDITIVE (FEAT-003): the per-turn aggregated file diff. This is a
  // harness-side UI/runtime facade event, exactly like `context.usage` and
  // `turn.done` above -- a computed surface the loop emits for the TUI, NOT a
  // durable kernel event. The kernel event catalogue (docs/_conventions.md §6)
  // is a CLOSED 44-name set and stays unchanged; adding a RuntimeEvent variant
  // does not touch it. One event per model turn that changed >=1 file:
  // `diff` is the aggregated unified diff across every file edited in the turn
  // (one net diff per file), `files` is how many files changed, `truncated` is
  // set when the total line cap clipped the diff.
  | { type: "turn.diff"; turn: number; files: number; diff: string; truncated?: boolean }
  // ADDITIVE (S1 P2): a bounded child-run event wrapped for the parent stream.
  // Like `turn.diff` it is a harness-side facade event, NOT a kernel event
  // (the 44-name catalogue is unchanged). `agentId` is the child session id,
  // `name` the delegating tool, `depth` the nesting level (always 1: a
  // subagent cannot spawn subagents). The runtime forwards only tool.card,
  // notice, error and the child's final assistant.done, truncates text, and
  // caps the number of events per child; the TUI renders them nested under
  // the agent card and the server relays them as ordinary `session.event`s.
  | { type: "subagent.event"; agentId: string; name: string; depth: number; event: RuntimeEvent; profile?: string }
  // ADDITIVE (TUI part 3, C2): explicit subagent boundaries, so a UI does not
  // have to infer them from the `agent` tool card. Harness-side facade events
  // like `subagent.event` (NOT kernel events; the catalogue is unchanged).
  // `subagent.start` carries the delegated task; `subagent.end` the outcome,
  // the child's wall time and how many tool calls it finished. Optional: an
  // older runtime never emits them and the TUI falls back to the tool card.
  | { type: "subagent.start"; agentId: string; name: string; depth: number; task: string; profile?: string }
  | {
      type: "subagent.end";
      agentId: string;
      name: string;
      depth: number;
      status: "completed" | "failed" | "cancelled";
      durationMs: number;
      tools?: number;
      reason?: string;
      profile?: string;
    }
  | { type: "turn.done" };

export interface RuntimeCallbacks {
  onEvent(ev: RuntimeEvent): void;
}

export interface RuntimeOptions {
  workspace: string;
  model?: string;
  continueSession?: boolean;
  /**
   * Resume a SPECIFIC existing session by id (ADDITIVE, server-mode resume-by-id).
   * When set, createRuntime opens exactly that session instead of the
   * most-recently-touched one (`continueSession`); a missing id fails closed.
   * This is what lets `session.list`'s `hz://session/<id>` addressing be honest:
   * any listed session — not just the latest — can be prompted/subscribed.
   * `sessionId` takes precedence over `continueSession` when both are present.
   */
  sessionId?: string;
  /**
   * ADDITIVE (E-4): resume the conversation from a Markdown transcript into the
   * opened session's store. `true` loads the default
   * `<state>/transcripts/<sessionId>.md` (or its legacy pre-audit location); a
   * string is an explicit file path. Absent/`false` = no restore. A missing or
   * unreadable transcript FAILS CLOSED: no messages are seeded and a clear
   * user-facing notice is emitted instead. Continuous write then resumes from
   * the restored cursor, so restored messages are not duplicated.
   */
  restoreFromTranscript?: boolean | string;
  mock?: boolean;
  /** NF-073 run budget overrides (0 or absent per dimension = unlimited). */
  budget?: RunBudget;
  /**
   * Starting permission mode (ADDITIVE, docs/28): default | plan | accept-edits
   * | full-auto | read-only | bypass-permissions. A policy layer above the
   * kernel guard: `full-auto` grants bounded in-workspace autonomy (writes and
   * scoped shell auto-answered), while `bypass-permissions` auto-answers ask
   * prompts broadly; kernel hard-deny rules and guardian enforce remain
   * non-bypassable in every mode. Absent = the user config's `permissionMode`,
   * else `default`.
   */
  permissionMode?: "default" | "plan" | "accept-edits" | "full-auto" | "read-only" | "bypass-permissions";
  /**
   * Explicit dev opt-in (ADDITIVE): when the Rust kernel is absent or its pin
   * check failed, the runtime defaults to READ-ONLY because guard decisions are
   * then made in-process without the OS-level boundary. `true` preserves the
   * historical write-capable fallback; it never makes the kernel trusted and
   * the startup notice still says the kernel is untrusted.
   */
  allowUntrusted?: boolean;
}

export interface Runtime {
  readonly sessionId: string;
  readonly model: string;
  readonly providerName: string;
  readonly kernelMode: KernelMode;
  send(text: string, cb: RuntimeCallbacks): Promise<{ text: string; aborted: boolean; exit?: RunExit }>;
  /** Multipart user prompt on the product path (ruling **731**); absent on narrow mocks. */
  sendMultimodal?(content: ChatMsgContent, cb: RuntimeCallbacks): Promise<{ text: string; aborted: boolean; exit?: RunExit }>;
  /**
   * Mid-turn steer (C-9 reduced): queue user text for the in-flight turn.
   * Returns `accepted: false` when no turn is running.
   */
  interject?(text: string, opts?: { images?: readonly unknown[]; mode?: "steer" | "interrupt" }): {
    accepted: boolean;
    reason?: "idle" | "empty" | "closed";
    imagesRefused?: true;
  };
  /** True while `send()` is in flight for this runtime instance. */
  turnInFlight?(): boolean;
  abort(): void;
  close(): Promise<void>;
}

/* --------------------------- Budgets (NF-073) --------------------------- */

/**
 * Run budget for one run tree (NF-073). Every dimension is checked before a
 * provider dispatch; `0` (or absent) means unlimited — the one convention
 * budgets share everywhere (docs/05 `BudgetV1`: `0` = unlimited-but-audited).
 */
export interface RunBudget {
  /** Provider calls this run tree may make. */
  maxSteps?: number;
  /** Total tokens (input + output) charged across turns; failed turns included. */
  maxTokens?: number;
  /** Wall clock for the whole run tree; never reset, never lifted. */
  maxWallMs?: number;
}

/** The RC-7 terminal vocabulary (docs/_conventions.md RC-7), lowercase. */
export type TerminalState =
  | "succeeded"
  | "failed"
  | "denied"
  | "cancelled"
  | "unknown"
  | "budget_exhausted"
  | "timeout"
  | "interrupted";

/** Why a run stopped; `detail` is machine-readable, never prose. */
export interface RunExit {
  terminal: TerminalState;
  detail?:
    | "turn_end"
    | "aborted"
    | "provider_error"
    | "internal_error"
    | "steps"
    | "tokens"
    | "wall_clock"
    | "format_errors"
    // SAFETY-RAILS: the loop-detection guard's hard stop at >= 5 consecutive
    // identical tool calls (app/src/core/guards/loop-detection.ts). Terminal
    // `failed`, so exitCodeFor's default arm already returns 1 — no change there.
    | "tool_loop"
    // SAFETY-RAILS: identical call step AND identical tool results (action stationarity).
    | "action_stationarity"
    // SAFETY-RAILS: the mistake-tracker stop at the consecutive-mistake limit
    // (app/src/core/guards/mistake-tracker.ts), a SEPARATE axis from the
    // `format_errors` cap. Terminal `failed`, so exitCodeFor returns 1 by default.
    | "consecutive_mistakes"
    // SAFETY-RAILS: the C-10 thinking/stall guard's hard stop
    // (app/src/core/guards/thinking-loop.ts). Terminal `failed`, so
    // exitCodeFor's default arm already returns 1.
    | "thinking_loop"
    // C-10: the empty-response guard's bounded hard stop (empty-response.ts).
    // Terminal `failed`, so exitCodeFor's default arm already returns 1.
    | "empty_response"
    // Backlog C-5: the workspace-wide SpendLedger refused the next provider
    // dispatch because its configured ceiling would be exceeded.
    | "spend"
    // Ruling 583: Guard refused durable spend.json before ledger construction.
    | "spend_ledger_refused"
    | "unverified_completion"
    // Ruling 639: Engineering Brain pre-flight viability gate hard-stop.
    | "engineering_viability"
    // Ruling 640: adversarial critic P0 hard-stop after mutations.
    | "engineering_critic"
    // User explicitly declined a tool approval prompt.
    | "user_declined";
}

/* --------------------------- Kernel protocol --------------------------- */

/** Request/response shapes per method; kernel and TS fallback must match. */
export interface KernelRequestMap {
  "fs.glob": {
    params: { root: string; pattern?: string; maxResults?: number };
    result: { matches: string[]; count: number; truncated: boolean; engine: string };
  };
  "fs.edit_ladder": {
    params: { content: string; oldString: string; newString?: string };
    result: { matched: boolean; start?: number; end?: number; replacement?: string; reason?: string; engine: string };
  };
  "fs.grep": {
    params: { root: string; query: string; glob?: string; caseSensitive?: boolean; maxResults?: number };
    result: { matches: Array<{ path: string; line: number; text: string }>; count: number; filesScanned: number; truncated: boolean; engine: string };
  };
  /** Fast kernel repo map (`kernel/src/fast_repo_map.rs`); parity-gated by ruling **1273**. */
  "repo.map": {
    params: { root: string; maxFiles?: number; maxSymbols?: number };
    result: {
      engine: string;
      fileCount: number;
      symbolCount: number;
      files: Array<{
        path: string;
        rank: number;
        symbols: Array<{ name: string; kind: string; line: number }>;
        imports: string[];
      }>;
    };
  };
  ping: {
    params: Record<string, never>;
    result: {
      version: string;
      /** H-31 workspace identity when product-bound (rulings 623 and 629). */
      workspaceBinding?: { root: string; device: number; inode: number };
      workspaceBindingError?: string;
      /** H-30 detach supervisor epoch when `--socket` serve advanced `hzk.epoch` (ruling 634). */
      supervisorEpoch?: number;
      /** H-30 / CB-6 host-wide lock path + cross-process lock honesty (rulings **703** / **724**). */
      hostSupervisorLease?: {
        path: string;
        unixFlock: boolean;
        windowsFileLock?: boolean;
        crossProcessLock?: boolean;
      };
      /** H-30 detach release-binary seal when `--socket` bind wrote `hzk.binary` (ruling **710**). */
      supervisorBinarySha256?: string;
    };
  };
  /**
   * ADDITIVE (Group G): bounded, content-free loopback diagnostic status.
   * No effect ids, no detail, no egress/sandbox enforcement claim.
   */
  "doctor.statusz": {
    params: Record<string, never>;
    result: {
      ready: boolean;
      version: string;
      uptimeMs: number;
      effectEvents?: number;
      effectUnresolved?: number;
      supervisorEpoch?: number;
    };
  };
  "log.append": { params: { stream: string; event: EventSeed }; result: EventEnvelope };
  "log.read": {
    params: { stream: string; fromSeq?: number; limit?: number };
    result: { events: EventEnvelope[] };
  };
  "log.verify": {
    params: { stream: string };
    result: { ok: boolean; count: number; brokenAt?: number };
  };
  "receipt.issue": { params: ReceiptInput; result: Receipt };
  "receipt.verify": { params: Record<string, never>; result: { ok: boolean; count: number; brokenAt?: number } };
  "guard.check": {
    params: { action: GuardAction; scope?: PolicyScope; leases?: Lease[]; sessionId?: string };
    result: GuardDecision;
  };
  // Ruling 352: approvalProof is an INTERNAL parent-control field. KernelClient
  // injects it only for trusted Rust calls after the private fd3 handshake.
  // User/tool callers must never supply or cache it, and it is not human
  // consent attestation. Standalone unbound legacy kernels may omit it.
  "guard.lease": {
    params: {
      kind: GuardKind;
      pattern: string;
      ttlMs: number;
      sessionId?: string;
      /** Approval-path only: owner becomes `human:<sessionId>` when set to `human`. */
      principal?: typeof HUMAN_APPROVAL_PRINCIPAL;
      approvalProof?: string;
      humanSig?: string;
      humanPubKeyHex?: string;
      humanNonce?: string;
      humanIssuedAt?: number;
      intentDigest?: string;
    };
    result: Lease;
  };
  "guard.grant": {
    params: {
      kind: GuardKind;
      pattern: string;
      ttlMs: number;
      sessionId?: string;
      principal?: typeof HUMAN_APPROVAL_PRINCIPAL;
      approvalProof?: string;
      humanSig?: string;
      humanPubKeyHex?: string;
      humanNonce?: string;
      humanIssuedAt?: number;
      intentDigest?: string;
    };
    result: Lease;
  };
  /** Read-only: active session grant covering an exact action (display hydrate). */
  "guard.grant.query": {
    params: { action: GuardAction; sessionId?: string };
    result: { grant: Lease | null };
  };
  // FEAT-002 (additive): append a rule to the runtime command allowlist at
  // <state-dir>/allowlist.json, file-locked append-dedup; consulted for
  // shell.exec BEFORE the policy rules (an allowlist deny wins, docs/11 R1).
  // kind defaults to "prefix" (a command rule); "network" appends an egress
  // rule. The NDJSON envelope is unchanged. Mirrors kernel/src/protocol.rs
  // "guard.allowlist.amend" byte-for-byte in semantics.
  "guard.allowlist.amend": {
    params: {
      kind?: AllowlistRuleKind;
      rule: AllowlistPrefixRule | AllowlistNetworkRule;
      /** Internal parent-control proof in a product-bound kernel (ruling 352). */
      approvalProof?: string;
    };
    result: { changed: boolean; fingerprint: string };
  };
  // FEAT-004 (additive): report the fail-closed enforcement posture of a
  // requested SandboxMode against the LIVE host capabilities. Validates the
  // optional escalation args (sandbox_permissions + justification travel
  // together, justification non-empty) BEFORE anything, and FAILS CLOSED — a
  // mode that requires FS confinement unavailable on the host yields a typed
  // SANDBOX_UNAVAILABLE outcome, NEVER a silent "enforced". allowPartial lets a
  // tolerant caller receive a completeness="partial" report instead. The NDJSON
  // envelope is unchanged. Mirrors kernel/src/protocol.rs "sandbox.report"
  // byte-for-byte in semantics.
  "sandbox.report": {
    params: {
      mode: SandboxMode;
      sandboxPermissions?: SandboxMode;
      justification?: string;
      allowPartial?: boolean;
    };
    result: EnforcementOutcome;
  };
  /** Kernel-owned R170 precursor: read-only OwnerLog status after cross-process lock. */
  "effect.owner.status": {
    params: Record<string, never>;
    result: {
      blocked: boolean;
      unresolved: number;
      unresolvedIds: string[];
      recoverableIds: string[];
      /** Effects in executing / UNKNOWN — explicit recovery only (**655** / **714**). */
      executedUnknownIds?: string[];
      /** Operator playbook for recover modes; never silent auto-settle (**714**). */
      recoveryPlaybook?: Array<Record<string, unknown>>;
      events: number;
    };
  };
  /** Recover a v2 owner prepare-only crash, with no execution marker.
   * Cannot release v1 prepares, executing/UNKNOWN effects, or settled ids.
   * The original effectId remains permanently reserved against replay. */
  "effect.owner.recover": {
    params: {
      effectId: string;
      /** Default / omitted = prepare-only (**349**). Executed-UNKNOWN paths need attestation (**655** / **714**). */
      mode?: "prepare_only" | "executed_unknown_abandon" | "executed_unknown_observe_settle";
      /** `abandon_unobserved_execution` (**655**) or `independent_postimage_proves_success` (**714**). */
      attestation?: "abandon_unobserved_execution" | "independent_postimage_proves_success";
      /** Replay `effect.execute` params when observe-settling (**714**). */
      sandboxRoot?: string;
      dispatch?: KernelRequestMap["effect.execute"]["params"]["dispatch"];
    };
    result: {
      released?: boolean;
      settled?: boolean;
      observedRecovery?: boolean;
      effectId: string;
      blocked: boolean;
      unresolved: number;
      unresolvedIds: string[];
      recoverableIds: string[];
      /** Effects in executing / UNKNOWN (attested abandon only — ruling **655**). */
      executedUnknownIds?: string[];
      /** True when this recover cleared an executed-UNKNOWN fence (**655**). */
      clearedExecutedUnknown?: boolean;
      ownerReceiptId?: string;
      terminal?: string;
      events: number;
    };
  };
  /** On-demand independently re-read only the latest settled postimage per
   * file path. Historic overwritten state and shell/network effects are
   * explicitly out of scope; legacyUnverifiable remains visible. */
  "effect.owner.postimage.verify": {
    params: Record<string, never>;
    result: {
      ok: boolean;
      checked: number;
      /** Archived shell stdout/stderr streamEvidence blobs independently verified (ruling 542). */
      streamChecked?: number;
      streamFailures?: Array<{ effectId: string; reason: string }>;
      /**
       * Ruling **654**: count of superseded *present* file postimages
       * independently re-observed from OwnerLog CAS (not today's disk).
       */
      historicalOverwriteReplayed?: number;
      legacyUnverifiable: number;
      /** Shell/proc effects with neither file postimages nor archived streamEvidence. */
      unsupportedEffects: number;
      unresolved: number;
      scope: "latest_settled_file_postimage_only";
      /** New kernel-owned file effects only: archived historical bytes are
       * verified without consulting current workspace state. Absent paths are
       * signed evidence facts, NOT reconstructable bytes. Legacy rows without
       * streamEvidence remain unverifiable; shell streams count in `checked`
       * when archived (ruling 542). Superseded present versions are classified
       * in `overwriteReplay` (ruling **654**). */
      history?: {
        ok: boolean;
        checked: number;
        historicalAbsenceFacts: number;
        legacyUnverifiable: number;
        unsupportedEffects: number;
        unresolved: number;
        failures: Array<{ effectId: string; path?: string; reason: string }>;
        overwriteReplay?: {
          ok: boolean;
          checked: number;
          replayed: Array<{
            effectId: string;
            path: string;
            digest: string;
            archivedBytes: number;
            source: "cas";
            superseded: true;
          }>;
          failures: Array<{ effectId: string; path?: string; reason: string }>;
          scope: "superseded_cas_present_postimages_only";
        };
        /** Ruling **709**: named legacy rows without digest/CAS/stream evidence. */
        legacyClassify?: {
          ok: boolean;
          refused: number;
          classification: "legacy_unverifiable";
          scope: string;
          backfillRefusal: { allowed: boolean; reason: string };
          residual: string;
          rows: Array<{
            effectId: string;
            path?: string | null;
            classification: "legacy_unverifiable";
            reason: string;
            ok: boolean;
            backfillRefused: boolean;
            backfillRefusalReason: string;
          }>;
        };
        /** Ruling **698**: superseded signed absence facts (no byte CAS). */
        absenceReplay?: {
          ok: boolean;
          checked: number;
          reconstructed: Array<{
            effectId: string;
            path: string;
            classification: "signed_absence_fact";
            source: "ownerlog";
            superseded: true;
          }>;
          failures: Array<{ effectId: string; path?: string; reason: string }>;
          scope: "superseded_signed_absence_facts_only";
        };
        scope: "archived_kernel_owned_file_postimages_only";
      };
      /** Latest settled absent paths independently reconstructed (ruling **698**). */
      absenceReconstruct?: {
        ok: boolean;
        reconstructed: number;
        paths: Array<{
          effectId: string;
          path: string;
          classification: "explicit_absent";
          source: "independent_probe";
        }>;
        uncertain: Array<{
          effectId: string;
          path: string;
          classification: string;
        }>;
        scope: "latest_settled_absent_paths_only";
      };
      mismatches: Array<{
        effectId: string;
        path: string;
        expectedState: string;
        observedState: string;
        expectedDigest?: string | null;
        observedDigest?: string | null;
        observationStable: boolean;
        absenceClassification?: string;
      }>;
      /** Named legacy unverifiable rows; CAS backfill refused (ruling **709**). */
      legacyClassify?: {
        ok: boolean;
        refused: number;
        classification: "legacy_unverifiable";
        scope: string;
        backfillRefusal: { allowed: boolean; reason: string };
        residual: string;
        rows: Array<{
          effectId: string;
          path?: string | null;
          classification: "legacy_unverifiable";
          reason: string;
          ok: boolean;
          backfillRefused: boolean;
          backfillRefusalReason: string;
        }>;
      };
      /** Bounded childEffectIds OwnerLog observe (P0-2 partial; not full R172). */
      nestedObserve?: {
        ok: boolean;
        visited: number;
        verified: number;
        refused: number;
        maxDepth: number;
        nodeBudgetExceeded?: boolean;
        scope: string;
        residual: string;
        nodes: Array<{
          effectId: string;
          depth?: number;
          classification: string;
          ok: boolean;
          receiptId?: string;
          tool?: string;
          pathsChecked?: number;
          absenceFacts?: number;
          streamChecked?: number;
          reason?: string;
          failures?: Array<{ path: string; expectedState: string; observationStable: boolean }>;
        }>;
      };
    };
  };
  /** Verify owner EventLog plus receipt chain; refusal if either is unreadable. */
  "effect.owner.verify": {
    params: Record<string, never>;
    result: { ok: boolean; events: number; blocked: boolean; unresolved: number; receiptsVerified: number; historicalArchivedChecked?: number; historicalLegacyUnverifiable?: number };
  };
  /** EffectHost settle mirror — phases + receipt facts → settled|unknown. */
  "effect.reconcile": {
    params: {
      phases: Array<"allow" | "execute" | "observe">;
      receiptId?: string;
      receiptSeq?: number;
      /** When `false`, observe evidence disagreed with tool output (**257**, kernel **260**). */
      resultDigestStable?: boolean;
      /** When `true`, expected postimage file was absent at observe (**257**, kernel **260**). */
      postimageMissing?: boolean;
      /** False when independent postimage re-read digests disagree (ruling **279**). */
      postimageObservationStable?: boolean;
    };
    result: { verdict: "settled" | "unknown" };
  };
  /** R170 cross-process reconcile barrier query (`reconcile.gate` RPC). */
  "reconcile.gate": {
    params: Record<string, never>;
    result: {
      blocked: boolean;
      unresolvedCount: number;
      unresolvedIds: string[];
      reason?: string;
    };
  };
  /**
   * Rulings 243, 267/275/277/278, 348 and 539 — direct Rust execution for `pure`,
   * `echo`, contained `fs.read` and sandboxRoot-scoped `fs.write/edit/delete/rename`
   * plus reduced `fs.batch` (exact write-ops only under one OwnerLog lock).
   * Supported mutators enter a default-on, kernel-owned cross-process OwnerLog
   * transaction with independent observation and a kernel-issued receipt.
   * Raw `shell.exec` is limited to fixed output-only binaries until network/FS
   * confinement is proven; unsupported effect kinds fail closed on this RPC.
   * The caller supplies sandboxRoot, which is path scoping, NOT independent
   * authorization. Legacy Bun default writes/edits/shell still exist outside
   * this OwnerLog and universal EffectHost, R170 and P0-4 remain OPEN.
   */
  "effect.execute": {
    params: {
      effectId: string;
      dispatch: { kind: string; spec?: Record<string, unknown> };
      leaseId?: string;
      /** Bound to the human-approved tool session, never trusted as a caller permit. */
      sessionId?: string;
      /** Required for `fs.read` / `fs.write` / `fs.edit` / `fs.delete` / `fs.rename` / `fs.batch` / `shell.exec`; paths/cwd must resolve inside this root only. */
      sandboxRoot?: string;
    };
    result: {
      verdict: "settled" | "unknown";
      effectId: string;
      phases: Array<"allow" | "execute" | "observe">;
      echo?: string;
      /** sha256 hex of file bytes after stable double-read (**267**, **275**, **279**). Omitted when unstable. */
      contentDigest?: string;
      /** Present when postimage double-read disagreed (fail-closed; **279**). */
      postimageObservationStable?: boolean;
      postimageConfirmDigest?: string;
      readPath?: string;
      writePath?: string;
      /** Reduced `fs.batch` absolute paths after each exact write (**539**). */
      writePaths?: string[];
      /** Reduced `fs.batch` per-path content digests aligned with `writePaths` (**539**). */
      contentDigests?: Array<string | null>;
      /** Reduced `fs.batch` op count (**539**). */
      batchOpCount?: number;
      /** Reduced `fs.batch` rename op count (**630**). */
      renameCount?: number;
      /** Reduced `fs.batch` delete op count (**631**). */
      deleteCount?: number;
      /** Kernel `sqlite.exec` DB absolute path after execution (**1392**). */
      sqlitePath?: string;
      /** Total rows changed by a `sqlite.exec` transaction (**1392**). */
      sqliteChangedRows?: number;
      editPath?: string;
      deletePath?: string;
      renameToPath?: string;
      /** Hermetic argv-only exec (**278**); advisory — not netns/Landlock enforced. */
      exitCode?: number;
      /** Captured output, already capped by the kernel; present for `shell.exec`. */
      stdout?: string;
      /** Drained session log text; present for `process.spawn.write` (**1220**) and `shell_session.write` (**1116**) kernel results. */
      output?: string;
      stderr?: string;
      stdoutDigest?: string;
      stderrDigest?: string;
      stdoutConfirmDigest?: string;
      stderrConfirmDigest?: string;
      /**
       * ADDITIVE (ruling 904): true when a genuine second observation of the
       * captured stream was compared (a temp-file re-read), false/absent when
       * only one capture existed. Lets a caller distinguish "verified twice"
       * from "captured once", which the old double-hash could not.
       */
      stdoutDoubleObserved?: boolean;
      stderrDoubleObserved?: boolean;
      /** sha256 hex of canonical kernel-routed tool success output (**327** write/edit; shell streams **314**). */
      resultDigest?: string;
      /** Independent double-hash on result observe payload (**314** shell; **327** write/edit); false → `unknown`. */
      resultDigestStable?: boolean;
      shellCwd?: string;
      stdoutTruncated?: boolean;
      stderrTruncated?: boolean;
      /** Kernel-owned OwnerLog receipt/settlement (only trusted Rust mutation path). */
      ownerReceiptId?: string;
      ownerReceiptSeq?: number;
      ownerResultDigest?: string;
      /** All consumed Guard leases for this direct effect; rename may need two. */
      ownerGuardLeaseIds?: string[];
      ownerGuardLeaseId?: string;
      ownerLogSettled?: boolean;
    };
  };
  /** §5.2 reduced: loopback CONNECT listener (advisory; not shell-net enforced). */
  "egress.connect.listen": {
    params: { action?: "start" | "stop"; port?: number; forward?: boolean; tlsPeek?: boolean };
    result:
      | { url: string; port: number; forward: boolean; tlsPeek?: boolean }
      | { stopped: boolean; port?: number; reason?: string };
  };
  /** A-13: Acknowledge RPC cancellation and record cancelled request IDs. */
  "cancel": {
    params: { requestId?: string | number };
    result: { ok: boolean; cancelled?: string | number };
  };
}

export type KernelMethod = keyof KernelRequestMap;
export const KERNEL_METHODS: KernelMethod[] = [
  "ping",
  "cancel",
  "doctor.statusz",
  "log.append",
  "log.read",
  "log.verify",
  "receipt.issue",
  "receipt.verify",
  "guard.check",
  "guard.lease",
  "guard.grant",
  "guard.grant.query",
  "guard.allowlist.amend",
  "sandbox.report",
  "effect.reconcile",
  "effect.execute",
  "effect.owner.status",
  "effect.owner.verify",
  "effect.owner.recover",
  "effect.owner.postimage.verify",
  "egress.connect.listen",
  "fs.glob",
  "fs.grep",
  "fs.edit_ladder",
  "repo.map",
  "reconcile.gate",
];

/* --------------------------- Server protocol --------------------------- */

/**
 * The server surface (`hzcode serve`) of docs/14 §3.2, in a REDUCED v1 form.
 *
 * ADDITIVE and SEPARATE: these types never touch `KernelRequestMap` /
 * `KERNEL_METHODS` above — that table is the kernel's internal NDJSON protocol
 * and stays frozen. This block is the *client-facing* server protocol: a
 * long-lived leader exposes the agent over NDJSON JSON-RPC (the same framing
 * style the kernel header documents — one request per line, one response line
 * per request, plus `session.event` notifications that carry a `RuntimeEvent`).
 *
 * v1 implements exactly the subset `SERVER_METHODS` names below:
 *   server.hello, session.create, session.list, session.prompt,
 *   session.rewind, session.subscribe, session.fork (fork copies transcript
 *   into a new session), session.interject (mid-turn steer while prompt runs).
 * Every session is opened through `createRuntime`, so attach/resume runs BOTH
 * crash recoveries (repairDanglingToolCalls + recoverInterrupted) before the
 * next turn — the server's rollout-reconstruction seam.
 *
 * DESIGNED extension points NOT in v1 (so this is honestly a reduced surface):
 *   - transports beyond stdio (UDS/named-pipe, TCP loopback, HTTP/SSE/WS) — S32;
 *   - auth (S38) and discovery/registration-file (S34);
 *   - multi-client coordination: roles (S41), per-client cursors/lanes,
 *     driver-lease claim/release (S42–S44);
 *   - the ACP bridge (S89) and the remaining method families of §3.2
 *     (auth/transcript/diff/approval/receipts/artifacts/memory/terminal/…).
 * The single-attach rule (last subscriber for a session wins) is the reduced
 * stand-in for the multi-client coordination above.
 */

/** Protocol revision a client and the server must agree on (docs/14 S3). */
export const HZ_PROTO = 1 as const;

/** One NDJSON JSON-RPC request line: `{id, method, params?}`. */
export interface ServerRequest {
  id: number | string;
  method: string;
  params?: unknown;
}

/**
 * One response line: the request's `id` plus either a result or a typed error.
 * `id` is `null` ONLY for a frame that could not be correlated to a request id
 * (malformed JSON, or a missing/non-scalar `id`) — the JSON-RPC unmatchable id,
 * which can never collide with a real `number | string` correlation id. Added
 * ADDITIVELY: the shape of every *correlated* response (a real request's id +
 * result/error) is unchanged.
 */
export type ServerResponse = { id: number | string | null } & (
  | { result: unknown }
  | { error: { code?: number; message: string } }
);

/**
 * A server-initiated notification (no `id`, never answered). The streamed
 * turn events use method `session.event` with a `RuntimeEvent` payload tagged
 * with the owning `sessionId`.
 */
export interface ServerNotification {
  method: string;
  params: unknown;
}

/** The method name every streamed `RuntimeEvent` notification carries. */
export const SESSION_EVENT_METHOD = "session.event" as const;

/** The reduced v1 server method set (subset of docs/14 §3.2). */
export type ServerMethod =
  | "server.hello"
  | "session.create"
  | "session.list"
  | "session.prompt"
  | "session.rewind"
  | "session.subscribe"
  | "session.fork"
  | "session.interject";

export const SERVER_METHODS: ServerMethod[] = [
  "server.hello",
  "session.create",
  "session.list",
  "session.prompt",
  "session.rewind",
  "session.subscribe",
  "session.fork",
  "session.interject",
];

/**
 * Fork lineage (additive). Recorded on the child session row, returned by
 * `session.fork` and listed by `session.list`/`/sessions`, and carried as the
 * payload of the child stream's first event (`session.fork`). `messageIndex`
 * is the number of parent messages copied (after the boundary-safe cut);
 * `parentStream` + `parentSeq` pin the parent's append-only log at fork time
 * (`parentSeq` 0 = the parent stream had no events).
 */
export interface SessionForkPayload {
  parentSessionId: string;
  parentStream: string;
  parentSeq: number;
  messageIndex: number;
}

/* ------------------------------ Hashing ------------------------------ */

const textEncoder = new TextEncoder();

/**
 * Compare object keys by UTF-8 bytes, exactly as the Rust kernel sorts them.
 *
 * Array.prototype.sort() compares UTF-16 code units: an astral key (U+10000…)
 * begins with a surrogate in 0xD800–0xDBFF and would sort before U+E000–U+FFFF,
 * while byte order places it after. The interop tests pin both orders.
 */
function compareUtf8(a: string, b: string): number {
  const left = textEncoder.encode(a);
  const right = textEncoder.encode(b);
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index += 1) {
    const diff = (left[index] as number) - (right[index] as number);
    if (diff !== 0) return diff;
  }
  return left.length - right.length;
}

export function canonicalJson(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort(compareUtf8);
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(obj[k])).join(",") + "}";
}

export function sha256Hex(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

/** Hash of an envelope with every field except `hash`. */
export function hashEnvelope(ev: Omit<EventEnvelope, "hash">): string {
  return sha256Hex(canonicalJson(ev));
}

/** Hash of a receipt with every field except `hash`. */
export function hashReceipt(r: Omit<Receipt, "hash">): string {
  return sha256Hex(canonicalJson(r));
}

/* ------------------------------ Helpers ------------------------------ */

export function newId(): string {
  return randomUUID();
}
export function nowIso(): string {
  return new Date().toISOString();
}
