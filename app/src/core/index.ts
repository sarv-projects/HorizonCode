/**
 * index.ts — the runtime facade.
 *
 * createRuntime() wires the whole core together: configuration, the session
 * store, the kernel client (Rust when available, the local fallback otherwise)
 * and the provider. The interface layer only sees this object:
 *
 *   const runtime = await createRuntime({ workspace });
 *   await runtime.send("what does this repo do?", { onEvent: renderer.handle });
 *   await runtime.close();
 *
 * Everything the UI needs to draw arrives as RuntimeEvent; core never prints.
 */

import * as path from "node:path";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import type {
  ApprovalHandler,
  ApprovalRequest,
  ChatMsg,
  ChatMsgContent,
  ContextUsage,
  GuardAction,
  GuardKind,
  KernelMode,
  Lease,
  Provider,
  RunBudget,
  Runtime,
  RuntimeCallbacks,
  RuntimeEvent,
  RunExit,
  RuntimeOptions,
  SessionForkPayload,
  ToolContext,
  ToolResult,
} from "../contracts";
import { EventTypes, newId, nowIso } from "../contracts";
import { AdmissionQueue } from "./admission";
import { readStoredOAuthAccessToken } from "./auth/builtin-oauth";
import { resolveAnyProvider, resolveProviderPresetKey } from "./provider-presets";
import {
  acceptInterjection,
  formatInterjection,
  formatStrandedInterjections,
  formatSystemInterruptSteer,
  INTERJECTION_BUFFER_CAP,
  InterjectionBuffer,
  type DrainedInterjection,
} from "./interjection";
import { drainSteering, enqueueSteering, pendingSteeringCount } from "./steering-drain";
import {
  InstructionBlobStore,
  computeInstructionDelta,
  type InstructionSectionInput,
  type InstructionSnapshot,
} from "./instruction-blob";
import { SessionInboxStore } from "./session-inbox";
import { hydrateSavedGrants } from "./saved-allows";
import { durableAutoMergeEnabled, durableTodosEnabled, maybeAutoMergeDurableOnBranchChange } from "./durable-todos";
import { hydrateTodosFromDurable } from "../tools/todo";
import { calibrationFeaturesFromMessages } from "./decision-helper";
import { liveDifficultyJudgeOptIn, resolveThinkingEffortWithLiveJudge } from "./difficulty-live-judge";
import { parseThinkingAutoFlag, resolveThinkingEffort } from "./thinking-effort";
import { augmentConfigWithTrustedWorkspace, defaultConfigPath, loadConfig, readConfigFile, type HzConfig, type McpConfig } from "./config";
import { applySandboxChildNetFromConfig } from "./sandbox-child-net";
import {
  applyEffectHostKernelFromUserConfig,
  applyEffectHostKernelRegulatedRequire,
  applyEffectHostKernelSandboxDefault,
  applyEffectHostKernelTrustedDefault,
  applyEffectHostKernelTrustedRequire,
  applyR170SqliteBarrierFromEffectHostRequire,
  applyR172KeyedFromEffectHostRequire,
  applyNoAmbientFallbackFromEffectHostRequire,
  applyEditRepairFromEffectHostOn,
  applyHumanPrincipalStrictFromEffectHostOn,
  applyHumanCryptoPrincipalFromEffectHostOn,
  applyExtendedKernelRoutesFromEffectHostOn,
  applyMcpListChangedPollFromEffectHostOn,
  applyCodeModeEffectHostFromEffectHostOn,
} from "./effect-host-runtime";
import {
  effectHostKernelMode,
  tryKernelShellRoute,
  tryKernelWriteRoute,
  type KernelMutationRouteOutcome,
} from "./effect-kernel-mutation-route";
import { applyEngineeringBrainFromAutonomy } from "./engineering-viability";
import { applyProductNetnsCapableDefault } from "./sandbox-netns-runtime";
import { kernelEnforcesProcessSandbox } from "./sandbox-spawn";
import {
  parseCheckModelAcceptsSettingsFlag,
  resolveCatalogAcceptsSettings,
} from "./catalog/accepts-settings";
import { catalogModel, catalogWindow, loadCatalog } from "./catalog/catalog";
import { setCostCatalog } from "./usage-cost";
import {
  makeModelsCatalogPollCacheWriteGuard,
  makeModelsCatalogPollNetGuard,
  startModelsCatalogPoll,
  type ModelsPollStop,
} from "./catalog/catalog-poll";
import {
  buildAnthropicCacheKeepalivePing,
  parseAnthropicCacheKeepaliveMaxPings,
  startAnthropicCacheKeepalive,
  type AnthropicCacheKeepaliveStop,
} from "./providers/anthropic-cache-keepalive";
import { egressParkAskEnabled, startEgressParkBridge } from "./egress-park-bridge";
import { createAutomationScheduler, makeAutomationPromptExecutor } from "./automation-scheduler";
import {
  formatCacheablePrefixMeasure,
  measureCacheablePrefix,
} from "./providers/anthropic-cache-measure";
import { clearRequestDumpRouteForTests, setRequestDumpRoute } from "./providers/request-dump";
import { clearSpawnLedgerRouteForTests, setSpawnLedgerRoute } from "./owned-spawn";
import { clearShellBackgroundRouteForTests, setShellBackgroundRoute } from "./shell-auto-background";
import { clearRepoMapCacheRouteForTests, flushRepoMapCacheWrites, setRepoMapCacheRoute } from "../tools/repo-map-cache";
import { clearSymbolGraphRouteForTests, flushSymbolGraphWrites, setSymbolGraphRoute } from "../tools/symbol-graph";
import { clearCochangeCacheRouteForTests, flushCochangeCacheWrites, setCochangeCacheRoute } from "../tools/repo-map-cochanges";
import { clearPathsKernelRouteForTests, flushPathsKernelWrites, setPathsKernelRoute } from "./paths";
import { clearDurableTodosRouteForTests, flushDurableTodosWrites, setDurableTodosRoute } from "./durable-todos";
import { clearSavedAllowsRouteForTests, flushSavedAllowsWrites, setSavedAllowsRoute } from "./saved-allows-sql";
import { clearSessionStoreRouteForTests, flushSessionStoreWrites, setSessionStoreRoute } from "./session";
import { clearModelPrefsRouteForTests, flushModelPreferenceWrites, setModelPrefsRoute } from "../tui/model-preferences";
import { clearSessionPrefsRouteForTests, flushSessionPreferenceWrites, setSessionPrefsRoute } from "../tui/session-preferences";
import { clearMemoryIndexRouteForTests, setMemoryIndexRoute } from "./memory/manifest";
import { clearUserConfigRouteForTests, flushUserConfigWrites, setUserConfigRoute } from "./config";
import { clearTranscriptRouteForTests, flushTranscriptWrites, setTranscriptRoute } from "./markdown-transcript";
import type { EffectRecord } from "./effect-host";
import { KernelClient } from "./kernel";
import {
  BudgetLedger,
  errorMessage,
  getApprovalHandler,
  getAskUserHandler,
  MAX_PROVIDER_CALLS,
  pathInsideWorkspace,
  runTurn,
  scopeFor,
  SESSION_LEASE_TTL_MS,
  setApprovalHandler as setProcessApprovalHandler,
  setAskUserHandler as setProcessAskUserHandler,
  streamFor,
  systemPrompt,
} from "./loop";
import type { EnvironmentInfo } from "./prompt";
import { makeProvider } from "./providers";
// Hooks v1 lifecycle (docs/15 §2.4 H1): the runtime seam emits session.start/
// session.end as OBSERVATION points (H4) alongside the existing event appends.
import { loadHooks, runLifecycleHooks } from "./hooks";
import { ensureWorkspaceHookTrust, formatUntrustedWorkspaceStartupNotice, hooksLoadOptions } from "./trust";
import { SessionStore, type SessionInfo } from "./session";
import { textFromChatContent } from "./chat-content";
import { acquireOwnedSession, claimSessionForRecovery, type SessionOwnerLease } from "./session-owner";
import { reindexSessionSearch, searchSessions as ftsSearchSessions } from "./session-search";
import { onOAuthAccountRotated } from "./auth/refresh";
import {
  onLearnEvalCompleted,
  onLearnProposalCreated,
  notifyLearnTrajectoryRecorded,
} from "./learn-events";
import { appendAnalyticsEvent } from "./analytics-log";
import {
  buildStartupMemoryMap,
  maybeScheduleAutoDream,
  runAutoDream,
  shouldRunAutoDream,
  type AutoDreamGateDecision,
  type AutoDreamHandle,
  type AutoDreamRunOptions,
  type AutoDreamRunResult,
  type AutoDreamScheduleOptions,
  type StartupMemoryMapResult,
} from "./memory/auto-dream";
import { stateRoot, workspaceStateDir } from "./paths";
// G-1: opt-in post-turn review fork (spec builder + runnable, fail-closed runner).
import {
  buildReviewFork,
  detachedReviewForkEnabled,
  maybeRunReviewFork,
  parentPrefixRecord,
  reviewForkEnabled,
  spawnDetachedReviewFork,
} from "./review";
import { admitSpendLedgerWrite, SpendLedger, spendLimitMicroFromEnv } from "./spend-ledger";
import { ownerWorkerSuccessNotice } from "./owner-worker-ancestor-honesty";
import { applyProductGuardG1WireDefault, guardEffectivelyAllows } from "./guard-g1-wire";
import { guardG1WireStartupNotice } from "./guard-g1-wire-honesty";
import { clearSessionPiiVault } from "./pii-vault";
import { runOwnerWorkerForTurn } from "./owner-worker-spawn";
import {
  appendMarkdownTranscriptEvent,
  appendMarkdownTranscriptEventRouted,
  markdownTranscriptCursor,
  markdownTranscriptEnabled,
  markdownTranscriptStreamEnabled,
  markdownTranscriptPath,
  resumeMessagesFromMarkdownTranscript,
  syncMarkdownTranscript,
  syncMarkdownTranscriptGuarded,
} from "./markdown-transcript";
import { readSessionGoal, sessionGoalPath, writeSessionGoal, writeSessionGoalGuarded, type SessionGoalStatus } from "./session-goal";
import {
  activeSkillSection,
  BUILTIN_SKILLS,
  listSkills,
  resolveSkillForMessage,
  skillsPromptSection,
} from "./skills";
import { runNested } from "./subagent";
import { stopAllPreviews } from "../tools/preview";
// Plan mode's staging store and the apply path: /apply runs each staged write
// through the ordinary `write` tool, so an applied plan takes exactly the guard,
// approval and read-before-write route a live write takes (no second writer).
import { discardStaged, stagedChanges as planStagedChanges, type StagedChange } from "./plan";
// The MCP manager (docs/09 §4.7): connect-time spawn admissions happen through
// the session's kernel; its children are reaped by close().
import { startMcpManager, type McpManager } from "./mcp";
import { clearDiscoveredTools, getTool, toolSpecs } from "../tools";
import { noteRead } from "../tools/read-ledger";
import { canonicalJson, sha256Hex } from "./canon";
// Wave-14c rewind: the durable checkpoint store (the TUI's /rewind) sits on the
// change journal; a restore runs through the same `write` tool route /apply
// uses, so a rewind takes exactly the guard, approval, ledger and journal path
// a live write takes (no second writer).
import {
  checkpointByNumber,
  checkpointViews,
  changesSince,
  listCheckpoints,
  recordCheckpointGuarded,
  rewindPlan,
  type CheckpointView,
} from "./checkpoints";
import type { PermissionMode } from "./permission-mode";
import { isPermissionMode, meetPermissionMode, modeAutoApproves, permissionModeError } from "./permission-mode";
import { consumeChangeGuarded, reloadFromDisk } from "../tools/change-journal";
import { receiptHead, type ChainStatus } from "./convo";
import { isRefused, writeAtomic } from "../tools/atomic-write";
import { setThemeMode } from "../tui/style";
import { EffectHost } from "./effect-host";
import { withEffectR170BunMutationFenceSync } from "./effect-r170-bun-mutation-fence";
import { loadEffectLedger, WorkspaceEffectLedger } from "./effect-ledger";
import { collectUnknownEffectRows, type UnknownEffectRow } from "./effect-unknown-list";
import { mirrorEffectReconcileToKernel } from "./effect-kernel-reconcile";
import { reconcileEffectsOnAttach } from "./effect-reconcile-attach";
import { effectHostUiCliMutationRefusal } from "./effect-host-posture";
import {
  applyReconcileBlockSpineDefault,
  effectReconcileBlockLatchView,
  effectReconcileBlockObservePendingRefusal,
  effectReconcileBlockRefusal,
  tryReleaseEffectReconcileBlock,
  type EffectReconcileBlockLatchView,
} from "./effect-reconcile-block";

/** The runtime the TUI drives: the base contract plus the hooks it offers. */
export interface HzRuntime extends Runtime {
  readonly workspace: string;
  /** Live kernel client when this runtime owns one (ruling **1294**). */
  readonly kernelClient?: KernelClient;
  config: HzConfig;
  /** Register (or clear, with a non-function) this instance's approval handler. */
  setApprovalHandler(fn: ApprovalHandler): void;
  /** Register this instance's structured `ask_user` handler (TUI / client). */
  setAskUserHandler(fn: import("../contracts").AskUserHandler): void;
  /** Remember an approval for the rest of the session (the "always" answer). */
  grantLease(kind: GuardKind, pattern: string, ttlMs?: number): Promise<Lease>;
  /** Start a fresh session in this workspace and switch to it. */
  newSession(title?: string): HzRuntime;
  setModel(model: string): string;
  /** Hot-swap the live provider & model in-process after /connect or /auth (zero restart). */
  connectProvider(
    provider: string,
    opts?: { model?: string; envVar?: string; baseUrl?: string; apiKey?: string },
  ): { provider: string; model: string };
  history(): ChatMsg[];
  sessions(): SessionInfo[];
  /**
   * Full-text search over session titles + user prompts (docs/12 F8).
   * Empty query returns the recent list (same as `sessions()`).
   * Hits may carry a `snippet` of the matched user-prompt body.
   */
  searchSessions(query: string, limit?: number): Array<
    SessionInfo & { snippet?: string; messageCount?: number; totalCostUsd?: number }
  >;
  /** The most recent dispatch's context estimate, or undefined before one ran. */
  contextUsage(): ContextUsage | undefined;
  /**
   * Plan mode (the user's toggle): while on, `write`/`edit` calls stage for
   * review and effectful tools (shell, undo, preview, agent, code_mode) are
   * refused; read-only tools are unaffected.
   */
  setPlanMode(on: boolean): void;
  planMode(): boolean;
  /**
   * The named permission mode (permission-mode.ts): `plan` while plan mode is
   * on, else the non-plan mode. Session-only; never written to disk.
   */
  permissionMode(): PermissionMode;
  setPermissionMode(mode: PermissionMode): void;
  /** The session's staged changes, oldest first (plan mode's review surface). */
  stagedChanges(): readonly StagedChange[];
  /** Apply every staged change through the ordinary guard path; summary line. */
  applyPlan(): Promise<string>;
  /** Discard one staged change, or all; returns how many were dropped. */
  discardPlan(rel?: string): number;
  /**
   * Wave-14c rewind: the workspace's checkpoints, newest first and 1-numbered
   * (`/rewind <n>` takes `n`). Optional so a stripped runtime can omit it; the
   * TUI degrades with a typed "not supported" line.
   */
  checkpoints?(): CheckpointView[];
  /**
   * Put back the files the workspace changed after checkpoint `n` (never the
   * checkpoint's own changes; a file that moved on since is refused, not
   * overwritten). Returns the summary line the TUI prints.
   */
  rewindTo?(n: number): Promise<string>;
  /**
   * Session fork (docs/12 S-45): copy this session's transcript (all of it, or
   * the first `at` messages, boundary-safe) into a NEW session with forkedFrom
   * lineage. The parent is untouched and this runtime stays on it; the child's
   * kernel stream starts with a `session.fork` event naming the parent stream
   * and its head seq. Resume the child with `switchSession` or `createRuntime`.
   */
  forkSession?(at?: number): Promise<SessionInfo>;
  /** Move this runtime onto an existing session of this workspace (resume). */
  switchSession?(sessionId: string): HzRuntime;
  /** Delete a session from this workspace's DB + FTS sidecar (switches away if active). */
  deleteSession?(sessionId: string): { deleted: boolean; switchedTo?: string };
  /** T-12: retitle the current session; returns the stored title. */
  renameSession?(title: string): string;
  /** Wave 0: set session goal statement (emits hz.goal.updated). */
  setGoal?(statement: string, status?: "active" | "achieved" | "abandoned" | "blocked"): Promise<string>;
  /** Wave 0: current session goal statement, if any. */
  goalStatement?(): string | undefined;
  /**
   * P0-1 / **993**: refresh kernel-listed MCP tool schemas via oneshot listOnly
   * (no ambient Bun; no live list_changed). Omitting `serverId` refreshes all.
   */
  refreshMcp?(serverId?: string): Promise<number>;
  /** T-12: drop the last reply and return the last user text to send again. */
  retryLast?(): string | undefined;
  /** T-12: the session title (for exports). */
  sessionTitle?(): string;
  /** T-16: run one shell command through the guard, approval and a receipt (hzcode commit). */
  runGuardedShell?(
    command: string,
    opts?: { sandboxMode?: "read-only" | "workspace-write" | "danger-full-access" },
  ): Promise<{ ok: boolean; output: string }>;
  /** T-16: the newest receipt hash, when the chain has one. */
  receiptHead?(): string | undefined;
  /** T-12: the receipt chain status for exports (verify + head hash). */
  receiptChain?(): Promise<ChainStatus>;
  /** Mid-turn steer into the active turn (C-9); no-op when idle. */
  interject(text: string, opts?: { images?: readonly unknown[]; mode?: "steer" | "interrupt" }): {
    accepted: boolean;
    reason?: "idle" | "empty" | "closed";
    imagesRefused?: true;
  };
  turnInFlight(): boolean;
  /** Unreconciled EffectHost rows for the workspace session (docs/28 ruling 264). */
  unknownEffects(): UnknownEffectRow[];
  /** EffectHost row for UNKNOWN inspect (ruling 282). */
  getEffectRecord(effectId: string): EffectRecord | undefined;
  /** In-run EffectHost ids (durable + open). */
  listEffectIds(): string[];
  /** Observe-only reconcile from session logs + receipts (R169 reduced; ruling 282). */
  reconcileUnknownEffectsNow(): Promise<number>;
  /** Drops `HZ_EFFECT_RECONCILE_BLOCK` latch when ledger/probe/unpaired/UNKNOWN are clean (ruling **293**). */
  tryReleaseReconcileBlockIfClean(): boolean;
  /** Active reconcile-block latch for TUI status (ruling **304**). */
  reconcileBlockLatch(): EffectReconcileBlockLatchView;
}

function emit(cb: RuntimeCallbacks, event: RuntimeEvent): void {
  try {
    cb?.onEvent?.(event);
  } catch {
    /* a rendering failure must never break a turn */
  }
}

class HzRuntimeImpl implements HzRuntime {
  readonly workspace: string;
  readonly config: HzConfig;
  private readonly store: SessionStore;
  private readonly kernel: KernelClient;
  private provider: Provider;
  private readonly leases: Lease[] = [];
  private session: SessionInfo;
  private currentModel: string;
  private instanceApproval?: ApprovalHandler;
  private instanceAskUser?: import("../contracts").AskUserHandler;
  private controller?: AbortController;
  private active?: RuntimeCallbacks;
  /** Per-turn mid-turn steer buffer; set for the duration of `runSend`. */
  private turnInterjection?: InterjectionBuffer;
  private readonly queued: string[] = [];
  /** Steer text recovered after abort or undrained buffer; flushed before the next `send()`. */
  private readonly pendingSteeredUserRows: DrainedInterjection[] = [];
  private sendQueue: Promise<unknown> = Promise.resolve();
  private closed = false;
  /** The newest `context.usage` this runtime saw (the `/context` report). */
  private lastContext: ContextUsage | undefined;
  /** NF-073: the resolved budget every turn tree draws from (0 = unlimited). */
  private readonly budget: RunBudget;
  /** Plan mode's per-session toggle (the TUI's /plan); off by default. */
  private planOn = false;
  /** HorizonCode incremental environment deltas: first-turn environment for this runtime. */
  private readonly promptEnvironmentSlot: { current?: EnvironmentInfo; turns?: number } = {};
  /** Content-addressed instruction blob store & last emitted snapshot digest for cache-stable prefixes. */
  private readonly instructionBlobs = new InstructionBlobStore();
  private lastInstructionSnapshot: InstructionSnapshot | null = null;
  /** Durable in-process session inbox tracking queued/steered entries and in-flight tools. */
  private readonly sessionInbox = new SessionInboxStore(":memory:");
  /** The non-plan permission mode (default | accept-edits | read-only). */
  private mode: Exclude<PermissionMode, "plan"> = "default";
  /**
   * True when createRuntime refused an untrusted kernel and forced read-only.
   * Kept on the instance so /mode cannot widen the posture during the session:
   * the trust-boundary decision is made once, at startup.
   */
  private readonly untrustedReadOnly: boolean = false;
  /** The MCP manager this runtime owns, started by createRuntime, stopped by close(). */
  private mcp: McpManager | undefined;
  /** Optional models.dev background poll (`HZ_MODELS_POLL_MS`). */
  private modelsCatalogPollStop?: ModelsPollStop;
  /** Optional Anthropic cache keep-alive stub (`HZ_ANTHROPIC_CACHE_KEEPALIVE_MS`). */
  private anthropicCacheKeepaliveStop?: AnthropicCacheKeepaliveStop;
  /** Optional non-blocking Auto-Dream idle consolidation timer handle. */
  private autoDreamHandle?: AutoDreamHandle;
  /** Optional egress park bridge stop (ruling **1296**, `HZ_EGRESS_PARK_ASK=1`). */
  private egressParkBridgeStop?: () => void;
  /** Optional automation scheduler stop (ruling **1298**, `HZ_AUTOMATION=1`). */
  private automationSchedulerStop?: () => void;
  /** Durable EffectHost ledger (ruling 224); shared across turns for this runtime. */
  private readonly effectHost: EffectHost;
  /**
   * The exclusive cross-process lease for the CURRENT session (session-owner.ts).
   * Acquired before any crash repair; released by close() and on process exit.
   */
  private sessionOwner: SessionOwnerLease;
  /** Skill ids already announced via hz.skill.installed this runtime (448). */
  private readonly skillInstallAnnounced = new Set<string>();
  /** Unsubscribe OAuth rotation → hz.provider.account.rotated (449). */
  private readonly stopOAuthAccountRotated: () => void;
  /** Unsubscribe learn.* projection listeners (450–451). */
  private readonly stopLearnListeners: () => void;
  /** Monotonic per-runtime turn counter for reduced trajectory ids (452). */
  private trajectoryTurn = 0;

  beginModelsCatalogPoll(stop: ModelsPollStop): void {
    this.modelsCatalogPollStop = stop;
  }

  /** Background models.dev poll with kernel `net.fetch` + cache `fs.write` admission. */
  wireDefaultModelsCatalogPoll(): void {
    const home = homedir();
    this.beginModelsCatalogPoll(
      startModelsCatalogPoll({
        home,
        kernel: this.kernel,
        approve: (req) => (this.instanceApproval ?? getApprovalHandler())(req),
        sessionId: this.session.id,
        onNotice: (message) => this.note(message),
        assertNetFetch: makeModelsCatalogPollNetGuard((url) =>
          this.kernel.checkGuard({ kind: "net.fetch", target: url }, undefined, this.leases, this.session.id),
        ),
        // Under-admission (ruling 576): Guard before models-dev cache rewrite.
        assertCacheWrite: makeModelsCatalogPollCacheWriteGuard(
          (target) =>
            this.kernel.checkGuard({ kind: "fs.write", target }, undefined, this.leases, this.session.id),
          home,
        ),
      }),
    );
  }

  beginAnthropicCacheKeepalive(stop: AnthropicCacheKeepaliveStop): void {
    this.anthropicCacheKeepaliveStop = stop;
  }

  beginAutoDreamIdleHook(handle: AutoDreamHandle): void {
    this.autoDreamHandle = handle;
  }

  /** Start the egress park bridge (ruling **1296**); approval via this runtime's handler. */
  beginAutomationScheduler(stop: () => void): void {
    this.automationSchedulerStop = stop;
  }

  beginEgressParkBridge(): void {
    const bridge = startEgressParkBridge({
      stateDir: this.kernel.stateDir,
      approve: (req) => (this.instanceApproval ?? getApprovalHandler())(req),
      onNotice: (message) => this.note(message),
    });
    this.egressParkBridgeStop = () => bridge.stop();
  }

  constructor(args: {
    workspace: string;
    config: HzConfig;
    model: string;
    provider: Provider;
    store: SessionStore;
    session: SessionInfo;
    kernel: KernelClient;
    budget: RunBudget;
    permissionMode?: PermissionMode;
    /** createRuntime forced read-only because the kernel is untrusted. */
    untrustedReadOnly?: boolean;
    effectHost: EffectHost;
    /** The exclusive session lease acquired before any repair or turn. */
    sessionOwner: SessionOwnerLease;
  }) {
    if (args.untrustedReadOnly === true) {
      this.untrustedReadOnly = true;
      this.mode = "read-only";
    } else if (args.permissionMode === "plan") this.planOn = true;
    else if (args.permissionMode !== undefined) this.mode = args.permissionMode;
    this.workspace = args.workspace;
    this.config = args.config;
    this.currentModel = args.model;
    this.provider = args.provider;
    this.store = args.store;
    this.session = args.session;
    this.kernel = args.kernel;
    this.budget = args.budget;
    this.effectHost = args.effectHost;
    this.sessionOwner = args.sessionOwner;
    this.stopOAuthAccountRotated = onOAuthAccountRotated((info) => {
      void this.append(streamFor(this.session.id), EventTypes.providerAccountRotated, {
        sessionId: this.session.id,
        providerId: info.providerId,
        reason: info.reason,
        // Reduced: no raw tokens; account refs are digests of opaque handles.
        fromAccountRef: "oauth:previous",
        toAccountRef: "oauth:refreshed",
      }).catch(() => undefined);
    });
    const stopProposal = onLearnProposalCreated((info) => {
      void this.append(streamFor(this.session.id), EventTypes.learnProposalCreated, {
        sessionId: this.session.id,
        proposalId: info.proposalId,
        kind: info.kind,
        title: info.title,
        status: info.status,
        authorityImpact: "none",
      }).catch(() => undefined);
    });
    const stopEval = onLearnEvalCompleted((info) => {
      void this.append(streamFor(this.session.id), EventTypes.learnEvalCompleted, {
        sessionId: this.session.id,
        evalId: info.evalId,
        caseCount: info.caseCount,
        score: info.passed,
        baseline: info.caseCount,
        gate: info.gate,
      }).catch(() => undefined);
    });
    this.stopLearnListeners = () => {
      stopProposal();
      stopEval();
    };
  }

  /** Set or update the session goal statement (ruling 453). */
  async setGoal(statement: string, status: SessionGoalStatus = "active"): Promise<string> {
    // Under-admission (ruling 573): Guard fs.write on the goals JSON before mutate.
    const target = sessionGoalPath(this.workspace, this.session.id);
    const action: GuardAction = { kind: "fs.write", target };
    let decision;
    try {
      decision = await this.kernel.checkGuard(
        action,
        scopeFor(action, this.workspace),
        this.leases,
        this.session.id,
      );
    } catch (err) {
      throw new Error(
        `goal update refused: the guard could not decide (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    if (decision.decision === "ask" && !guardEffectivelyAllows(decision)) {
      throw new Error(
        "goal update refused: unattended setGoal never self-approves; allow the path in policy",
      );
    }
    if (decision.decision === "deny") {
      const why =
        decision.reason !== undefined && decision.reason !== "" ? decision.reason : "no reason given";
      throw new Error(`goal update refused: denied by policy: ${why}`);
    }
    const goal =
      this.kernel.mode === "trusted"
        ? await writeSessionGoalGuarded(this.kernel, this.workspace, this.session.id, statement, status)
        : writeSessionGoal(this.workspace, this.session.id, statement, status);
    await this.append(streamFor(this.session.id), EventTypes.goalUpdated, {
      sessionId: this.session.id,
      goalId: goal.goalId,
      revision: goal.revision,
      statement: goal.statement,
      status: goal.status,
    });
    return goal.statement;
  }

  /** Current session goal statement, if any. */
  goalStatement(): string | undefined {
    return readSessionGoal(this.workspace, this.session.id)?.statement;
  }

  private async emitEffectReconciled(
    rows: ReturnType<typeof reconcileEffectsOnAttach>,
    sessionId: string,
  ): Promise<void> {
    for (const row of rows) {
      if (!row.reconciled) continue;
      await this.append(streamFor(sessionId), EventTypes.effectReconciled, {
        effectId: row.effectId,
        tool: row.tool,
        callId: row.callId,
        priorVerdict: row.priorVerdict,
        verdict: row.verdict,
        observeOnly: true,
      });
      // A session switch during an awaited kernel RPC must not notify the new
      // session about the old session's attachment reconciliation.
      if (this.session.id === sessionId && this.active) {
        emit(this.active, { type: "effect.reconciled", effectId: row.effectId });
      }
    }
  }

  async attachEffectLedger(): Promise<void> {
    const sessionId = this.session.id;
    const rows = reconcileEffectsOnAttach(this.workspace, sessionId, this.effectHost);
    for (const row of rows) {
      if (row.priorVerdict === row.verdict && !row.reconciled) continue;
      await mirrorEffectReconcileToKernel(this.kernel, this.effectHost.getRecord(row.effectId));
    }
    await this.emitEffectReconciled(rows, sessionId);
    const settled = rows.filter((r) => r.reconciled);
    if (settled.length > 0) {
      this.note(
        `reconciled ${settled.length} effect(s) from the durable ledger after restart ` +
          `(${settled.map((r) => r.effectId).join(", ")})`,
      );
    }
  }

  get sessionId(): string {
    return this.session.id;
  }

  get model(): string {
    return this.currentModel;
  }

  get providerName(): string {
    return this.provider.name;
  }

  /** Live provider instance for the cache-keepalive ping (ruling **1274**). */
  get providerInstance(): Provider {
    return this.provider;
  }

  /** Live kernel client for kernel-routed host commands (ruling **1294**). */
  get kernelClient(): KernelClient {
    return this.kernel;
  }

  get kernelMode(): KernelMode {
    return this.kernel.mode;
  }

  /** A note from the kernel: shown now when a turn is running, else on the next one. */
  note(message: string): void {
    if (this.active) emit(this.active, { type: "notice", message });
    else if (this.queued.length < 32 && !this.queued.includes(message)) this.queued.push(message);
  }

  /** E-4: user-facing wording for the default-on continuous transcript. */
  private transcriptNotice(path: string): string {
    return `markdown transcript: writing to ${path} (default-on; set HZ_MARKDOWN_TRANSCRIPT=0 to disable)`;
  }

  /**
   * Under-admission (ruling 575): Guard `fs.write` on the Markdown transcript
   * path once per session; deny/ask latch refuses all subsequent mirror/sync
   * writes without mutating disk.
   */
  /** @internal product/bootstrap latch — see ruling 575. */
  transcriptWriteAdmit: "unset" | "allow" | "refuse" = "unset";
  /** @internal refuse reason after a failed admit (ruling 575). */
  transcriptWriteRefuseReason = "";

  /** Guard `fs.write` on the Markdown transcript path (ruling 575). */
  async ensureTranscriptWriteAdmitted(): Promise<boolean> {
    if (!markdownTranscriptEnabled()) return false;
    if (this.transcriptWriteAdmit === "allow") return true;
    if (this.transcriptWriteAdmit === "refuse") return false;
    const target = markdownTranscriptPath(this.workspace, this.session.id);
    const action: GuardAction = { kind: "fs.write", target };
    let decision;
    try {
      decision = await this.kernel.checkGuard(
        action,
        scopeFor(action, this.workspace),
        this.leases,
        this.session.id,
      );
    } catch (err) {
      this.transcriptWriteAdmit = "refuse";
      this.transcriptWriteRefuseReason =
        `the guard could not decide (${err instanceof Error ? err.message : String(err)})`;
      return false;
    }
    if (!guardEffectivelyAllows(decision)) {
      this.transcriptWriteAdmit = "refuse";
      this.transcriptWriteRefuseReason =
        decision.decision === "ask"
          ? "unattended transcript write never self-approves; allow the path in policy"
          : `denied by policy: ${decision.reason !== undefined && decision.reason !== "" ? decision.reason : "no reason given"}`;
      return false;
    }
    this.transcriptWriteAdmit = "allow";
    return true;
  }

  /**
   * E-4: mirror newly stored conversation messages into the Markdown transcript
   * as events happen. The in-process cursor is the single source of truth for
   * how many sections are already on disk, so this never duplicates a section
   * written by an earlier append or by the per-turn `syncMarkdownTranscript`
   * safety net. Best-effort: a write failure is a notice, never a failed turn.
   * Requires a prior successful `ensureTranscriptWriteAdmitted` (ruling 575).
   */
  private mirrorTranscript(): void {
    if (!markdownTranscriptEnabled() || !markdownTranscriptStreamEnabled()) return;
    if (this.transcriptWriteAdmit !== "allow") return;
    const total = this.store.messageCount(this.session.id);
    const from = markdownTranscriptCursor(this.workspace, this.session.id, total);
    if (from >= total) return;
    const delta = this.store.historyFrom(this.session.id, from);
    const meta = { title: this.session.title, model: this.currentModel };
    for (const message of delta) {
      // Ruling 1388: trusted registered kernel appends via serialized chain.
      const pending = appendMarkdownTranscriptEventRouted({
        workspace: this.workspace,
        sessionId: this.session.id,
        message,
        meta,
      });
      if (pending !== undefined) {
        void pending.then((r) => {
          if (r.error) this.note(`markdown transcript: ${r.error}`);
          else if (r.created) this.note(this.transcriptNotice(r.path));
        });
        continue;
      }
      const r = appendMarkdownTranscriptEvent({
        workspace: this.workspace,
        sessionId: this.session.id,
        message,
        meta,
      });
      if (r.error) {
        this.note(`markdown transcript: ${r.error}`);
        break;
      }
      if (r.created) this.note(this.transcriptNotice(r.path));
    }
  }

  /** Append recovered steer rows to the transcript before the next model turn. */
  private flushPendingSteeredUserMessages(cb: RuntimeCallbacks): void {
    while (this.pendingSteeredUserRows.length > 0) {
      const row = this.pendingSteeredUserRows.shift();
      if (row === undefined) break;
      try {
        this.store.appendMessage(this.session.id, { role: "user", content: row.modelText });
        emit(cb, { type: "interjection.admitted", text: row.displayText });
      } catch (err) {
        this.note(`could not record a steered user message: ${errorMessage(err)}`);
      }
    }
    try {
      if (this.store.db && pendingSteeringCount(this.store.db, this.session.id) > 0) {
        const durableRows = drainSteering(this.store.db, this.session.id);
        for (const d of durableRows) {
          const modelText =
            d.framing === "interrupt" ? formatSystemInterruptSteer(d.text) : formatInterjection(d.text);
          this.store.appendMessage(this.session.id, { role: "user", content: modelText });
          emit(cb, { type: "interjection.admitted", text: d.text });
        }
      }
    } catch (err) {
      this.note(`could not drain durable steering queue: ${errorMessage(err)}`);
    }
  }

  setApprovalHandler(fn: ApprovalHandler): void {
    this.instanceApproval = typeof fn === "function" ? fn : undefined;
  }

  /** Current approval handler: per-instance override or the global (ruling 1394). */
  approvalHandler(): ApprovalHandler {
    return this.instanceApproval ?? getApprovalHandler();
  }

  setAskUserHandler(fn: import("../contracts").AskUserHandler): void {
    this.instanceAskUser = typeof fn === "function" ? fn : undefined;
  }

  /**
   * Reconcile + EffectHost refuse spine for UI/CLI paths (release **971** / **997**).
   * Call only after a kernel route attempt returned undefined when EffectHost is on.
   */
  private directMutationRefusal(tool: string, args: Record<string, unknown>): string | undefined {
    return (
      effectReconcileBlockRefusal(this.workspace, this.session.id, tool, args, this.effectHost) ??
      effectReconcileBlockObservePendingRefusal(this.workspace, tool, args, this.effectHost) ??
      effectHostUiCliMutationRefusal(tool, args)
    );
  }

  /**
   * P0-1 / ruling **997**: UI/CLI mutations try OwnerLog `effect.execute` first
   * when EffectHost is on; unrouted shapes refuse-final (no ambient Bun).
   */
  private async routeOrRefuseUiMutation(
    tool: "write" | "shell",
    args: Record<string, unknown>,
  ): Promise<
    | { kind: "routed"; outcome: KernelMutationRouteOutcome }
    | { kind: "refused"; reason: string }
    | { kind: "ambient" }
  > {
    const reconcile =
      effectReconcileBlockRefusal(this.workspace, this.session.id, tool, args, this.effectHost) ??
      effectReconcileBlockObservePendingRefusal(this.workspace, tool, args, this.effectHost);
    if (reconcile) return { kind: "refused", reason: reconcile };

    if (effectHostKernelMode() !== "off") {
      const effectId = newId();
      const routed =
        tool === "write"
          ? await tryKernelWriteRoute(this.kernel, this.workspace, this.session.id, effectId, args)
          : await tryKernelShellRoute(this.kernel, this.workspace, effectId, args);
      if (routed) return { kind: "routed", outcome: routed };
      const refusal =
        effectHostUiCliMutationRefusal(tool, args) ??
        `[effect-host-kernel] refused ${tool}: kernel route unavailable; ambient Bun blocked`;
      return { kind: "refused", reason: refusal };
    }
    return { kind: "ambient" };
  }

  /**
   * The "always" answer (ruling 32 / docs/11 L7 reduced form): a session
   * GRANT, not a lease. It allows nothing by itself; the kernel mints a fresh
   * one-use lease for each effect the grant covers (see KernelClient.makeGrant).
   * The name is kept for the TUI contract; the object is still Lease-shaped.
   */
  async grantLease(kind: GuardKind, pattern: string, ttlMs: number = SESSION_LEASE_TTL_MS): Promise<Lease> {
    const target = typeof pattern === "string" && pattern !== "" ? pattern : "*";
    const { mintHumanApprovalGrant } = await import("./human-approval-principal");
    const grant =
      target !== "*" && !target.endsWith("*")
        ? await mintHumanApprovalGrant(this.kernel, kind, target, this.session.id, ttlMs)
        : await this.kernel.makeGrant(kind, target, ttlMs, this.session.id);
    this.leases.push(grant);
    return grant;
  }

  newSession(title = "New chat"): HzRuntime {
    const previous = this.session;
    const next = this.store.createSession(title, { permissionMode: this.permissionMode() });
    const nextOwner = acquireOwnedSession(this.store, next.id);
    const previousOwner = this.sessionOwner;
    this.session = next;
    this.sessionOwner = nextOwner;
    previousOwner.release();
    this.transcriptWriteAdmit = "unset";
    this.transcriptWriteRefuseReason = "";
    this.leases.length = 0;
    void this.logSessionEnd(previous.id);
    void this.logSessionStart();
    void this.attachEffectLedger();
    return this;
  }

  /** send() calls accepted and not yet finished (fork refuses while any). */
  private pendingSends = 0;

  async forkSession(at?: number): Promise<SessionInfo> {
    // A fork taken mid-turn would copy a partial transcript (an assistant
    // message with its tool results still arriving): refuse until the turn ends.
    if (this.active || this.pendingSends > 0) throw new Error("cannot fork while a turn is running; wait for it to finish or cancel it");
    const parentStream = streamFor(this.session.id);
    let parentSeq = 0;
    try {
      const events = await this.kernel.readEvents(parentStream, 1);
      parentSeq = events.reduce((max, ev) => Math.max(max, ev.seq), 0);
    } catch {
      /* an unreadable parent log records seq 0; the fork itself still works */
    }
    const childMode = meetPermissionMode(this.session.permissionMode, this.permissionMode());
    const child = this.store.forkSession(this.session.id, { at, parentSeq, permissionMode: childMode });
    const payload: SessionForkPayload = {
      parentSessionId: this.session.id,
      parentStream,
      parentSeq,
      messageIndex: child.forkedFrom?.messageIndex ?? 0,
    };
    // A fork is a NEW stream whose first event references the parent; the
    // parent's log is never written to (append-only, no rewrite).
    // The store row already carries the lineage, so a failed append leaves a
    // valid fork (resume never reads this event); say so rather than fail.
    try {
      await this.append(streamFor(child.id), EventTypes.sessionFork, payload);
    } catch (err) {
      this.note(`fork recorded in the session store, but the session.fork event was not written: ${errorMessage(err)}`);
    }
    return child;
  }

  switchSession(sessionId: string): HzRuntime {
    const next = this.store.getSession(sessionId);
    if (!next) throw new Error(`no session ${sessionId} in this workspace`);
    const previous = this.session;
    // Same session: this runtime already holds the lease; just re-run the
    // idempotent repair and keep the heartbeat/lease as-is.
    if (next.id === previous.id) {
      this.store.repairDanglingToolCalls(next.id);
      // The heartbeat update also proves the lease is still ours. If the row
      // vanished or its epoch changed, re-acquire (which fails closed if a
      // live process took over in the meantime).
      if (!this.sessionOwner.touch()) {
        this.sessionOwner.release();
        this.sessionOwner = acquireOwnedSession(this.store, next.id);
      }
      this.session = next;
      this.transcriptWriteAdmit = "unset";
      this.transcriptWriteRefuseReason = "";
      if (next.permissionMode !== undefined) this.setPermissionMode(next.permissionMode);
      this.leases.length = 0;
      void this.logSessionEnd(previous.id);
      void this.logSessionStart();
      void this.attachEffectLedger();
      return this;
    }
    // Ownership BEFORE repair: a session another live process is writing must
    // never be repaired or switched to. Throwing here leaves the current
    // session — and its lease — untouched.
    const nextOwner = acquireOwnedSession(this.store, next.id);
    try {
      // Resume runs the same transcript repair createRuntime runs on open.
      this.store.repairDanglingToolCalls(next.id);
    } catch (err) {
      nextOwner.release();
      throw err;
    }
    const previousOwner = this.sessionOwner;
    this.session = next;
    this.sessionOwner = nextOwner;
    previousOwner.release();
    this.transcriptWriteAdmit = "unset";
    this.transcriptWriteRefuseReason = "";
    if (next.permissionMode !== undefined) this.setPermissionMode(next.permissionMode);
    this.leases.length = 0;
    void this.logSessionEnd(previous.id);
    void this.logSessionStart();
    void this.attachEffectLedger();
    return this;
  }

  connectProvider(
    provider: string,
    opts?: { model?: string; envVar?: string; baseUrl?: string; apiKey?: string },
  ): { provider: string; model: string } {
    const raw = provider.trim().toLowerCase();
    const preset = resolveAnyProvider(raw);
    const adapterProvider =
      preset !== undefined
        ? preset.adapter === "openai-compatible"
          ? "openai"
          : preset.adapter
        : raw === "openrouter" || raw === "groq"
          ? "openai"
          : raw;
    const keyEnv =
      opts?.envVar ??
      preset?.envVar ??
      (adapterProvider === "nvidia"
        ? "NVIDIA_API_KEY"
        : adapterProvider === "anthropic"
          ? "ANTHROPIC_API_KEY"
          : adapterProvider === "google"
            ? "GEMINI_API_KEY"
            : "OPENAI_API_KEY");
    const liveKey =
      adapterProvider === "ollama"
        ? undefined
        : opts?.apiKey?.trim() ||
          process.env[keyEnv]?.trim() ||
          (preset ? resolveProviderPresetKey(preset, process.env) : undefined) ||
          readStoredOAuthAccessToken(preset?.id ?? raw);
    const nextModel = (opts?.model ?? preset?.defaultModel ?? this.currentModel).trim() || this.currentModel;
    const baseUrl = opts?.baseUrl ?? preset?.baseUrl ?? this.config.baseUrl;
    const nextCfg: HzConfig = {
      ...this.config,
      provider: adapterProvider as HzConfig["provider"],
      model: nextModel,
      resolved: undefined,
      ...(liveKey ? { apiKey: liveKey } : {}),
      ...(baseUrl ? { baseUrl } : {}),
    };
    this.provider = makeProvider(nextCfg, { kernel: this.kernel });
    Object.assign(this.config, nextCfg);
    this.currentModel = nextModel;
    return { provider: preset?.id ?? adapterProvider, model: nextModel };
  }

  setModel(model: string): string {
    const next = typeof model === "string" ? model.trim() : "";
    if (next === "") throw new Error("a model name is required");
    this.currentModel = next;
    // Daily-driver UX: when switching to `<provider>/<model>` while on `mock`
    // (or a different provider), auto-swap if credentials exist or surface an
    // actionable `/connect <provider>` hint.
    const slash = next.indexOf("/");
    if (slash > 0) {
      const prefix = next.slice(0, slash).toLowerCase();
      const preset = resolveAnyProvider(prefix);
      if (preset && this.config.provider !== preset.id && this.config.provider !== preset.adapter) {
        const liveKey = resolveProviderPresetKey(preset, process.env);
        if (liveKey || preset.keyless) {
          try {
            const swapped = this.connectProvider(preset.id, { model: next, envVar: preset.envVar });
            this.note(`provider → ${swapped.provider} (live hot-swap for ${swapped.model})`);
          } catch (err) {
            this.note(`could not hot-swap provider to ${preset.id}: ${errorMessage(err)}`);
          }
        } else if (this.config.provider === "mock") {
          this.note(
            `provider is currently 'mock'; to run ${next} live, run \`/connect ${preset.id}\` (or set ${preset.envVar} / \`hzcode login ${preset.id}\`)`,
          );
        }
      }
    }
    return next;
  }

  history(): ChatMsg[] {
    return this.store.history(this.session.id);
  }

  renameSession(title: string): string {
    const next = typeof title === "string" ? title.replace(/\s+/g, " ").trim().slice(0, 120) : "";
    if (next === "") throw new Error("a title is required");
    this.store.touchSession(this.session.id, next);
    this.session = { ...this.session, title: next };
    return next;
  }

  sessionTitle(): string {
    return this.session.title;
  }

  retryLast(): string | undefined {
    if (this.active || this.pendingSends > 0) throw new Error("cannot retry while a turn is running");
    const rows = this.store.history(this.session.id);
    let at = -1;
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      if (rows[i].role === "user" && textFromChatContent(rows[i]!.content).trim() !== "") {
        at = i;
        break;
      }
    }
    if (at < 0) return undefined;
    const text = textFromChatContent(rows[at]!.content);
    this.store.truncateMessages(this.session.id, at);
    return text;
  }

  receiptHead(): string | undefined {
    return receiptHead(this.kernel.stateDir);
  }

  async runGuardedShell(
    command: string,
    opts?: { sandboxMode?: "read-only" | "workspace-write" | "danger-full-access" },
  ): Promise<{ ok: boolean; output: string }> {
    const args = { command };
    const routed = await this.routeOrRefuseUiMutation("shell", args);
    if (routed.kind === "refused") return { ok: false, output: routed.reason };
    if (routed.kind === "routed") {
      const result = routed.outcome.result;
      const output = result.ok
        ? result.output
        : `${result.error ?? "failed"}\n${result.output ?? ""}`.trim();
      return { ok: result.ok, output };
    }
    const shell = getTool("shell");
    if (!shell) return { ok: false, output: "the shell tool is not available" };
    const ctx: ToolContext = {
      cwd: this.workspace,
      workspace: this.workspace,
      sessionId: this.session.id,
      signal: new AbortController().signal,
      ...(opts?.sandboxMode !== undefined ? { sandboxMode: opts.sandboxMode } : {}),
      guard: (action: GuardAction) =>
        this.kernel.checkGuard(action, scopeFor(action, this.workspace), this.leases, this.session.id),
      approve: (req: ApprovalRequest) => (this.instanceApproval ?? getApprovalHandler())(req),
      receipt: (rec) => this.kernel.issueReceipt(rec),
    };
    const result = await shell.execute(args, ctx);
    const output = result.ok ? result.output : `${result.error ?? "failed"}\n${result.output ?? ""}`.trim();
    try {
      await this.kernel.issueReceipt({
        action: "tool.execute",
        tool: "shell",
        argsDigest: sha256Hex(canonicalJson(args)),
        resultDigest: sha256Hex(
          typeof result.output === "string"
            ? result.output
            : canonicalJson({
                ok: result.ok,
                output: result.output ?? null,
                error: result.error ?? null,
              }),
        ),
      });
    } catch {
      /* the commit already happened or was refused; a lost receipt is reported by verify */
    }
    return { ok: result.ok, output };
  }

  async receiptChain(): Promise<ChainStatus> {
    const verdict = await this.kernel.verifyReceipts();
    return { ...verdict, head: receiptHead(this.kernel.stateDir) };
  }

  contextUsage(): ContextUsage | undefined {
    return this.lastContext;
  }

  unknownEffects(): UnknownEffectRow[] {
    const { verdicts } = loadEffectLedger(this.workspace);
    return collectUnknownEffectRows(this.effectHost, verdicts);
  }

  getEffectRecord(effectId: string) {
    return this.effectHost.getRecord(effectId);
  }

  listEffectIds(): string[] {
    return this.effectHost.listEffectIds();
  }

  async reconcileUnknownEffectsNow(): Promise<number> {
    const rows = reconcileEffectsOnAttach(this.workspace, this.session.id, this.effectHost);
    for (const row of rows) {
      if (row.priorVerdict === row.verdict && !row.reconciled) continue;
      await mirrorEffectReconcileToKernel(this.kernel, this.effectHost.getRecord(row.effectId));
    }
    await this.emitEffectReconciled(rows, this.session.id);
    const settled = rows.filter((r) => r.reconciled);
    if (settled.length > 0) {
      this.note(
        `/unknown reconcile: settled ${settled.length} effect(s) from logs ` +
          `(${settled.map((r) => r.effectId).join(", ")})`,
      );
    }
    if (tryReleaseEffectReconcileBlock(this.workspace, this.session.id, this.effectHost)) {
      this.note("effect reconcile block cleared (/unknown reconcile)");
    }
    return settled.length;
  }

  tryReleaseReconcileBlockIfClean(): boolean {
    return tryReleaseEffectReconcileBlock(this.workspace, this.session.id, this.effectHost);
  }

  reconcileBlockLatch(): EffectReconcileBlockLatchView {
    return effectReconcileBlockLatchView(this.workspace, this.session.id, this.effectHost);
  }

  setPlanMode(on: boolean): void {
    // An untrusted kernel pins the posture to read-only; plan mode would widen
    // shell capability (read-only commands become runnable), so it is refused.
    if (this.untrustedReadOnly) return;
    this.planOn = on === true;
  }

  planMode(): boolean {
    return this.planOn;
  }

  permissionMode(): PermissionMode {
    return this.planOn ? "plan" : this.mode;
  }

  setPermissionMode(mode: PermissionMode): void {
    if (!isPermissionMode(mode)) throw new Error(permissionModeError(mode));
    // The untrusted-kernel read-only posture cannot be widened mid-session.
    if (this.untrustedReadOnly) {
      this.planOn = false;
      this.mode = "read-only";
      return;
    }
    if (mode === "plan") {
      this.planOn = true;
      return;
    }
    this.planOn = false;
    this.mode = mode;
  }

  stagedChanges(): readonly StagedChange[] {
    return planStagedChanges(this.session.id);
  }

  discardPlan(rel?: string): number {
    return discardStaged(this.session.id, rel);
  }

  /** The workspace's checkpoints, newest first, numbered for `/rewind <n>`. */
  checkpoints(): CheckpointView[] {
    return checkpointViews(listCheckpoints(this.workspace).checkpoints);
  }

  /**
   * Rewind the workspace to checkpoint `n` (the TUI's /rewind <n>). Only the
   * live journal entries recorded AFTER that checkpoint that the checkpoint
   * itself does not cover are put back, newest first; each restore takes the
   * exact route `undo` takes — guard, approval on ask, the journal's
   * stale-check, an atomic write, a consume tombstone — so a file that moved on
   * since the recorded change wrote it is refused and named, never overwritten.
   * The consumed entry is tombstoned on success, so a reload cannot resurrect
   * it and a second rewind of the same checkpoint has nothing left to put back
   * (a rewind is idempotent; it is deliberately not itself journaled, exactly
   * like undo's restore). The plan itself never writes (checkpoints.rewindPlan
   * is pure), so a refusal leaves the workspace exactly as it was.
   */
  async rewindTo(n: number): Promise<string> {
    const load = listCheckpoints(this.workspace);
    const checkpoint = checkpointByNumber(load, n);
    if (checkpoint === undefined) {
      const note = load.corrupt === true ? ` (the checkpoint store is corrupt: ${load.reason ?? "unreadable"})` : "";
      throw new Error(`no checkpoint ${n} in this workspace${note}`);
    }
    const plan = rewindPlan(this.workspace, checkpoint.id);
    if (plan.refusal !== undefined) throw new Error(plan.refusal);
    const restorable = plan.restores.filter((item) => item.restorable);
    // Rewind restores outside runTurn. Refuse the entire file+conversation
    // rewind BEFORE any mutation when a reconcile latch blocks a path;
    // EffectHost-on paths try OwnerLog write first (ruling **997**).
    for (const item of restorable) {
      const latch =
        effectReconcileBlockRefusal(this.workspace, this.session.id, "write", { path: item.rel }, this.effectHost) ??
        effectReconcileBlockObservePendingRefusal(this.workspace, "write", { path: item.rel }, this.effectHost);
      if (latch) return `rewind refused (workspace and transcript unchanged): ${item.rel}: ${latch}`;
    }
    const skippedNote =
      plan.skipped.length > 0
        ? `${plan.skipped.length} change(s) cannot be put back (content not kept, or the change created the file) and were left as they are`
        : "";
    if (restorable.length === 0) {
      // No file to put back, but the conversational rewind still applies: a
      // rewind to a checkpoint with no later file changes must still cut the
      // transcript back to the checkpoint's boundary (FEAT-002). Boundary-safe,
      // same invariant as above.
      const truncation = this.store.truncateMessages(this.session.id, checkpoint.messageIndex);
      const transcriptNote =
        truncation.removed > 0
          ? `removed ${truncation.removed} transcript message(s)` +
            (truncation.adjustedTo !== checkpoint.messageIndex
              ? ` (boundary moved earlier to ${truncation.adjustedTo} to keep a tool-call group whole)`
              : "")
          : "removed no transcript messages";
      const fileNote =
        `no restorable change was recorded after checkpoint ${n}` +
        (skippedNote === "" ? "" : ` \u2014 ${skippedNote}`);
      const summary =
        truncation.removed > 0
          ? `rewound to checkpoint ${n}: ${transcriptNote} \u2014 ${fileNote}`
          : `nothing to rewind to checkpoint ${n}: ${fileNote} \u2014 ${transcriptNote}`;
      await this.append(streamFor(this.session.id), "rewind.plan", {
        checkpoint: checkpoint.id,
        restored: [],
        refused: [],
        skipped: plan.skipped.map((s) => s.rel),
      });
      await this.append(streamFor(this.session.id), "rewind.conversation", {
        checkpoint: checkpoint.id,
        messageIndex: checkpoint.messageIndex,
        removed: truncation.removed,
        adjustedTo: truncation.adjustedTo,
      });
      return summary;
    }
    const ctx: ToolContext = {
      cwd: this.workspace,
      workspace: this.workspace,
      sessionId: this.session.id,
      signal: new AbortController().signal,
      guard: (action: GuardAction) =>
        this.kernel.checkGuard(action, scopeFor(action, this.workspace), this.leases, this.session.id),
      approve: (req: ApprovalRequest) => (this.instanceApproval ?? getApprovalHandler())(req),
      receipt: (rec) => this.kernel.issueReceipt(rec),
    };
    const restored: string[] = [];
    const refused: string[] = [];
    for (const item of restorable) {
      // Re-read the entry fresh: an earlier restore in this loop just tombstoned
      // the journal view the plan was computed from (the plan carries ids, not
      // payloads).
      const entry = reloadFromDisk(this.workspace).entries.find((e) => e.id === item.entryId);
      if (entry === undefined || entry.before === null) {
        refused.push(`${item.rel}: the recorded content is no longer available`);
        continue;
      }
      let current: string | null = null;
      try {
        current = readFileSync(entry.path).toString("utf8");
      } catch {
        current = null;
      }
      if (current === null || sha256Hex(current) !== entry.afterSha256) {
        refused.push(`${item.rel}: changed since the recorded change wrote it \u2014 refusing to overwrite a concurrent edit`);
        continue;
      }
      // Same consent path as the write this reverses (tools/undo.ts).
      const action: GuardAction = { kind: "fs.write", target: entry.path };
      const decision = await ctx.guard(action);
      if (decision.decision === "deny") {
        refused.push(`${item.rel}: denied by policy${decision.reason ? `: ${decision.reason}` : ""}`);
        continue;
      }
      if (decision.decision === "ask" && !guardEffectivelyAllows(decision)) {
        const approved = await ctx.approve(
          { title: `Rewind: restore ${item.rel}`, detail: `reverts the ${entry.tool} recorded after checkpoint ${n}`, kind: "fs.write" },
          action,
        );
        if (!approved) {
          refused.push(`${item.rel}: declined by user`);
          continue;
        }
      }
      if (effectHostKernelMode() !== "off") {
        const kernelRestore = await tryKernelWriteRoute(
          this.kernel,
          this.workspace,
          this.session.id,
          newId(),
          { path: item.rel, content: entry.before },
          { skipJournal: true },
        );
        if (!kernelRestore) {
          refused.push(
            `${item.rel}: ${
              effectHostUiCliMutationRefusal("write", { path: item.rel, content: entry.before }) ??
              "kernel write route unavailable; ambient Bun blocked"
            }`,
          );
          continue;
        }
        if (!kernelRestore.result.ok) {
          refused.push(`${item.rel}: ${kernelRestore.result.error ?? kernelRestore.result.output}`);
          continue;
        }
      } else {
        // Ruling 1059/1062: pin leaf + parent after afterSha256 check for writeAtomic.
        let restoreLeaf: { dev: import("node:fs").Stats["dev"]; ino: import("node:fs").Stats["ino"] };
        let restoreParent: { dev: import("node:fs").Stats["dev"]; ino: import("node:fs").Stats["ino"] } | undefined;
        try {
          const st = lstatSync(entry.path);
          restoreLeaf = { dev: st.dev, ino: st.ino };
          const parent = lstatSync(path.dirname(entry.path));
          restoreParent = { dev: parent.dev, ino: parent.ino };
        } catch (err) {
          refused.push(`${item.rel}: restore target vanished before pin (${errorMessage(err)})`);
          continue;
        }
        const outcome = await writeAtomic(entry.path, entry.before, ctx, undefined, undefined, restoreLeaf, restoreParent);
        if (isRefused(outcome)) {
          refused.push(`${item.rel}: ${outcome.refusal.split("\n")[0]}`);
          continue;
        }
      }
      // The entry is spent: tombstone it so a reload cannot resurrect it and a
      // second rewind of the same checkpoint finds nothing to put back.
      await consumeChangeGuarded(this.session.id, entry);
      // The workspace now holds the restored bytes -- later edits are legitimate.
      noteRead(ctx, entry.path);
      restored.push(item.rel);
      try {
        await this.kernel.issueReceipt({
          action: "tool.execute",
          tool: "rewind",
          argsDigest: sha256Hex(canonicalJson({ checkpoint: checkpoint.id, entryId: entry.id, rel: item.rel })),
          resultDigest: sha256Hex(entry.before),
        });
      } catch (err) {
        this.note(`could not issue a receipt for the rewound write ${item.rel}: ${errorMessage(err)}`);
      }
    }
    // FEAT-002 conversational rewind, ADDITIVE to the file-side restore above
    // (wave-14c shipped the file side only). The checkpoint recorded the
    // session's message count at the boundary; truncate the transcript back to
    // it. `truncateMessages` is boundary-safe: it never leaves a dangling
    // assistant tool_call in the kept prefix (it moves the cut earlier if the
    // naive boundary would split a tool-call group), so the kept history stays
    // provider-replayable. The kernel event log stays append-only — the rewind
    // is recorded below as a NEW forward event, never a log edit.
    const truncation = this.store.truncateMessages(this.session.id, checkpoint.messageIndex);

    const parts: string[] = [
      restored.length > 0
        ? `restored ${restored.length} change(s) from before checkpoint ${n}: ${restored.join(", ")}`
        : "restored nothing",
    ];
    if (refused.length > 0) parts.push(`refused ${refused.length}: ${refused.join("; ")}`);
    if (skippedNote !== "") parts.push(skippedNote);
    if (truncation.removed > 0) {
      const adjusted =
        truncation.adjustedTo !== checkpoint.messageIndex
          ? ` (boundary moved earlier to ${truncation.adjustedTo} to keep a tool-call group whole)`
          : "";
      parts.push(`removed ${truncation.removed} transcript message(s)${adjusted}`);
    } else {
      parts.push("removed no transcript messages");
    }
    const summary = parts.join(" \u2014 ");
    await this.append(streamFor(this.session.id), "rewind.apply", {
      checkpoint: checkpoint.id,
      restored,
      refused,
      skipped: plan.skipped.map((s) => s.rel),
    });
    // Append-only forward audit event for the conversational truncation. The
    // past log records are untouched; this records that the rewind happened and
    // what it removed, so `verify` still passes and the history is auditable.
    await this.append(streamFor(this.session.id), "rewind.conversation", {
      checkpoint: checkpoint.id,
      messageIndex: checkpoint.messageIndex,
      removed: truncation.removed,
      adjustedTo: truncation.adjustedTo,
    });
    return summary;
  }

  /**
   * Apply the session's staged changes (the TUI's /apply). Each change runs
   * through the ordinary `write` tool — the same guard check, approval prompt
   * (an fs.write outside the workspace still asks), read-before-write ledger,
   * atomic replacement and change journal a live write takes, so an applied
   * plan is indistinguishable from the same edit made directly. A change that
   * cannot be applied is KEPT and named with its reason; the rest continue —
   * one refusal must not drop the remainder of the plan.
   */
  async applyPlan(): Promise<string> {
    const pending = planStagedChanges(this.session.id);
    if (pending.length === 0) {
      return this.planOn
        ? "nothing staged yet — plan mode stages write/edit calls for /changes to inspect"
        : "nothing staged (plan mode is off; writes apply directly)";
    }
    const write = getTool("write");
    if (write === undefined) return "the write tool is unavailable in this build; nothing applied";
    const ctx: ToolContext = {
      cwd: this.workspace,
      workspace: this.workspace,
      sessionId: this.session.id,
      signal: new AbortController().signal,
      guard: (action: GuardAction) =>
        this.kernel.checkGuard(action, scopeFor(action, this.workspace), this.leases, this.session.id),
      approve: (req: ApprovalRequest) => (this.instanceApproval ?? getApprovalHandler())(req),
      receipt: (rec) => this.kernel.issueReceipt(rec),
    };
    const written: string[] = [];
    const kept: string[] = [];
    for (const change of pending) {
      // A staged change is a snapshot, not a lock: if the file moved on since it
      // was staged, applying would silently overwrite the newer content. The
      // change is KEPT and the reason stated — the user re-stages against the
      // new state (same rule the change journal's stale-check encodes).
      let current: string | null = null;
      try {
        current = readFileSync(change.resolved).toString("utf8");
      } catch {
        current = null;
      }
      const movedOn = change.before === null ? current !== null : current !== change.before;
      if (movedOn) {
        kept.push(
          `${change.rel}: changed on disk since it was staged${change.before === null ? " (the file now exists)" : ""} — re-stage to review the new state`,
        );
        continue;
      }
      const writeArgs = { path: change.rel, content: change.after };
      const routed = await this.routeOrRefuseUiMutation("write", writeArgs);
      if (routed.kind === "refused") {
        kept.push(`${change.rel}: ${routed.reason}`);
        continue;
      }
      let result: ToolResult;
      if (routed.kind === "routed") {
        result = routed.outcome.result;
      } else {
        // /changes showed this content before /apply ran: the read the ledger
        // wants IS the review (write otherwise refuses an existing unread file).
        if (change.before !== null) noteRead(ctx, change.resolved);
        try {
          result = await write.execute(writeArgs, ctx);
        } catch (err) {
          result = { ok: false, output: "", error: errorMessage(err) };
        }
      }
      if (result.ok) {
        written.push(change.rel);
        discardStaged(this.session.id, change.rel);
        // The receipt chain stays unbroken for applied writes: the loop issues
        // one receipt per tool call, and /apply is a real write the loop never
        // saw. Best-effort; a failure is noticed, never fatal to the apply.
        try {
          await this.kernel.issueReceipt({
            action: "tool.execute",
            tool: "write",
            argsDigest: sha256Hex(canonicalJson({ path: change.rel, content: change.after })),
            resultDigest: sha256Hex(
              typeof result.output === "string"
                ? result.output
                : canonicalJson({
                    ok: result.ok,
                    output: result.output ?? null,
                    error: result.error ?? null,
                  }),
            ),
          });
        } catch (err) {
          this.note(`could not issue a receipt for the applied write ${change.rel}: ${errorMessage(err)}`);
        }
      } else {
        const reason = (result.error && result.error !== "" ? result.error : result.output) || "failed";
        kept.push(`${change.rel}: ${reason.split("\n")[0]}`);
      }
    }
    const parts: string[] = [
      written.length > 0 ? `applied ${written.length} staged change(s): ${written.join(", ")}` : "applied nothing",
    ];
    if (kept.length > 0) parts.push(`kept ${kept.length}: ${kept.join("; ")}`);
    const summary = parts.join(" \u2014 ");
    await this.append(streamFor(this.session.id), "plan.apply", {
      applied: written,
      kept,
      remaining: planStagedChanges(this.session.id).length,
    });
    return summary;
  }

  /**
   * Connect the configured MCP servers (docs/09 §4.7). Called once by
   * createRuntime; a server that fails to start is a notice, not a startup
   * failure, and every connect is admitted as a `spawn` through the session's
   * kernel before the program runs.
   */
  async startMcp(config: McpConfig | undefined): Promise<void> {
    if (this.mcp !== undefined) return;
    this.mcp = await startMcpManager(config, {
      workspace: this.workspace,
      sessionId: this.session.id,
      trustedWorkspaceHooks: this.config.trustedWorkspaceHooks,
      home: homedir(),
      kernel: this.kernel,
      guard: (action: GuardAction) =>
        this.kernel.checkGuard(action, scopeFor(action, this.workspace), this.leases, this.session.id),
      approve: (req: ApprovalRequest, action?: GuardAction) => {
        if (action !== undefined && modeAutoApproves(this.permissionMode(), action, this.workspace, pathInsideWorkspace)) {
          return Promise.resolve(true);
        }
        return (this.instanceApproval ?? getApprovalHandler())(req);
      },
      onNotice: (message: string) => this.note(message),
    });
  }

  /**
   * P0-1 / ruling **993**: re-list kernel-listed MCP schemas (oneshot; no ambient
   * Bun; no live list_changed). When `serverId` is omitted, refreshes every
   * connected kernel-listed server. Returns how many refreshes succeeded.
   */
  async refreshMcp(serverId?: string): Promise<number> {
    const manager = this.mcp;
    if (manager === undefined) return 0;
    if (typeof serverId === "string" && serverId.trim() !== "") {
      return (await manager.refreshKernelListed(serverId.trim())) ? 1 : 0;
    }
    let n = 0;
    for (const row of manager.report()) {
      if (row.state !== "connected" || row.reason === undefined || !row.reason.includes("kernel-listed")) {
        continue;
      }
      if (await manager.refreshKernelListed(row.serverId)) n += 1;
    }
    return n;
  }

  sessions(): SessionInfo[] {
    return this.store.listSessions(20, { excludeSubagents: true });
  }

  searchSessions(query: string, limit = 20): Array<
    SessionInfo & { snippet?: string; messageCount?: number; totalCostUsd?: number }
  > {
    const enrich = (
      row: SessionInfo & { snippet?: string },
    ): SessionInfo & { snippet?: string; messageCount?: number } => ({
      ...row,
      messageCount: this.store.messageCount(row.id),
    });
    const q = query.trim();
    if (q === "") {
      return this.store.listSessions(limit, { excludeSubagents: true }).map((info) => {
        const preview = this.store.lastUserPromptPreview(info.id);
        const base = preview === "" ? info : { ...info, snippet: preview };
        return enrich(base);
      });
    }
    const mapHits = (): Array<SessionInfo & { snippet?: string; messageCount?: number }> => {
      const hits = ftsSearchSessions(this.workspace, q, limit);
      const out: Array<SessionInfo & { snippet?: string; messageCount?: number }> = [];
      for (const hit of hits) {
        const info = this.store.getSession(hit.sessionId);
        if (info) out.push(enrich({ ...info, snippet: hit.snippet || undefined }));
      }
      return out;
    };
    let out = mapHits();
    if (out.length === 0) {
      // Heal a missing/stale sidecar once (HorizonCode bootstrap idea, sync and cheap).
      reindexSessionSearch(this.workspace, this.store.listSessions(500), (id) => this.store.searchableText(id));
      out = mapHits();
    }
    return out;
  }

  deleteSession(sessionId: string): { deleted: boolean; switchedTo?: string } {
    const resolved = this.store.resolveSession(sessionId);
    if (resolved.ambiguous && resolved.ambiguous.length > 1) {
      throw new Error(`ambiguous session prefix ${sessionId}: ${resolved.ambiguous.join(", ")}`);
    }
    const target = resolved.session;
    if (!target) return { deleted: false };
    let switchedTo: string | undefined;
    if (target.id === this.session.id) {
      const others = this.store.listSessions(50).filter((s) => s.id !== target.id);
      const replacement =
        others[0] ?? this.store.createSession("New chat", { permissionMode: this.permissionMode() });
      this.switchSession(replacement.id);
      switchedTo = replacement.id;
    }
    const deleted = this.store.deleteSession(target.id);
    return { deleted, ...(switchedTo ? { switchedTo } : {}) };
  }

  private pruneLeases(): void {
    const now = Date.now();
    for (let i = this.leases.length - 1; i >= 0; i -= 1) {
      const expiry = Date.parse(this.leases[i]?.expiry ?? "");
      if (!Number.isFinite(expiry) || expiry <= now) this.leases.splice(i, 1);
    }
  }

  private async append(stream: string, type: string, payload: unknown, required = false): Promise<void> {
    try {
      await this.kernel.appendEvent(stream, {
        id: newId(),
        ts: nowIso(),
        stream,
        type,
        actor: { kind: "system", id: "hzcode" },
        payload,
      });
    } catch (error) {
      // Session prompt admission has a mandatory audit marker. On a failed
      // append we halt the turn (catch in runSend settles UNKNOWN); best-effort
      // legacy observation events keep their historical behavior.
      if (required) throw error;
    }
  }

  /** Public so createRuntime can open the session in the log at startup. */
  async logSessionStart(): Promise<void> {
    // Ruling 454: sidecar records last workspace path per sessionId. A copied
    // state tree still carries the old absolute path, so resume after relocate
    // emits hz.session.moved without scanning the event log.
    const here = path.resolve(this.workspace);
    try {
      const locDir = path.join(stateRoot(this.workspace), "session-locations");
      const locFile = path.join(locDir, `${this.session.id}.txt`);
      let prevWorkspace: string | undefined;
      try {
        const raw = readFileSync(locFile, "utf8").trim();
        if (raw !== "") prevWorkspace = path.resolve(raw);
      } catch {
        /* first start for this session id in this tree */
      }
      if (prevWorkspace !== undefined && prevWorkspace !== here) {
        await this.append(streamFor(this.session.id), EventTypes.sessionMoved, {
          sessionId: this.session.id,
          movedFrom: { directory: prevWorkspace },
          movedTo: { directory: here },
          reason: "user",
        });
      }
      const body = `${here}\n`;
      // Ruling 1176: under EffectHost-on prefer OwnerLog fs.write (parity with onboarding **1174**).
      if (effectHostKernelMode(process.env) !== "off") {
        try {
          mkdirSync(locDir, { recursive: true });
        } catch {
          /* parent mkdir best effort */
        }
        const rel = path.relative(this.workspace, locFile);
        if (!(rel.startsWith("..") || path.isAbsolute(rel))) {
          const writeArgs: Record<string, unknown> = { path: rel, content: body };
          const routed = await tryKernelWriteRoute(
            this.kernel,
            this.workspace,
            this.session.id,
            newId(),
            writeArgs,
          );
          if (routed?.result.ok !== true) {
            // Best-effort sidecar: refuse ambient Bun under EffectHost (do not reopen).
            void (
              effectHostUiCliMutationRefusal("write", writeArgs) ??
              routed?.result.error ??
              routed?.result.output
            );
          }
        }
      } else {
        // P0-3/1068: Bun R170 fence around session-location sidecar persist (EffectHost off only).
        withEffectR170BunMutationFenceSync(this.workspace, () => {
          mkdirSync(locDir, { recursive: true });
          writeFileSync(locFile, body, { mode: 0o600 });
        });
      }
    } catch {
      /* relocation detect is best-effort */
    }
    await this.append(streamFor(this.session.id), EventTypes.sessionStart, {
      sessionId: this.session.id,
      workspace: this.workspace,
      provider: this.provider.name,
      model: this.currentModel,
      // Ruling 33: the mode THIS run came up in is part of the session's
      // provenance. Read after kernel.start(), so the log records what actually
      // ran rather than what was hoped for — and a later fallback (or a resume
      // under a different transport) can never rewrite an earlier run's record.
      kernelMode: this.kernel.mode,
    });
    // I-4 / ruling 468: opt-in local analytics.ndjson (no network, no chat/keys).
    await appendAnalyticsEvent({
      workspace: this.workspace,
      kernel: this.kernel,
      event: "session.start",
      sessionId: this.session.id,
      provider: this.provider.name,
      model: this.currentModel,
      kernelMode: this.kernel.mode,
    });
    // H1 session.start: an OBSERVATION lifecycle hook (H4 — it may observe and
    // may return an H9 note, but can never block the session opening). Loaded
    // at the runtime seam; absent config costs nothing.
    await this.runSessionHook("sessionStart", { provider: this.provider.name, model: this.currentModel });
  }
  private async logSessionEnd(sessionId: string): Promise<void> {
    clearDiscoveredTools(sessionId);
    await this.append(streamFor(sessionId), EventTypes.sessionEnd, { sessionId });
    await appendAnalyticsEvent({
      workspace: this.workspace,
      kernel: this.kernel,
      event: "session.end",
      sessionId,
      provider: this.provider.name,
      model: this.currentModel,
      kernelMode: this.kernel.mode,
    });
    // H1 session.end: the OBSERVATION counterpart to session.start (H4).
    await this.runSessionHook("sessionEnd", {}, sessionId);
  }

  /**
   * Run the session.start/session.end hooks (H1), swallowing any H9 context
   * fragments — there is no active provider request here to carry a note into,
   * and the fragments are already recorded as attributed `hook.decision`
   * events by the runner. Observation-only; never blocks (H4).
   */
  private async runSessionHook(
    point: "sessionStart" | "sessionEnd",
    detail: Record<string, unknown>,
    sessionId: string = this.session.id,
  ): Promise<void> {
    try {
      await runLifecycleHooks(
        loadHooks(
          this.workspace,
          hooksLoadOptions(this.workspace, { trustedWorkspaceHooks: this.config.trustedWorkspaceHooks }, (message) => this.note(message)),
        ),
        {
          point,
          sessionId,
          workspace: this.workspace,
          detail,
          onNotice: (message) => this.note(message),
        },
      );
    } catch {
      /* a lifecycle hook can never take the session down (H4) */
    }
  }

  /**
   * Record one checkpoint for the turn that just completed: the ids of every
   * live journal entry THIS session wrote inside the turn's window (wave-14c).
   * Every completed turn is a checkpoint — a time boundary the human can rewind
   * to — zero-change turns included. Best-effort: a failed checkpoint must
   * never fail the turn, and a corrupt journal read is a notice, never an
   * empty `changes` (which would claim the turn changed nothing).
   */
  private async ensureHookTrust(): Promise<void> {
    const home = homedir();
    await ensureWorkspaceHookTrust(
      this.workspace,
      this.config.trustedWorkspaceHooks,
      home,
      (req) => (this.instanceApproval ?? getApprovalHandler())(req),
      async (payload) => {
        await this.kernel.issueReceipt({
          action: "hook.trust",
          tool: "hooks",
          argsDigest: sha256Hex(canonicalJson(payload)),
          resultDigest: sha256Hex(payload.decision),
        });
      },
      (message) => this.note(message),
    );
  }

  private async recordTurnCheckpoint(userText: string, turnStartedAt: number): Promise<void> {
    try {
      const since = changesSince(this.workspace, turnStartedAt, this.session.id);
      if (since.corrupt === true) {
        this.note(
          "no checkpoint was recorded for this turn: the change journal is unreadable, so what the turn changed cannot be verified",
        );
        return;
      }
      const firstLine = userText.trim().split(/\r?\n/, 1)[0] ?? "";
      const label = firstLine.slice(0, 60);
      const recorded = await recordCheckpointGuarded(
        this.workspace,
        this.session.id,
        this.store.messageCount(this.session.id),
        since.entries.map((entry) => entry.id),
        {
          label,
          onAppendFailure: (message) => this.note(message),
        },
        this.kernel,
      );
      if (recorded === undefined) return;
      try {
        await this.append(streamFor(this.session.id), EventTypes.sessionCheckpointCreated, {
          sessionId: this.session.id,
          checkpointId: recorded.id,
          messageIndex: recorded.messageIndex,
          changeCount: recorded.changes.length,
          labelDigest: sha256Hex(label),
          labelBytes: Buffer.byteLength(label, "utf8"),
        });
      } catch (err) {
        this.note(`checkpoint event not appended: ${errorMessage(err)}`);
      }
    } catch (err) {
      this.note(`could not record a checkpoint for this turn: ${errorMessage(err)}`);
    }
  }

  turnInFlight(): boolean {
    return this.controller !== undefined && !this.closed;
  }

  interject(text: string, opts?: { images?: readonly unknown[]; mode?: "steer" | "interrupt" }): {
    accepted: boolean;
    reason?: "idle" | "empty" | "closed";
    imagesRefused?: true;
  } {
    if (this.closed) return { accepted: false, reason: "closed" };
    if (!this.turnInFlight() || this.turnInterjection === undefined) return { accepted: false, reason: "idle" };
    const outcome = acceptInterjection(this.turnInterjection, text, opts);
    if (!outcome.accepted) return outcome;
    const trimmed = typeof text === "string" ? text.trim() : "";
    try {
      if (this.store.db && trimmed !== "") {
        enqueueSteering(this.store.db, this.session.id, trimmed, opts?.mode);
      }
    } catch {
      /* best-effort durable steering mirror; in-memory buffer remains authoritative */
    }
    if (this.active) {
      emit(this.active, { type: "interjection.queued", text: trimmed });
      if (outcome.imagesRefused === true) {
        emit(this.active, {
          type: "notice",
          message: "mid-turn steer: image attachments are not supported yet — your text was queued; images were dropped",
        });
      }
    }
    return outcome;
  }

  send(text: string, cb: RuntimeCallbacks): Promise<{ text: string; aborted: boolean; exit: RunExit }> {
    return this.enqueueSend(text, cb);
  }

  /** Product path for multipart user prompts (extends **676**, ruling **731**). */
  sendMultimodal(content: ChatMsgContent, cb: RuntimeCallbacks): Promise<{ text: string; aborted: boolean; exit: RunExit }> {
    const flat = textFromChatContent(content);
    return this.enqueueSend(flat, cb, content);
  }

  private enqueueSend(
    text: string,
    cb: RuntimeCallbacks,
    multimodal?: ChatMsgContent,
  ): Promise<{ text: string; aborted: boolean; exit: RunExit }> {
    // Turns are serialized: a second send waits for the first to finish.
    this.pendingSends += 1;
    const run = this.sendQueue
      .then(
        () => this.runSend(text, cb, multimodal),
        () => this.runSend(text, cb, multimodal),
      )
      .finally(() => {
        this.pendingSends -= 1;
      });
    this.sendQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async runSend(
    text: string,
    cb: RuntimeCallbacks,
    multimodal?: ChatMsgContent,
  ): Promise<{ text: string; aborted: boolean; exit: RunExit }> {
    if (this.closed) {
      emit(cb, { type: "error", message: "this runtime is closed" });
      return { text: "", aborted: false, exit: { terminal: "failed", detail: "internal_error" } };
    }
    const controller = new AbortController();
    this.controller = controller;
    this.active = cb;
    const interjection = new InterjectionBuffer();
    this.turnInterjection = interjection;
    while (this.queued.length > 0) emit(cb, { type: "notice", message: this.queued.shift() ?? "" });
    this.pruneLeases();
    const queue = new AdmissionQueue(this.store);
    const admissionId = queue.admit(this.session.id, text);
    if (!queue.begin(admissionId)) {
      const next = queue.nextRunnable(this.session.id);
      if (next.runnable === false && next.halted === true) {
        const hint = `admission halted (blocked by ${next.blockedBy}) — resolve it with 'hzcode session resolve ${next.blockedBy} drop' (or 'requeue')`;
        emit(cb, { type: "error", message: hint });
        queue.settle(admissionId, "failed", "admission halted", this.session.id);
        if (this.controller === controller) this.controller = undefined;
        if (this.active === cb) this.active = undefined;
        if (this.turnInterjection === interjection) this.turnInterjection = undefined;
        return { text: "", aborted: false, exit: { terminal: "failed", detail: "internal_error" } };
      }
      const reason = "admission could not begin (queue busy or already settled)";
      emit(cb, { type: "error", message: reason });
      queue.settle(admissionId, "failed", reason, this.session.id);
      if (this.controller === controller) this.controller = undefined;
      if (this.active === cb) this.active = undefined;
      if (this.turnInterjection === interjection) this.turnInterjection = undefined;
      return { text: "", aborted: false, exit: { terminal: "failed", detail: "internal_error" } };
    }
    // Defer configured MCP startup until the surface has attached its approval
    // handler. createRuntime runs before a TUI/headless client can install one.
    try {
      await this.startMcp(this.config.mcp);
    } catch (err) {
      this.note(`MCP startup skipped: ${errorMessage(err)}`);
    }
    // C-12: opt-in owner↔worker OS pipe (HZ_OWNER_WORKER_PIPE=1). Gate OFF =
    // no spawn. When ON, the worker proves identity + FIFO reserve over NDJSON
    // stdio before the turn; a refusal is a notice, never a turn failure. macOS/
    // Windows ancestor proving and full R170 remain external residuals.
    if (process.env.HZ_OWNER_WORKER_PIPE === "1") {
      try {
        const ow = await runOwnerWorkerForTurn({
          workspace: this.workspace,
          stateDir: workspaceStateDir(this.workspace),
          sessionId: this.session.id,
        });
        if (ow.status === "ok" && ow.pid !== undefined) {
          emit(cb, { type: "notice", message: ownerWorkerSuccessNotice(process.platform, ow.pid) });
        } else if (ow.status === "refused") {
          emit(cb, { type: "notice", message: `owner-worker pipe: ${ow.reason ?? "refused"}` });
        }
      } catch (err) {
        emit(cb, { type: "notice", message: `owner-worker pipe: ${errorMessage(err)}` });
      }
    }
    try {
      // RC-18 literal canonical fact: only emit after SQLite admitted AND
      // began the turn. No plaintext prompt is duplicated in the kernel log.
      // Failure here stops before provider or tools can cause an effect. This
      // is NOT a Bun/SQLite/kernel atomic transaction (R170 remains OPEN).
      await this.append(streamFor(this.session.id), EventTypes.sessionPromptAdmitted, {
        sessionId: this.session.id,
        admissionId,
        inputDigest: sha256Hex(text),
        inputBytes: Buffer.byteLength(text, "utf8"),
        source: "runtime.send",
      }, true);
      await this.append(
        streamFor(this.session.id),
        EventTypes.sessionClaimAcquired,
        {
          sessionId: this.session.id,
          claimId: admissionId,
          admissionId,
          resumed: false,
          source: "runtime.send",
        },
        true,
      );
      await this.append(
        streamFor(this.session.id),
        EventTypes.sessionBusyEntered,
        { sessionId: this.session.id, claimId: admissionId, admissionId, source: "runtime.send" },
        true,
      );
      const home = homedir();
      await this.ensureHookTrust();
      // Skills: list what is available, and when the human opens a message with
      // `/<skill>`, activate it by injecting the body for this turn only.
      const skillSections: string[] = [];
      const skillTrust = {
        trustedWorkspaceHooks: this.config.trustedWorkspaceHooks,
        home,
        onNotice: (message: string) => this.note(message),
      };
      const directory = skillsPromptSection(this.workspace, skillTrust);
      if (directory !== "") skillSections.push(directory);
      const discovered = [
        ...listSkills(this.workspace, skillTrust).map((skill) => ({
          skill,
          source: "file" as const,
        })),
        ...BUILTIN_SKILLS.map((skill) => ({ skill, source: "synthesised" as const })),
      ];
      for (const row of discovered) {
        const key = `${row.source}:${row.skill.name}:${row.skill.source}`;
        if (this.skillInstallAnnounced.has(key)) continue;
        this.skillInstallAnnounced.add(key);
        await this.append(streamFor(this.session.id), EventTypes.skillInstalled, {
          sessionId: this.session.id,
          skillId: row.skill.name,
          name: row.skill.name,
          source: row.source,
          status: "installed",
          digest: sha256Hex(row.skill.body),
        });
      }
      let userContent = text;
      let turnPrompt: string | ChatMsgContent = multimodal ?? text;
      const activated = resolveSkillForMessage(this.workspace, text, skillTrust);
      if (activated) {
        skillSections.push(activeSkillSection(activated.skill));
        userContent = activated.action !== "" ? activated.action : `Apply the ${activated.skill.name} skill.`;
        turnPrompt = userContent;
        emit(cb, { type: "notice", message: `skill active: ${activated.skill.name}` });
        await this.append(streamFor(this.session.id), EventTypes.skillInvoked, {
          sessionId: this.session.id,
          skill: activated.skill.name,
          source: "runtime.send",
          ...(activated.action !== ""
            ? { actionBytes: Buffer.byteLength(activated.action, "utf8") }
            : {}),
        });
      }
      // NF-073: one ledger per turn tree — the main turn and every subagent it
      // spawns share this ceiling; a fresh one starts with each send().
      const ledger = new BudgetLedger(this.budget);
      // Under-admission (ruling 575): Guard the transcript path once before any
      // mid-turn mirror or post-turn sync can write.
      if (markdownTranscriptEnabled()) {
        const allowed = await this.ensureTranscriptWriteAdmitted();
        if (!allowed && this.transcriptWriteRefuseReason !== "") {
          emit(cb, {
            type: "notice",
            message: `markdown transcript refused: ${this.transcriptWriteRefuseReason}`,
          });
        }
      }
      // The context snapshot rides every dispatch: capture the newest one for
      // `/context` while passing every event through untouched.
      const callbacks: RuntimeCallbacks = {
        onEvent: (event) => {
          if (event.type === "context.usage") this.lastContext = event;
          emit(cb, event);
          // E-4: append each newly stored conversation message as its event
          // arrives (input, tool result, assistant reply, steer interjection).
          this.mirrorTranscript();
        },
      };
      const turnStartedAt = Date.now();
      const catalog = loadCatalog();
      const contextWindowTokens = catalogWindow(this.provider.name, this.currentModel, catalog);
      // H-1 / ruling 472: catalog accepts_settings for unsupported-param negotiation.
      const acceptsSettings = resolveCatalogAcceptsSettings(
        catalogModel(catalog, this.provider.name, this.currentModel),
      );
      const checkAcceptsSettings = parseCheckModelAcceptsSettingsFlag(
        process.env.HZ_CHECK_MODEL_ACCEPTS_SETTINGS,
      );
      const thinkingInput = {
        userText: userContent,
        envValue: process.env.HZ_THINKING_EFFORT,
        // Default-on cheap heuristic when effort unset; HZ_THINKING_AUTO=0 opts out (ruling 464).
        autoDifficulty: parseThinkingAutoFlag(process.env.HZ_THINKING_AUTO),
        // Opt-in local calibrated estimate (ruling 541 / 493 / 551); still ≤ auto ceiling.
        calibratedEnv: process.env,
        calibrationFeatures: calibrationFeaturesFromMessages(this.store.history(this.session.id), {
          availableToolCount: toolSpecs(this.session.id).length,
        }),
      };
      const thinking = liveDifficultyJudgeOptIn(process.env)
        ? await resolveThinkingEffortWithLiveJudge({
            ...thinkingInput,
            provider: this.provider,
            mainModel: this.currentModel,
            signal: controller.signal,
            env: process.env,
          })
        : resolveThinkingEffort(thinkingInput);
      if (thinking.effort !== undefined && thinking.source !== undefined) {
        emit(callbacks, {
          type: "notice",
          message: `thinking effort: ${thinking.effort} (${thinking.source})`,
        });
      }
      this.flushPendingSteeredUserMessages(cb);
      let inboxEntryId: string | undefined;
      try {
        const entry = this.sessionInbox.enqueue({
          sessionId: this.session.id,
          kind: "prompt",
          payload: { admissionId, inputDigest: sha256Hex(text) },
        });
        const claimed = this.sessionInbox.claimNextQueued(this.session.id);
        inboxEntryId = claimed?.id ?? entry.id;
      } catch {
        /* fail-soft when SQLite reconcile barrier is active */
      }
      let outcome: Awaited<ReturnType<typeof runTurn>> | undefined;
      outcome = await runTurn(
        {
          workspace: this.workspace,
          sessionId: this.session.id,
          admissionId,
          model: this.currentModel,
          provider: this.provider,
          providerBaseUrl: this.config.resolved?.baseUrl ?? this.config.baseUrl ?? "",
          contextWindowTokens,
          kernel: this.kernel,
          store: this.store,
          signal: controller.signal,
          callbacks,
          interjection,
          sessionLeases: this.leases,
          thinkingEffort: thinking.effort,
          acceptsSettings,
          checkAcceptsSettings,
          // Plan mode rides this run's deps: staging/refusals happen inside
          // executeTool, and the model is told via the plan rail line.
          planMode: this.planOn,
          permissionMode: this.mode,
          autonomy: this.config.autonomy,
          approve: this.instanceApproval ?? getApprovalHandler(),
          askUser: this.instanceAskUser ?? getAskUserHandler(),
          systemExtra: skillSections.length > 0 ? skillSections.join("\n\n") : undefined,
          promptEnvironmentSlot: this.promptEnvironmentSlot,
          onInstructionsAssembled: async (sections: readonly InstructionSectionInput[]) => {
            const { snapshot } = this.instructionBlobs.snapshot(sections);
            const delta = computeInstructionDelta(this.lastInstructionSnapshot, snapshot);
            if (delta === null) return;
            this.lastInstructionSnapshot = snapshot;
            await this.append(
              streamFor(this.session.id),
              EventTypes.sessionInstructionsUpdated,
              delta as unknown as Record<string, unknown>,
            );
          },
          ledger,
          effectHost: this.effectHost,
          trustedWorkspaceHooks: this.config.trustedWorkspaceHooks,
          delegate: (task, maxSteps, profile, delegateOpts) =>
            runNested({
              parentSessionId: this.session.id,
              // C-13 (ruling 363 residual): the child's tool calls join the same
              // durable FIFO admission as the parent turn.
              admissionId,
              workspace:
                typeof delegateOpts?.workspace === "string" && delegateOpts.workspace.trim() !== ""
                  ? delegateOpts.workspace.trim()
                  : this.workspace,
              task,
              maxSteps,
              profile,
              model: this.currentModel,
              provider: this.provider,
              kernel: this.kernel,
              store: this.store,
              signal: controller.signal,
              sessionLeases: this.leases,
              approve: this.instanceApproval ?? getApprovalHandler(),
              askUser: this.instanceAskUser ?? getAskUserHandler(),
              permissionMode: this.mode,
              ledger,
              effectHost: this.effectHost,
              trustedWorkspaceHooks: this.config.trustedWorkspaceHooks,
              onEvent: (ev) => {
                emit(cb, ev);
                this.mirrorTranscript();
              },
            }),
        },
        turnPrompt,
      );
      // Wave-14c: record the turn's checkpoint AFTER the run completed. The
      // label is the user's first line; the change ids come from the durable
      // journal's window, so a resumed process still rewinds by file state.
      await this.recordTurnCheckpoint(text, turnStartedAt);
      // E-4: per-event append (above) is the primary writer; this full-history
      // sync is a safety net for any message that arrived without a mapped
      // event. Best-effort — never fails the turn (parser/resume: ruling 476).
      // Under-admission (ruling 575): only sync when Guard already allowed.
      if (this.transcriptWriteAdmit === "allow") {
        const md =
          this.kernel.mode === "trusted"
            ? await syncMarkdownTranscriptGuarded(this.kernel, {
                workspace: this.workspace,
                sessionId: this.session.id,
                history: this.store.history(this.session.id),
                meta: { title: this.session.title, model: this.currentModel },
              })
            : syncMarkdownTranscript({
                workspace: this.workspace,
                sessionId: this.session.id,
                history: this.store.history(this.session.id),
                meta: { title: this.session.title, model: this.currentModel },
              });
        if (md.error) {
          emit(cb, { type: "notice", message: `markdown transcript: ${md.error}` });
        } else if (md.written && md.created) {
          emit(cb, { type: "notice", message: this.transcriptNotice(md.path) });
        }
      }
      if (inboxEntryId !== undefined) {
        try {
          this.sessionInbox.markDone(inboxEntryId);
        } catch {
          /* fail-soft when SQLite reconcile barrier is active */
        }
      }
      // Ruling 452: reduced post-turn trajectory digest (not full learn storage).
      this.trajectoryTurn += 1;
      const trajectoryId = `traj_${this.session.id.slice(0, 8)}_${this.trajectoryTurn}`;
      notifyLearnTrajectoryRecorded({
        trajectoryId,
        rootSessionId: this.session.id,
        eventCount: this.trajectoryTurn,
      });
      await this.append(streamFor(this.session.id), EventTypes.learnTrajectoryRecorded, {
        sessionId: this.session.id,
        trajectoryId,
        rootSessionId: this.session.id,
        eventCount: this.trajectoryTurn,
        schemaRev: 1,
      });
      // G-1: opt-in, fail-closed post-turn review fork. Gate OFF (the default)
      // builds nothing and makes NO provider call — zero behavior change. When
      // ON, the fork reuses the parent's byte-stable compiled prefix, reserves
      // through the workspace SpendLedger BEFORE dispatch (no budget -> refusal,
      // never surprise spend), and applies proposals only as canonical curator
      // rows (never to the workspace, ADR-010). Any failure is a notice; it never
      // fails the turn. No shell-net egress enforcement is claimed here.
      if (reviewForkEnabled()) {
        try {
          const limitMicroUsd = spendLimitMicroFromEnv();
          const stateDir = workspaceStateDir(this.workspace);
          const transcript = this.store.history(this.session.id).map((msg, index) => {
            const content = typeof msg.content === "string" ? msg.content.replace(/\s+/g, " ").slice(0, 200) : "";
            return { id: `msg_${index + 1}`, type: msg.role, ...(content !== "" ? { summary: content } : {}) };
          });
          const buildSpec = () =>
            buildReviewFork({
              parentPrefix: parentPrefixRecord(
                systemPrompt(this.workspace, new Date(), {
                  tools: toolSpecs(this.session.id).map((spec) => spec.name),
                  kernelMode:
                    typeof (this.kernel as { mode?: unknown }).mode === "string"
                      ? ((this.kernel as { mode?: unknown }).mode as string)
                      : "untrusted",
                  planMode: this.planOn,
                }),
              ),
              transcript,
              workspace: this.workspace,
              stateDir,
            });
          // No configured HZ_SPEND_LIMIT_USD -> no ledger -> both paths refuse
          // before dispatch with a clear notice (never surprise spend).
          // Under-admission (ruling 583): Guard before durable spend.json mutate.
          let spend: SpendLedger | undefined;
          if (limitMicroUsd > 0) {
            const spendRefused = await admitSpendLedgerWrite(this.workspace);
            if (spendRefused !== undefined) {
              emit(cb, { type: "notice", message: `spend ledger refused: ${spendRefused}` });
            } else {
              spend = new SpendLedger(this.workspace, { limitMicroUsd });
            }
          }
          const onNotice = (message: string): void => emit(cb, { type: "notice", message });
          if (detachedReviewForkEnabled()) {
            // G-1: detached, fire-and-forget scheduling. Reserve in the parent,
            // spawn the worker, and return to the turn without awaiting a call.
            // HZ_REVIEW_FORK=1 alone keeps ruling 488's awaited path below.
            if (spend !== undefined) {
              await spawnDetachedReviewFork({
                spec: buildSpec(),
                model: this.currentModel,
                providerName: this.provider.name,
                workspace: this.workspace,
                stateDir,
                spend,
                onNotice,
              });
            } else {
              onNotice("review fork: detached worker refused before spawn: no HZ_SPEND_LIMIT_USD ledger (no surprise spend)");
            }
          } else {
            await maybeRunReviewFork(buildSpec, {
              provider: this.provider,
              model: this.currentModel,
              spend,
              signal: controller.signal,
              onNotice,
            });
          }
        } catch (err) {
          emit(cb, { type: "notice", message: `review fork: ${errorMessage(err)}` });
        }
      }
      // A cleanly aborted/interrupted turn settled its own input: mark the
      // admission `failed` (evidence interrupted), not `unknown`. `unknown`
      // halts every follower and is reserved for a turn whose outcome could
      // not be observed (crash recovery / internal failure).
      const settlement =
        outcome.exit.terminal === "succeeded"
          ? "done"
          : outcome.exit.terminal === "unknown"
            ? "unknown"
            : "failed";
      await this.append(
        streamFor(this.session.id),
        EventTypes.sessionBusyLeft,
        {
          sessionId: this.session.id,
          claimId: admissionId,
          admissionId,
          terminal: outcome.exit.terminal,
          ...(outcome.exit.detail !== undefined ? { detail: outcome.exit.detail } : {}),
        },
        true,
      );
      await this.append(
        streamFor(this.session.id),
        EventTypes.sessionClaimReleased,
        {
          sessionId: this.session.id,
          claimId: admissionId,
          admissionId,
          reason: outcome.exit.terminal,
          ...(outcome.exit.detail !== undefined ? { detail: outcome.exit.detail } : {}),
        },
        true,
      );
      queue.settle(
        admissionId,
        settlement,
        outcome.aborted || outcome.exit.terminal === "interrupted"
          ? "interrupted"
          : (outcome.exit.detail ?? outcome.exit.terminal),
        this.session.id,
      );
      return outcome;
    } catch (err) {
      try {
        await this.append(
          streamFor(this.session.id),
          EventTypes.sessionBusyLeft,
          {
            sessionId: this.session.id,
            claimId: admissionId,
            admissionId,
            terminal: "failed",
            detail: "internal_error",
          },
          true,
        );
        await this.append(
          streamFor(this.session.id),
          EventTypes.sessionClaimReleased,
          {
            sessionId: this.session.id,
            claimId: admissionId,
            admissionId,
            reason: "failed",
            detail: "internal_error",
          },
          true,
        );
      } catch {
        /* audit chain already broken */
      }
      queue.settle(admissionId, "unknown", errorMessage(err), this.session.id);
      emit(cb, { type: "error", message: `runtime error: ${errorMessage(err)}` });
      emit(cb, { type: "turn.done" });
      // Every outcome carries an exit (plan-mode turns included), so a caller
      // never has to guess whether a missing exit meant success.
      return {
        text: "",
        aborted: controller.signal.aborted,
        exit: controller.signal.aborted
          ? { terminal: "interrupted", detail: "aborted" }
          : { terminal: "failed", detail: "internal_error" },
      };
    } finally {
      const stranded = interjection.drainAll();
      if (stranded.length > 0) {
        const rows = formatStrandedInterjections(stranded, controller.signal.aborted);
        for (const row of rows) {
          if (this.pendingSteeredUserRows.length >= INTERJECTION_BUFFER_CAP) {
            this.note("mid-turn steer: a buffered message was dropped (queue full)");
            break;
          }
          this.pendingSteeredUserRows.push(row);
        }
        try {
          if (this.store.db && pendingSteeringCount(this.store.db, this.session.id) > 0) {
            drainSteering(this.store.db, this.session.id);
          }
        } catch {
          /* best-effort sync with durable queue */
        }
      }
      if (this.controller === controller) this.controller = undefined;
      if (this.active === cb) this.active = undefined;
      if (this.turnInterjection === interjection) this.turnInterjection = undefined;
    }
  }

  abort(): void {
    try {
      this.controller?.abort();
    } catch {
      /* nothing in flight */
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.abort();
    this.stopOAuthAccountRotated();
    this.stopLearnListeners();
    await this.sendQueue.catch(() => undefined);
    // MCP children are this runtime's spawns: reap them before the kernel goes
    // down, so no server process outlives the session that started it.
    this.modelsCatalogPollStop?.();
    this.modelsCatalogPollStop = undefined;
    this.anthropicCacheKeepaliveStop?.();
    this.anthropicCacheKeepaliveStop = undefined;
    this.egressParkBridgeStop?.();
    this.egressParkBridgeStop = undefined;
    this.automationSchedulerStop?.();
    this.automationSchedulerStop = undefined;
    this.autoDreamHandle?.cancel();
    this.autoDreamHandle = undefined;
    await this.mcp?.stop();
    // Previews are process-global (tools/preview.ts): stop every live one, from
    // any session, so no dev server outlives the runtime that started it.
    await stopAllPreviews();
    await this.logSessionEnd(this.session.id);
    // Free the session only after the last transcript/event write above; the
    // exit hook is the safety net when close() never runs.
    this.sessionOwner.release();
    clearSessionPiiVault(this.session.id);
    // Ruling 1398: drain + clear registered kernel routes before kernel dies.
    await Promise.allSettled([
      flushRepoMapCacheWrites(),
      flushSymbolGraphWrites(),
      flushCochangeCacheWrites(),
      flushPathsKernelWrites(),
      flushDurableTodosWrites(),
      flushSavedAllowsWrites(),
      flushSessionStoreWrites(),
      flushTranscriptWrites(),
      flushUserConfigWrites(),
      flushModelPreferenceWrites(),
      flushSessionPreferenceWrites(),
    ]);
    clearRequestDumpRouteForTests();
    clearSpawnLedgerRouteForTests();
    clearShellBackgroundRouteForTests();
    clearRepoMapCacheRouteForTests();
    clearSymbolGraphRouteForTests();
    clearCochangeCacheRouteForTests();
    clearPathsKernelRouteForTests();
    clearDurableTodosRouteForTests();
    clearSavedAllowsRouteForTests();
    clearSessionStoreRouteForTests();
    clearTranscriptRouteForTests();
    clearMemoryIndexRouteForTests();
    clearModelPrefsRouteForTests();
    clearSessionPrefsRouteForTests();
    clearUserConfigRouteForTests();
    await this.kernel.close();
    this.store.close();
  }
}

/**
 * Bring up the runtime for one workspace. `sessionId` resumes that SPECIFIC
 * session by id (server-mode resume-by-id — fails closed if the id is unknown);
 * `continueSession` resumes the most recently touched session; otherwise a
 * fresh one starts (zero-config default: provider `mock`, no key, kernel
 * fallback when the Rust binary is absent). `sessionId` wins over
 * `continueSession` when both are set.
 */
export async function createRuntime(opts: RuntimeOptions): Promise<HzRuntime> {
  // Seam (H-2 / models.dev v1): register the loaded catalog ONCE at runtime
  // bootstrap so the production callers that do not thread a catalog argument
  // through their call chain (loop.ts's `usageCostEventFields` /
  // `estimateStepCostUsd`) honestly emit `models.dev-v1:<provider>/<model>`
  // when the model is priced. Unknown models keep the hardcoded harness-v1
  // fallback inside `resolveRates`. Explicit per-call catalogs still win.
  setCostCatalog(loadCatalog());
  const workspace = path.resolve(opts?.workspace && opts.workspace.trim() !== "" ? opts.workspace : process.cwd());
  const startupNotices: string[] = [];
  const home =
    typeof process.env.HOME === "string" && process.env.HOME.trim() !== ""
      ? process.env.HOME.trim()
      : homedir();
  const userConfigFile = readConfigFile(defaultConfigPath(home));
  applySandboxChildNetFromConfig(userConfigFile, process.env);
  const effectHostFromConfig = applyEffectHostKernelFromUserConfig(userConfigFile, process.env);
  if (effectHostFromConfig.notice) startupNotices.push(effectHostFromConfig.notice);
  const config = augmentConfigWithTrustedWorkspace(loadConfig(process.env, defaultConfigPath(home), workspace), workspace, process.env, home, (message) =>
    startupNotices.push(message),
  );
  // Regulated envelope composes =require after config load (env still unset wins).
  const effectHostRegulated = applyEffectHostKernelRegulatedRequire(process.env, config.autonomy);
  if (effectHostRegulated.notice) startupNotices.push(effectHostRegulated.notice);
  // Engineering Brain compose for autonomous/regulated/unattended (ruling 639).
  const engineeringBrain = applyEngineeringBrainFromAutonomy(process.env, config.autonomy);
  if (engineeringBrain.notice) startupNotices.push(engineeringBrain.notice);
  const trustStartup = formatUntrustedWorkspaceStartupNotice(workspace, home, config.trustedWorkspaceHooks);
  if (trustStartup !== undefined) startupNotices.push(trustStartup);
  if (config.theme !== undefined) setThemeMode(config.theme);
  const model = opts?.model && opts.model.trim() !== "" ? opts.model.trim() : config.model;
  let impl: HzRuntimeImpl | null = null;
  // Kernel constructed before the provider so OAuth refresh commits can land
  // through the OwnerLog home route from the first turn (ruling **1305**);
  // `start()` still runs below, after `impl` exists for mode-change notes.
  const kernel = new KernelClient({
    workspace,
    onModeChange: (_mode, reason) => impl?.note(`kernel: ${reason}`),
  });
  const provider = makeProvider(config, { mockFlag: opts?.mock === true, kernel });
  const store = new SessionStore(workspace);
  const kernelMode = await kernel.start();
  // Ruling 1368: provider request dumps land via kernel OwnerLog when trusted.
  setRequestDumpRoute(kernel, workspace);
  // Ruling 1378: spawn ledger rows land via kernel OwnerLog when trusted.
  setSpawnLedgerRoute(kernel, workspace);
  // Ruling 1380: background spills land via kernel OwnerLog when trusted.
  setShellBackgroundRoute(kernel, workspace);
  // Ruling 1382: repo-map cache lands via kernel OwnerLog when trusted.
  setRepoMapCacheRoute(kernel, workspace);
  // Ruling 1383: symbol-graph + cochange caches land via kernel OwnerLog when trusted.
  setSymbolGraphRoute(kernel, workspace);
  setCochangeCacheRoute(kernel, workspace);
  // Ruling 1385: harness gitignore + legacy migrate land via kernel OwnerLog when trusted.
  setPathsKernelRoute(kernel, workspace);
  // Ruling 1386: durable branch-track persists via kernel OwnerLog when trusted.
  setDurableTodosRoute(kernel, workspace);
  // Ruling 1393: saved-allows SQL + mirror land via kernel OwnerLog when trusted.
  setSavedAllowsRoute(kernel, workspace);
  // SessionStore SQLite mutations land via kernel sqlite.exec OwnerLog when trusted.
  setSessionStoreRoute(kernel, workspace);
  // Ruling 1394: TUI model/session prefs land via kernel OwnerLog when trusted.
  setModelPrefsRoute(kernel, workspace, { approve: (req) => (impl?.approvalHandler() ?? getApprovalHandler())(req) });
  setSessionPrefsRoute(kernel, workspace, { approve: (req) => (impl?.approvalHandler() ?? getApprovalHandler())(req) });
  // Ruling 1396: MEMORY.md index appends land via kernel OwnerLog when trusted.
  setMemoryIndexRoute(kernel, workspace);
  // Ruling 1398: theme/notify persists land via kernel OwnerLog when trusted.
  setUserConfigRoute(kernel, { approve: (req) => (impl?.approvalHandler() ?? getApprovalHandler())(req) });
  // Ruling 1388: per-event transcript appends land via kernel OwnerLog when trusted.
  setTranscriptRoute(kernel, workspace);
  // Only auto-enable the strict EffectHost fail-closed spine when the user
  // explicitly chose the `regulated` preset or set HZ_EFFECT_HOST_KERNEL=require
  // in env/config. Standard interactive modes (default, accept-edits, full-auto,
  // plan, bypass-permissions) run through the trusted Rust kernel guard without
  // hard-refusing standard shell tools (`bun`, `git`, `cargo`, `npm`).
  const strictEffectHostRequested =
    config.autonomy === "regulated" ||
    process.env.HZ_EFFECT_HOST_KERNEL?.trim().toLowerCase() === "require";
  const bypassPermissions = opts?.permissionMode === "bypass-permissions";
  if (!bypassPermissions && strictEffectHostRequested) {
    const effectHostTrustedRequire = applyEffectHostKernelTrustedRequire(
      process.env,
      kernelMode === "trusted",
    );
    if (effectHostTrustedRequire.notice) startupNotices.push(effectHostTrustedRequire.notice);
    const effectHostSandboxDefault = applyEffectHostKernelSandboxDefault(
      process.env,
      process.platform === "linux" ? await kernelEnforcesProcessSandbox(kernel) : false,
    );
    if (effectHostSandboxDefault.notice) startupNotices.push(effectHostSandboxDefault.notice);
    const effectHostTrustedDefault = applyEffectHostKernelTrustedDefault(
      process.env,
      kernelMode === "trusted",
    );
    if (effectHostTrustedDefault.notice) startupNotices.push(effectHostTrustedDefault.notice);
    const r170SqliteFromRequire = applyR170SqliteBarrierFromEffectHostRequire(process.env);
    if (r170SqliteFromRequire.notice) startupNotices.push(r170SqliteFromRequire.notice);
    const r172KeyedFromRequire = applyR172KeyedFromEffectHostRequire(process.env);
    if (r172KeyedFromRequire.notice) startupNotices.push(r172KeyedFromRequire.notice);
    const noAmbientFromRequire = applyNoAmbientFallbackFromEffectHostRequire(process.env);
    if (noAmbientFromRequire.notice) startupNotices.push(noAmbientFromRequire.notice);
    const editRepairFromHost = applyEditRepairFromEffectHostOn(process.env);
    if (editRepairFromHost.notice) startupNotices.push(editRepairFromHost.notice);
    const humanPrincipalFromHost = applyHumanPrincipalStrictFromEffectHostOn(process.env);
    if (humanPrincipalFromHost.notice) startupNotices.push(humanPrincipalFromHost.notice);
    const humanCryptoFromHost = applyHumanCryptoPrincipalFromEffectHostOn(process.env);
    if (humanCryptoFromHost.notice) startupNotices.push(humanCryptoFromHost.notice);
  }
  const extendedFromHost = applyExtendedKernelRoutesFromEffectHostOn(process.env);
  if (extendedFromHost.notice) startupNotices.push(extendedFromHost.notice);
  const mcpListChangedPollFromHost = applyMcpListChangedPollFromEffectHostOn(process.env);
  if (mcpListChangedPollFromHost.notice) startupNotices.push(mcpListChangedPollFromHost.notice);
  const codeModeFromHost = applyCodeModeEffectHostFromEffectHostOn(process.env);
  if (codeModeFromHost.notice) startupNotices.push(codeModeFromHost.notice);

  let cachedReconcileBarrier =
    process.env.HZ_R170_SQLITE_BARRIER !== "0"
      ? await kernel.checkReconcileBarrier()
      : { blocked: false, unresolvedCount: 0, unresolvedIds: [] as string[] };
  let barrierRefreshInFlight: Promise<void> | undefined;
  const refreshReconcileBarrier = (): void => {
    if (process.env.HZ_R170_SQLITE_BARRIER !== "1" || barrierRefreshInFlight !== undefined) return;
    barrierRefreshInFlight = kernel
      .checkReconcileBarrier()
      .then((status) => {
        cachedReconcileBarrier = status;
      })
      .catch((err) => {
        if (process.env.HZ_R170_SQLITE_BARRIER !== "0") {
          cachedReconcileBarrier = {
            blocked: true,
            unresolvedCount: 0,
            unresolvedIds: [],
            reason: `reconcile.gate refresh error: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      })
      .finally(() => {
        barrierRefreshInFlight = undefined;
      });
  };
  store.setReconcileBarrierCheck(() => {
    refreshReconcileBarrier();
    return cachedReconcileBarrier;
  });

  // An absent, crashed or pin-rejected kernel is UNTRUSTED: guard decisions
  // still run (contract-identical), but there is no OS-level process boundary.
  // Unless the caller explicitly opted in, the only honest posture is
  // read-only — a warning alone would still let the model write and shell.
  // EffectHost-on + untrusted: ignore --allow-untrusted (would reopen ambient Bun
  // under a kernel-routing claim).
  let allowUntrusted = opts?.allowUntrusted === true;
  if (allowUntrusted && kernelMode !== "trusted" && effectHostKernelMode(process.env) !== "off") {
    allowUntrusted = false;
    startupNotices.push(
      "[effect-host-kernel] --allow-untrusted ignored while EffectHost is on; untrusted kernel stays read-only (ambient Bun mutations under a routing claim are refused)",
    );
  }
  const untrustedReadOnly = kernelMode !== "trusted" && !allowUntrusted;
  const effectivePermissionMode: PermissionMode = untrustedReadOnly
    ? "read-only"
    : opts?.permissionMode ?? config.permissionMode;

  let session: SessionInfo | null = null;
  const wantId = typeof opts?.sessionId === "string" && opts.sessionId !== "" ? opts.sessionId : undefined;
  if (wantId !== undefined) {
    // Resume-by-id (or unambiguous prefix): open exactly the requested session.
    // Fail closed if missing or ambiguous rather than silently retargeting.
    const resolved = store.resolveSession(wantId);
    if (resolved.ambiguous && resolved.ambiguous.length > 1) {
      store.close();
      await kernel.close().catch(() => undefined);
      throw new Error(`ambiguous session prefix ${wantId}: matches ${resolved.ambiguous.join(", ")}`);
    }
    session = resolved.session ?? null;
    if (!session) {
      store.close();
      await kernel.close().catch(() => undefined);
      throw new Error(`no session ${wantId} in this workspace`);
    }
  }
  if (!session && opts?.continueSession) session = store.latestSession();
  const initialMode = effectivePermissionMode;
  if (!session) session = store.createSession("New chat", { permissionMode: initialMode });

  // Crash-recovery on open is TWO complementary repairs, not one — see external
  // audit finding 2 and the dsh ToolCallRecovery reference. A run killed between
  // "append the assistant message with its tool calls" and "append the tool
  // result" leaves two distinct kinds of damage, and each mechanism heals one:
  //
  //   - repairDanglingToolCalls repairs the TRANSCRIPT: an assistant tool call
  //     with no following tool result is answered with a synthetic UNKNOWN
  //     result (the dsh ToolCallRecovery pairing invariant). Without it every
  //     real provider refuses to replay the history and the session is bricked.
  //
  //   - recoverInterrupted settles the ADMISSION FIFO: a 'running' row left by
  //     the killed turn becomes 'unknown' (evidence 'interrupted'), which HALTS
  //     its followers instead of silently replaying a turn whose effect may or
  //     may not have happened.
  //
  // EXCLUSIVITY (external audit, HIGH): both repairs MUTATE the transcript/queue,
  // so neither may run while another live hzcode process owns the session. The
  // owner lease is acquired FIRST (session-owner.ts). A live owner refuses the
  // open with SessionOwnedError and touches nothing; a provably dead owner
  // (different boot id, dead pid, reused pid start-ticks) is taken over, and
  // only then do the two idempotent repairs run. A resumed server session
  // (FEAT-003) and a fresh one both go through this same entry point.
  const reexecTail = process.env.HZ_REEXECUTE_UNPAIRED_TOOL_TAIL === "1";
  let claim: ReturnType<typeof claimSessionForRecovery>;
  try {
    claim = claimSessionForRecovery(store, session.id, { reexecTail });
  } catch (err) {
    store.close();
    await kernel.close().catch(() => undefined);
    throw err;
  }
  const sessionOwner = claim.lease;
  const repaired = claim.repaired;
  const interrupted = claim.interrupted;

  // EffectHost trusted/sandbox/default already applied above (before allowUntrusted).
  const productNetnsDefault = applyProductNetnsCapableDefault(process.env, {
    kernelTrusted: kernelMode === "trusted",
  });
  if (productNetnsDefault.notice) startupNotices.push(productNetnsDefault.notice);
  const productGuardG1WireDefault = applyProductGuardG1WireDefault(process.env, {
    kernelTrusted: kernelMode === "trusted",
  });
  if (productGuardG1WireDefault.notice) startupNotices.push(productGuardG1WireDefault.notice);
  startupNotices.push(guardG1WireStartupNotice(process.env));
  const reconcileSpineDefault = applyReconcileBlockSpineDefault(process.env);
  if (reconcileSpineDefault.notice) startupNotices.push(reconcileSpineDefault.notice);

  const effectLedger = new WorkspaceEffectLedger(workspace, session.id);
  const effectHost = new EffectHost(effectLedger);
  // Hydrate only records belonging to this session so a brand-new chat never
  // inherits stale UNKNOWN effects from unrelated earlier sessions.
  const loadedLedger = loadEffectLedger(workspace);
  effectHost.hydrate(
    loadedLedger.records.filter((r) => r.sessionId === session.id),
  );

  const rawBudget: RunBudget = { ...(config.budget ?? {}), ...(opts?.budget ?? {}) };

  impl = new HzRuntimeImpl({
    workspace,
    config,
    model,
    provider,
    store,
    session,
    kernel,
    permissionMode: effectivePermissionMode,
    untrustedReadOnly,
    // NF-073: steps stay capped at MAX_PROVIDER_CALLS unless the environment or
    // the caller set a budget; 0 (explicit) = unlimited, per dimension.
    budget: {
      maxSteps: rawBudget.maxSteps !== undefined ? rawBudget.maxSteps : MAX_PROVIDER_CALLS,
      maxTokens: rawBudget.maxTokens ?? 0,
      maxWallMs: rawBudget.maxWallMs ?? 0,
    },
    effectHost,
    sessionOwner,
  });
  // E-4: `--restore` / `restoreFromTranscript` seeds the conversation into the
  // opened session's store from a Markdown transcript. FAIL-CLOSED: a missing
  // or unreadable transcript seeds nothing and emits a clear notice instead;
  // the session simply starts with its stored history. A successful restore
  // replaces that history and materialises the default-path transcript at the
  // restored cursor so per-event append does not duplicate restored messages.
  if (opts?.restoreFromTranscript !== undefined && opts.restoreFromTranscript !== false) {
    const restorePath =
      typeof opts.restoreFromTranscript === "string" ? opts.restoreFromTranscript : undefined;
    const restored = resumeMessagesFromMarkdownTranscript({
      workspace,
      sessionId: session.id,
      ...(restorePath !== undefined ? { path: restorePath } : {}),
    });
    if (!restored.ok || restored.messages.length === 0) {
      impl.note(
        !restored.ok
          ? `could not restore Markdown transcript from ${restored.path}: ` +
              (restored.missing ? "file not found" : (restored.error ?? "unreadable")) +
              "; starting with the stored session history"
          : `Markdown transcript ${restored.path} had no messages to restore`,
      );
    } else {
      store.truncateMessages(session.id, 0);
      for (const msg of restored.messages) store.appendMessage(session.id, msg);
      // Under-admission (ruling 575): Guard before rewriting the state transcript.
      if (await impl.ensureTranscriptWriteAdmitted()) {
        if (kernel.mode === "trusted") {
          await syncMarkdownTranscriptGuarded(kernel, {
            workspace,
            sessionId: session.id,
            history: store.history(session.id),
            meta: { title: session.title, model },
          });
        } else {
          syncMarkdownTranscript({
            workspace,
            sessionId: session.id,
            history: store.history(session.id),
            meta: { title: session.title, model },
          });
        }
      } else if (impl.transcriptWriteRefuseReason !== "") {
        impl.note(`markdown transcript refused: ${impl.transcriptWriteRefuseReason}`);
      }
      impl.note(
        `restored ${restored.messages.length} message(s) from Markdown transcript ${restored.path}`,
      );
    }
  }
  try {
    await impl.logSessionStart();
    await impl.attachEffectLedger();
  } catch (err) {
    // A failed bootstrap must not leave the lease (and its heartbeat) behind
    // for a caller that survives the error; the exit hook remains the net for
    // failures outside this block.
    sessionOwner.release();
    await kernel.close().catch(() => undefined);
    store.close();
    throw err;
  }
  for (const message of startupNotices) impl.note(message);
  if (config.permissionModeRejected !== undefined) {
    impl.note(`config permissionMode ignored: ${config.permissionModeRejected}`);
  }
  if (impl.kernelMode === "untrusted") {
    // Ruling 33: the mode is first-class. Coming up without a trusted Rust
    // kernel gets exactly ONE prominent notice, delivered on the first turn
    // (note() queues it when nothing is running — the same path kernel
    // mode-change notes use). The wording is honest about what parity does and
    // does not cover: guard decisions are pinned to the kernel's by
    // tests/core/interop.test.ts; the OS-level guarantees are what the
    // in-process fallback cannot give.
    const why = kernel.modeReason;
    impl.note(
      untrustedReadOnly
        ? `KERNEL UNTRUSTED — the kernel is untrusted (${why}). This session is READ-ONLY: write, edit, shell, spawn, MCP tools and code_mode are refused. ` +
            "Guard decisions are contract-identical (interop-pinned), but there is no OS-level process boundary. " +
            "Restart with --allow-untrusted ONLY if you accept that risk."
        : `KERNEL UNTRUSTED — the kernel is untrusted (${why}). --allow-untrusted was passed, so the permission mode ${effectivePermissionMode} was left to your settings; ` +
            "guard decisions are contract-identical (interop-pinned), but OS-level process supervision, file locking and " +
            "the supervised-kill ladder are weaker in this mode.",
    );
  }
  if (untrustedReadOnly && opts?.permissionMode !== undefined && opts.permissionMode !== "read-only") {
    impl.note(
      `permission mode ${opts.permissionMode} was narrowed to read-only because the kernel is untrusted (use --allow-untrusted to opt out)`,
    );
  }
  if (repaired.repaired > 0) {
    impl.note(
      `repaired ${repaired.repaired} interrupted tool call(s) left by a run that was killed mid-execution ` +
        `(${repaired.calls.join(", ")}) — each was answered with UNKNOWN; verify the real state before trusting it`,
    );
  }
  if (interrupted.length > 0) {
    // The admission side of the same crash: a turn that was 'running' when the
    // process died is recovered by the owner lease and dropped so the next
    // prompt can start. The interrupted input is never replayed.
    impl.note(
      `abandoned ${interrupted.length} interrupted admission row(s) left 'running' by a killed run ` +
        `(${interrupted.join(", ")}) — each is now 'cancelled' (evidence 'interrupted; resolve:drop') and will never be replayed`,
    );
  }
  // MCP servers: user-config only, spawned via the spawn-kind admission, and
  // reaped by close(). Starting them never fails the session.
  impl.wireDefaultModelsCatalogPoll();
  impl.beginAnthropicCacheKeepalive(
    startAnthropicCacheKeepalive({
      onNotice: (message) => impl!.note(message),
      onMeasure: () => {
        if (impl!.providerName !== "anthropic") return undefined;
        const msgs = impl!.history();
        if (msgs.length === 0) return undefined;
        return formatCacheablePrefixMeasure(measureCacheablePrefix(msgs));
      },
      // Live 1-token warming re-send (ruling **1274**, HorizonCode steal). Refused
      // while a turn is in flight, for non-Anthropic providers, and while a
      // spend limit is configured (ping spend would bypass the spend ledger).
      ping: buildAnthropicCacheKeepalivePing({
        provider: () => impl!.providerInstance,
        model: () => impl!.model,
        system: () =>
          systemPrompt(impl!.workspace, new Date(), {
            tools: toolSpecs(session.id).map((spec) => spec.name),
            kernelMode: impl!.kernelMode,
            planMode: impl!.planMode(),
          }),
        messages: () => impl!.history(),
        tools: () => toolSpecs(session.id),
        canPing: () =>
          impl!.providerName === "anthropic" &&
          !impl!.turnInFlight() &&
          spendLimitMicroFromEnv() === 0,
      }),
      maxPings: parseAnthropicCacheKeepaliveMaxPings(),
    }),
  );
  impl.beginAutoDreamIdleHook(maybeScheduleAutoDream(workspace, { env: process.env, kernel }));
  // Parked-Ask bridge (ruling **1296**): only when the kernel park is armed.
  if (egressParkAskEnabled(process.env)) impl.beginEgressParkBridge();
  // Automation scheduler (ruling **1298**): opt-in via HZ_AUTOMATION=1; jobs
  // run through this runtime's send path with ambient approval defaults.
  if ((process.env.HZ_AUTOMATION ?? "").trim() === "1") {
    const scheduler = createAutomationScheduler({
      workspace,
      executor: makeAutomationPromptExecutor((text, cb) => impl!.send(text, cb)),
      onNotice: (message) => impl!.note(message),
    });
    scheduler.start();
    impl.beginAutomationScheduler(() => scheduler.stop());
  }
  const savedGrants = await hydrateSavedGrants(kernel, workspace, session.id, SESSION_LEASE_TTL_MS);
  if (savedGrants > 0) {
    impl.note(
      `restored ${savedGrants} saved allow(s) from saved-allows.json as session grants (exact targets; ${Math.max(1, Math.round(SESSION_LEASE_TTL_MS / 60_000))}m TTL each)`,
    );
  }
  if (durableTodosEnabled(process.env)) {
    if (durableAutoMergeEnabled(process.env)) {
      const auto = await maybeAutoMergeDurableOnBranchChange(workspace);
      if (auto.refused !== undefined) {
        impl.note(`durable todo auto-merge skipped — ${auto.refused}`);
      } else if (auto.merged > 0 && auto.fromBranch !== undefined) {
        impl.note(
          `merged ${auto.merged} durable todo(s) from branch ${auto.fromBranch} after branch change (HZ_TODO_DURABLE_AUTOMERGE=1)`,
        );
      }
    }
    const open = hydrateTodosFromDurable(workspace, session.id);
    if (open > 0) {
      impl.note(`restored ${open} open todo(s) from handoffs.db for this branch (HZ_TODO_DURABLE=1)`);
    }
  }
  return impl;
}

/** Register the process-wide approval handler (used by every runtime). */
export function setApprovalHandler(fn: ApprovalHandler): void {
  setProcessApprovalHandler(fn);
}

/** Register the process-wide `ask_user` handler (used when a runtime has no instance hook). */
export function setAskUserHandler(fn: import("../contracts").AskUserHandler): void {
  setProcessAskUserHandler(fn);
}

export { getApprovalHandler, getAskUserHandler } from "./loop";
export { loadConfig, describeConfig, missingKey, DEFAULT_MODELS, builtinDefaultModel } from "./config";
export type { HzConfig, ProviderName } from "./config";
export {
  loadCatalog,
  curatedCatalog,
  decodeCatalog,
  decodeModel,
  validateCatalog,
  loadSnapshotFile,
  fetchLiveCatalog,
  catalogDefaultModel,
  catalogModel,
  catalogWindow,
  catalogCachePath,
  readCatalogCache,
  writeCatalogCache,
  MINIMUM_PROVIDERS,
  CATALOG_PATH,
  DEFAULT_CATALOG_SOURCE,
} from "./catalog/catalog";
export type { Catalog, LoadedCatalog, CatalogModel, CatalogProvider, CatalogSource, ModelCapabilities, ModelCost } from "./catalog/catalog";
export {
  negotiateAcceptsSettings,
  negotiateReasoningEffort,
  parseCheckModelAcceptsSettingsFlag,
  resolveCatalogAcceptsSettings,
  NEGOTIABLE_SETTINGS,
} from "./catalog/accepts-settings";
export type { NegotiableSetting, RequestedSettings, NegotiateAcceptsSettingsResult } from "./catalog/accepts-settings";
export { KernelClient, LocalKernel, resolveKernelBinary } from "./kernel";
export { SessionStore, type SessionInfo } from "./session";
export { SessionOwnedError } from "./session-owner";
export type { SessionOwnerRecord } from "./session-owner";
export { makeProvider, createMockProvider, createAnthropicProvider, createOpenAiProvider, createGoogleProvider, createOllamaProvider } from "./providers";
export { systemPrompt, MAX_PROVIDER_CALLS, HISTORY_LIMIT, MAX_CONSECUTIVE_FORMAT_ERRORS } from "./loop";
export { BudgetLedger, budgetCountdownLine, exitCodeFor } from "./loop";
export type { BudgetStop, BudgetCountdown } from "./loop";
export { listSkills, getSkill, skillsPromptSection, resolveSkillForMessage, activeSkillSection } from "./skills";
export { runNested, SUBAGENT_SYSTEM_PROMPT, clampSteps } from "./subagent";
export type { Skill } from "./skills";
export {
  buildStartupMemoryMap,
  maybeScheduleAutoDream,
  runAutoDream,
  shouldRunAutoDream,
  type AutoDreamGateDecision,
  type AutoDreamHandle,
  type AutoDreamRunOptions,
  type AutoDreamRunResult,
  type AutoDreamScheduleOptions,
  type StartupMemoryMapResult,
};
