/**
 * index.ts — the MCP manager (docs/09 §4.7 / R-tools-18/19/33, reduced form).
 *
 * One manager per runtime. `start(config, hooks)` connects every server named in
 * the config and registers its tools through the registry seam, so the model's
 * dispatch (`getTool`/`toolSpecs`) sees them like any other tool while policy
 * still decides each call as `mcp.invoke`. `stop()` reaps every child this
 * manager started, whatever state it is in.
 *
 * The one rule this module enforces before any server runs (mirroring
 * code_mode's spawn admission): starting a server is a `spawn`, and the
 * admission target names exactly which program —
 * `mcp <serverId> <sha256(command, args)[0..16]>` (the same reduced digest form
 * loop.ts uses for `code_mode`). Without it, adding an MCP server to a config
 * file would be a spawn path that never asked. `env` values are deliberately
 * NOT in the digest: a configured secret must not enter approval text or a
 * policy target. The check runs BEFORE the spawn; deny and decline both skip
 * the server, and the leftover entry is noticed, never silent.
 *
 * Reduced form, stated honestly, because the holes are the interesting part:
 *
 *  - User-config servers are always eligible. Workspace `mcp.json` merges only
 *    when digests match `trust.json` (rulings 105/113); an untrusted workspace
 *    cannot name a program that would then run with the user's authority.
 *  - A malformed entry is skipped with a notice; a failed connect is skipped
 *    with a notice. Neither stops the session.
 *  - `start` does not retry a failed initial connect: the human named the
 *    program, and a background retry of a program that never started is a
 *    surprise. A server that connected and later died gets the bounded
 *    in-client reconnect ladder (client.ts), not this loop.
 *  - A DOWN server's tools are unregistered (the client reports an empty list);
 *    a successful reconnect re-registers them. There is no tool-call replay.
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, watch, type FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import type { ApprovalRequest, GuardAction, GuardDecision } from "../../contracts";
import { canonicalJson, sha256Hex } from "../canon";
import { parseMcpServer, type McpConfig, type McpServerConfig } from "../config";
import { effectHostMcpAmbientSpawnRefusal } from "../effect-host-posture";
import { effectHostKernelMode, tryKernelMcpInvokeRoute } from "../effect-kernel-mutation-route";
import { guardEffectivelyAllows } from "../guard-g1-wire";
import type { KernelClient } from "../kernel";
import { kernelStateDir } from "../owned-spawn";
import {
  McpClient,
  McpProtocolError,
  McpTransportError,
  normalizeCallResult,
  parseResourcesList,
  parseToolsList,
  type McpClientOptions,
  type McpResourceInfo,
  type McpToolCaller,
} from "./client";
import { clearMcpTools, registerMcpTools } from "./registry";
import { McpResilienceCache, nextMcpColdStartRetry, savedMcpToolsKey, type McpRetryState } from "./resilience";
import {
  MCP_STATELESS_PROTOCOL_VERSION,
  McpStatelessHttpClient,
  sortMcpToolCatalog,
} from "./stateless-http";
/** What a manager needs from its host session. */
export interface McpManagerHooks {
  workspace: string;
  sessionId: string;
  /** When set, an present but untrusted workspace `mcp.json` emits a notice (v1 does not load it). */
  trustedWorkspaceHooks?: readonly string[];
  home?: string;
  /** Trusted kernel for EXTENDED listOnly schema register without ambient spawn (990). */
  kernel?: KernelClient;
  /** The host's guard (the session's GuardGate, or the kernel client directly). */
  guard: (action: GuardAction) => Promise<GuardDecision>;
  /** The host's approval handler; `action` names what is being approved. */
  approve: (req: ApprovalRequest, action?: GuardAction) => Promise<boolean>;
  onNotice: (message: string) => void;
}

/** Injectable limits/factory, for tests. */
export interface McpManagerOptions {
  connectTimeoutMs?: number;
  callTimeoutMs?: number;
  maxInFlight?: number;
  maxReconnects?: number;
  reconnectBaseMs?: number;
  /**
   * Background drainOnly poll interval for kernel-listed servers (1074 and 1095).
   * Zero disables. Default: HZ_MCP_LIST_CHANGED_POLL_MS, else 500 under
   * EffectHost-on via runtime default (1095), else 2000 when unset.
   * Still not a live push subscription.
   */
  listChangedPollMs?: number;
  /**
   * Kernel stamp-file push-wake for list_changed (1105). Undefined = resolve from
   * HZ_MCP_LIST_CHANGED_PUSH_WAKE / EffectHost-on default. Explicit false disables.
   * Event-driven refresh via fs.watch — still not a full MCP client subscription.
   */
  listChangedPushWake?: boolean;
  /** Configured server/tool destinations allowed to receive detokenized outbound PII args. */
  piiDetokenizeAllowlist?: readonly string[];
  /** Builds the client; tests substitute a fake transport here. */
  clientFactory?: (opts: McpClientOptions) => McpClient;
}

/** Exported for ruling 1096 evidence (EffectHost-on default poll when env unset). */
export function resolveListChangedPollMs(opts: McpManagerOptions = {}): number {
  if (typeof opts.listChangedPollMs === "number" && Number.isFinite(opts.listChangedPollMs)) {
    return Math.max(0, Math.floor(opts.listChangedPollMs));
  }
  const raw = (process.env.HZ_MCP_LIST_CHANGED_POLL_MS ?? "").trim();
  if (raw === "") {
    // Ruling 1095/1096: EffectHost-on defaults tighter drainOnly poll even if
    // createRuntime apply did not run (still not a live push).
    const mode = (process.env.HZ_EFFECT_HOST_KERNEL ?? "").trim().toLowerCase();
    if (mode === "require" || mode === "default" || mode === "1" || mode === "true" || mode === "yes" || mode === "opt-in") {
      return 500;
    }
    return 2_000;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 2_000;
  return Math.max(0, Math.floor(parsed));
}

function effectHostKernelOn(): boolean {
  const mode = (process.env.HZ_EFFECT_HOST_KERNEL ?? "").trim().toLowerCase();
  return (
    mode === "require" ||
    mode === "default" ||
    mode === "1" ||
    mode === "true" ||
    mode === "yes" ||
    mode === "opt-in"
  );
}

/**
 * Ruling 1105: push-wake defaults on under EffectHost-on when env unset.
 * Explicit `HZ_MCP_LIST_CHANGED_PUSH_WAKE=0` / opts.listChangedPushWake=false wins.
 */
export function resolveListChangedPushWake(opts: McpManagerOptions = {}): boolean {
  if (typeof opts.listChangedPushWake === "boolean") return opts.listChangedPushWake;
  const raw = (process.env.HZ_MCP_LIST_CHANGED_PUSH_WAKE ?? "").trim().toLowerCase();
  if (raw === "0" || raw === "false" || raw === "no" || raw === "off") return false;
  if (raw === "1" || raw === "true" || raw === "yes" || raw === "on") return true;
  return effectHostKernelOn();
}

/** Stamp dir under kernel state for `{serverId}.gen` wake files (1105). */
export function mcpListChangedStampDir(workspace: string): string {
  return path.join(kernelStateDir(workspace), "mcp-list-changed");
}

/**
 * Ruling **1211**: prepare stamp dir for fs.watch push-wake.
 * Under EffectHost-on, skip ambient Bun mkdir — kernel `create_dir_all` owns the
 * path when it stamps; watch only if the directory already exists. EffectHost-off
 * keeps the prototype mkdir so push-wake can arm without a prior kernel write.
 */
export function prepareMcpListChangedStampDir(workspace: string): string | undefined {
  const stampDir = mcpListChangedStampDir(workspace);
  if (effectHostKernelOn()) {
    return existsSync(stampDir) ? stampDir : undefined;
  }
  try {
    mkdirSync(stampDir, { recursive: true });
    return stampDir;
  } catch {
    return undefined;
  }
}

/**
 * Ruling 1132: only tools list_changed (or unknown/absent method) should
 * re-run tools/list. Resources/prompts advance sticky gen/method and notice —
 * matching ambient McpClient.handleNotification (1125).
 */
export function shouldRefreshKernelTools(
  method?: "tools" | "resources" | "prompts",
): boolean {
  return method === undefined || method === "tools";
}

function parseListChangedStamp(raw: string): {
  generation?: number;
  method?: "tools" | "resources" | "prompts";
} {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const genRaw = (lines[0] ?? "").trim();
  const parsed = Number(genRaw);
  const generation = Number.isFinite(parsed) ? Math.trunc(parsed) : undefined;
  const methodRaw = (lines[1] ?? "").trim();
  const method =
    methodRaw === "tools" || methodRaw === "resources" || methodRaw === "prompts"
      ? methodRaw
      : undefined;
  return {
    ...(generation !== undefined ? { generation } : {}),
    ...(method !== undefined ? { method } : {}),
  };
}

export type McpServerState = "connected" | "failed" | "down" | "stopped";

/** Prompt claim retained from kernel-listed `prompts/list` (**1230**; not a product invoke surface). */
export interface McpPromptInfo {
  name: string;
  description?: string;
}

export interface McpServerReport {
  serverId: string;
  state: McpServerState;
  tools: number;
  /** Set when the server never connected, or went down. */
  reason?: string;
  /**
   * Last applied sticky list_changed generation for kernel-listed servers (1100 and 1102).
   * Absent (or 0) when never refreshed from a generation stamp; still not live push.
   */
  listChangedGeneration?: number;
  /** Last drained list_changed family from kernel drainOnly (1130/1131). */
  listChangedMethod?: "tools" | "resources" | "prompts";
  /**
   * Last listOnly catalog kind stamped for kernel-listed servers (1135/1140/1148).
   * Absent until a resources/prompts/tools listOnly notice or tools refresh ran.
   */
  listKind?: "tools" | "resources" | "prompts";
  /**
   * Last retained `resources/list` claims for kernel-listed servers (**1230**).
   * Catalog retention only — not `resources/subscribe` / full MCP client subscription.
   */
  resources?: McpResourceInfo[];
  /**
   * Last retained `prompts/list` claims for kernel-listed servers (**1230**).
   * Catalog retention only — not prompt get/invoke product surface.
   */
  prompts?: McpPromptInfo[];
  /**
   * Ruling **1239**: always `unsupported` — catalog retention (**1230**) is not
   * `resources/subscribe` / live push. Present so status surfaces cannot imply
   * subscription from a retained `resources[]` list.
   */
  resourcesSubscribe?: "unsupported";
  /**
   * Ruling **1240**: always `unsupported` — retained `prompts[]` is not a live
   * prompts subscription / push surface.
   */
  promptsSubscribe?: "unsupported";
  /**
   * Ruling **1246**: always `unsupported` — tools registry + list_changed drain
   * is not a live tools/subscribe push surface.
   */
  toolsSubscribe?: "unsupported";
}

/** Cap retained catalog rows so list_changed churn cannot grow unbounded. */
const MCP_CATALOG_RETENTION_CAP = 256;

/**
 * Ruling 1250: live MCP push subscribe (resources/prompts/tools) is not
 * supported. Catalog retention + list_changed drain/poll (998/1230/1239/1240/1246)
 * must not be read as a client subscription. Always false until a real
 * push-subscribe OwnerLog path exists.
 */
export function mcpLivePushSubscribeIsSupported(): boolean {
  return false;
}

/** Reduced prompts/list claims (name + optional description); junk rows skipped. */
function parsePromptsListClaims(result: unknown): McpPromptInfo[] {
  if (result === null || typeof result !== "object" || Array.isArray(result)) return [];
  const list = (result as { prompts?: unknown }).prompts;
  if (!Array.isArray(list)) return [];
  const out: McpPromptInfo[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const raw = item as Record<string, unknown>;
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    if (name === "" || seen.has(name)) continue;
    seen.add(name);
    out.push({
      name,
      description: typeof raw.description === "string" ? raw.description : undefined,
    });
  }
  return out;
}

interface ServerRecord {
  config: McpServerConfig;
  client: McpClient | undefined;
  statelessClient?: McpStatelessHttpClient;
  cacheKey?: string;
  coldStartRetry?: McpRetryState;
  coldStartRetryTimer?: ReturnType<typeof setTimeout>;
  state: McpServerState;
  reason: string | undefined;
  /** The registered tool count at the last update, for the report. */
  tools: number;
  /**
   * Last sticky list_changed generation applied to registered schemas (1100).
   * Poll/oneshot skip re-list when the kernel generation has not advanced.
   */
  listChangedGeneration: number;
  /** Last drained list_changed family (1130/1131). */
  listChangedMethod?: "tools" | "resources" | "prompts";
  /** Last listOnly catalog kind (1135/1148). */
  listKind?: "tools" | "resources" | "prompts";
  /** Last retained resources catalog (**1230**). */
  resources?: McpResourceInfo[];
  /** Last retained prompts catalog (**1230**). */
  prompts?: McpPromptInfo[];
}

/**
 * The admission a connect performs, per server: one `spawn` for the program,
 * naming exactly which one. The target is the mirror of code_mode's
 * `spawn code_mode <digest16>` — same kind, same digest length, same
 * fail-closed shape when the guard is unreachable.
 */
export function mcpSpawnAction(server: McpServerConfig): GuardAction {
  const programDigest =
    server.url !== undefined
      ? sha256Hex(canonicalJson({ url: server.url })).slice(0, 16)
      : sha256Hex(canonicalJson({ command: server.command, args: server.args ?? [] })).slice(0, 16);
  return { kind: "spawn", target: `mcp ${server.id} ${programDigest}` };
}

/**
 * P0-1 / ruling **991**: McpToolCaller that oneshots kernel mcp.invoke
 * (tools/call) under EXTENDED — no ambient Bun child. Used when schemas were
 * registered via kernel listOnly (**990**).
 */
export function makeKernelMcpOneshotCaller(args: {
  kernel: KernelClient;
  workspace: string;
  sessionId: string;
  serverId: string;
  command: string[];
  env?: Record<string, string>;
  cwd?: string;
  /**
   * Fired after a successful call when the kernel drained list_changed (998).
   * Generation (1100) lets callers skip refresh when sticky gen has not advanced.
   * Method (1130/1131) names tools|resources|prompts when the kernel stamped it.
   */
  onListChanged?: (info?: {
    generation?: number;
    method?: "tools" | "resources" | "prompts";
  }) => void | Promise<void>;
}): McpToolCaller {
  return {
    async callTool(name, toolArgs) {
      if ((process.env.HZ_EFFECT_HOST_KERNEL_EXTENDED ?? "").trim() !== "1") {
        throw new McpTransportError(
          args.serverId,
          `kernel oneshot MCP caller requires HZ_EFFECT_HOST_KERNEL_EXTENDED=1 (${args.serverId}:${name})`,
        );
      }
      const effectId = `mcp-oneshot-${args.serverId}-${name}-${Date.now().toString(36)}`;
      const routed = await tryKernelMcpInvokeRoute(
        args.kernel,
        args.workspace,
        effectId,
        {
          serverId: args.serverId,
          toolName: name,
          args: toolArgs ?? {},
          command: args.command,
          persist: true,
          ...(args.env !== undefined ? { env: args.env } : {}),
          ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
        },
        { sessionId: args.sessionId, admittedByLoop: true },
      );
      if (routed === undefined) {
        throw new McpTransportError(
          args.serverId,
          `kernel mcp.invoke oneshot unavailable for ${args.serverId}:${name}`,
        );
      }
      if (!routed.result.ok) {
        throw new McpTransportError(
          args.serverId,
          routed.result.error ?? routed.result.output ?? `kernel mcp.invoke failed for ${args.serverId}:${name}`,
        );
      }
      if (routed.listChanged === true && args.onListChanged !== undefined) {
        try {
          const info =
            routed.listChangedGeneration !== undefined || routed.listChangedMethod !== undefined
              ? {
                  ...(routed.listChangedGeneration !== undefined
                    ? { generation: routed.listChangedGeneration }
                    : {}),
                  ...(routed.listChangedMethod !== undefined
                    ? { method: routed.listChangedMethod }
                    : {}),
                }
              : undefined;
          await args.onListChanged(info);
        } catch {
          /* refresh failure keeps prior schemas; next manual refresh can recover */
        }
      }
      if (routed.mcpResult !== undefined) return normalizeCallResult(routed.mcpResult);
      return { isError: false, text: routed.result.output, raw: routed.result.output };
    },
  };
}

export class McpManager {
  private readonly servers = new Map<string, ServerRecord>();
  private readonly resilienceCache = new McpResilienceCache();
  private readonly opts: McpManagerOptions;
  private hooks: McpManagerHooks | undefined;
  private started = false;
  private listChangedPollTimer: ReturnType<typeof setInterval> | undefined;
  private listChangedPollInFlight = false;
  private listChangedPushWatcher: FSWatcher | undefined;
  private listChangedPushWakeInFlight = false;

  constructor(opts: McpManagerOptions = {}) {
    this.opts = opts;
  }

  private clearColdStartRetryTimer(record: ServerRecord): void {
    if (record.coldStartRetryTimer !== undefined) {
      clearTimeout(record.coldStartRetryTimer);
      record.coldStartRetryTimer = undefined;
    }
  }

  private scheduleColdStartRetry(record: ServerRecord, hooks: McpManagerHooks): void {
    this.clearColdStartRetryTimer(record);
    if (record.coldStartRetry === undefined || record.state === "stopped") return;
    const delayMs = Math.max(0, record.coldStartRetry.retryAt - Date.now());
    const timer = setTimeout(() => {
      record.coldStartRetryTimer = undefined;
      if (record.state === "stopped" || this.servers.get(record.config.id) !== record) return;
      void this.connectHttpServer(record.config, hooks, record);
    }, delayMs);
    if (typeof (timer as { unref?: () => void }).unref === "function") {
      (timer as { unref: () => void }).unref();
    }
    record.coldStartRetryTimer = timer;
  }

  /**
   * Connect every configured server and register its tools. Never throws for a
   * server-level failure: each one becomes a notice and a report entry.
   */
  async start(config: McpConfig | undefined, hooks: McpManagerHooks): Promise<McpManager> {
    if (this.started) return this;
    this.started = true;
    this.hooks = hooks;
    const servers = Array.isArray(config?.servers) ? config.servers : [];
    for (const reason of config?.rejected ?? []) {
      hooks.onNotice(`mcp: skipped a malformed server entry — ${reason}`);
    }
    if (servers.length === 0) return this;
    let index = 0;
    for (const value of servers) {
      // Re-validate defensively: the manager may be started with a hand-built
      // config object, and a bad entry must be a skip, never a crash.
      const parsed = parseMcpServer(value, index);
      index += 1;
      if (typeof parsed === "string") {
        hooks.onNotice(`mcp: skipped a malformed server entry — ${parsed}`);
        continue;
      }
      if (this.servers.has(parsed.id)) {
        hooks.onNotice(`mcp: skipped server ${parsed.id}: a server with that id is already configured`);
        continue;
      }
      await this.connectServer(parsed, hooks);
    }
    this.ensureListChangedPoll();
    this.ensureListChangedPushWake();
    return this;
  }

  /**
   * Admit the MCP spawn target via the host guard/approval. Returns an error
   * reason when the server must not start; undefined when admitted.
   */
  private async admitSpawn(server: McpServerConfig, hooks: McpManagerHooks): Promise<string | undefined> {
    const action = mcpSpawnAction(server);
    let decision: GuardDecision;
    try {
      decision = await hooks.guard(action);
    } catch (err) {
      return `guard unavailable (${err instanceof Error ? err.message : String(err)})`;
    }
    if (decision.decision === "deny") {
      return `DENIED by policy (${decision.reason ?? action.kind})`;
    }
    if (decision.decision === "ask" && !guardEffectivelyAllows(decision)) {
      let approved = false;
      try {
        approved = await hooks.approve(
          { title: `start MCP server ${server.id}`, detail: action.target, kind: action.kind },
          action,
        );
      } catch {
        approved = false;
      }
      if (!approved) return "approval unavailable or declined";
    }
    return undefined;
  }

  /**
   * P0-1 / ruling **990**: under EffectHost ambient MCP spawn refuse + EXTENDED,
   * oneshot kernel tools/list and register schemas with no ambient Bun client.
   * Execute stays on the loop refuse-path kernel oneshot (**987**).
   */
  private async tryKernelListRegister(
    server: McpServerConfig,
    hooks: McpManagerHooks,
    record: ServerRecord,
    spawnRefusal: string,
  ): Promise<boolean> {
    if ((process.env.HZ_EFFECT_HOST_KERNEL_EXTENDED ?? "").trim() !== "1") return false;
    const kernel = hooks.kernel;
    if (kernel === undefined) return false;
    try {
      if ((await kernel.start()) !== "trusted") return false;
    } catch {
      return false;
    }

    const admitFail = await this.admitSpawn(server, hooks);
    if (admitFail !== undefined) {
      record.reason = admitFail;
      hooks.onNotice(`mcp: server ${server.id} not started — ${admitFail}`);
      return true;
    }

    const command = [server.command, ...(Array.isArray(server.args) ? server.args.map(String) : [])];
    if (command.some((part) => part.trim() === "")) {
      record.reason = spawnRefusal;
      hooks.onNotice(`mcp: server ${server.id} not started — ${spawnRefusal}`);
      return true;
    }

    const listEffectId = `mcp-list-${server.id}-${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;
    const routed = await tryKernelMcpInvokeRoute(
      kernel,
      hooks.workspace,
      listEffectId,
      {
        serverId: server.id,
        toolName: "*list*",
        listOnly: true,
        persist: true,
        command,
        ...(server.env !== undefined ? { env: server.env } : {}),
        ...(typeof server.cwd === "string" && server.cwd.trim() !== "" ? { cwd: server.cwd.trim() } : {}),
      },
      { sessionId: hooks.sessionId, admittedByLoop: true },
    );
    if (routed === undefined || !routed.result.ok || routed.mcpResult === undefined) {
      // Refresh must not clobber a prior successful kernel-listed snapshot.
      if (record.state === "connected" && record.tools > 0 && (record.reason?.includes("kernel-listed") ?? false)) {
        hooks.onNotice(
          `mcp: server ${server.id} kernel list refresh failed — keeping prior oneshot snapshot`,
        );
        return false;
      }
      record.reason = `${spawnRefusal}; kernel listOnly unavailable`;
      hooks.onNotice(`mcp: server ${server.id} not started — ${record.reason}`);
      return true;
    }

    let tools;
    try {
      tools = parseToolsList(routed.mcpResult, server.id);
    } catch (err) {
      const detail =
        err instanceof McpProtocolError
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);
      record.reason = `${spawnRefusal}; kernel list parse failed (${detail})`;
      hooks.onNotice(`mcp: server ${server.id} not started — ${record.reason}`);
      return true;
    }

    const caller = makeKernelMcpOneshotCaller({
      kernel,
      workspace: hooks.workspace,
      sessionId: hooks.sessionId,
      serverId: server.id,
      command,
      ...(server.env !== undefined ? { env: server.env } : {}),
      ...(typeof server.cwd === "string" && server.cwd.trim() !== ""
        ? { cwd: server.cwd.trim() }
        : {}),
      onListChanged: async (info) => {
        const current = this.servers.get(server.id);
        if (current !== undefined && info?.method !== undefined) {
          current.listChangedMethod = info.method;
        }
        if (
          current !== undefined &&
          typeof info?.generation === "number" &&
          info.generation <= current.listChangedGeneration
        ) {
          return;
        }
        // Ruling 1132/1135: resources/prompts advance sticky state without tools/list;
        // still kind-list + notice the matching catalog.
        if (!shouldRefreshKernelTools(info?.method)) {
          if (current !== undefined && typeof info?.generation === "number") {
            current.listChangedGeneration = info.generation;
          }
          hooks.onNotice(
            `mcp: server ${server.id} list_changed ${info?.method ?? "unknown"} noticed (no tools re-list; 1132; push still not live)`,
          );
          if (info?.method === "resources" || info?.method === "prompts") {
            await this.noticeKernelListedCatalog(server.id, info.method);
          }
          this.kickListChangedPollSoon();
          return;
        }
        const refreshed = await this.refreshKernelListed(server.id);
        if (refreshed) {
          if (current !== undefined && typeof info?.generation === "number") {
            current.listChangedGeneration = info.generation;
          }
          hooks.onNotice(
            `mcp: server ${server.id} schemas refreshed after kernel list_changed drain (998/1074/1100; push still not live)`,
          );
          // Ruling 1104: nudge peer kernel-listed servers without waiting
          // for the next poll interval (still not live push).
          this.kickListChangedPollSoon();
        }
      },
    });
    registerMcpTools(server.id, tools, caller, {
      kernelOneshot: true,
      ...(this.opts.piiDetokenizeAllowlist
        ? { piiDetokenizeAllowlist: this.opts.piiDetokenizeAllowlist }
        : {}),
    });
    record.state = "connected";
    // Kernel-persisted stdio session (996/998/1074/1100): list_changed
    // drained on RPC + background drainOnly poll with sticky generation —
    // still not a live push.
    record.reason = `kernel-listed persisted (no ambient spawn; list_changed polled on invoke+interval; push not live; ${spawnRefusal})`;
    record.tools = tools.length;
    if (typeof routed.listChangedGeneration === "number") {
      record.listChangedGeneration = routed.listChangedGeneration;
    }
    if (routed.listChangedMethod !== undefined) {
      record.listChangedMethod = routed.listChangedMethod;
    }
    // Ruling 1148: tools/list register stamps report listKind=tools.
    record.listKind = "tools";
    hooks.onNotice(
      `mcp: server ${server.id} kernel-listed (${tools.length} tool(s); ambient spawn refused; persisted stdio session — list_changed polled on invoke+interval; push not live)`,
    );
    if (tools.length === 0) {
      hooks.onNotice(`mcp: server ${server.id} listed no callable tools`);
    }
    return true;
  }

  /** Streamable HTTP connect (ruling **1292**): same registry wiring as stdio, no child process. */
  private async connectHttpServer(
    server: McpServerConfig,
    hooks: McpManagerHooks,
    record: ServerRecord,
  ): Promise<void> {
    if (server.url !== undefined) {
      record.cacheKey = savedMcpToolsKey({
        type: "remote",
        workspaceId: hooks.workspace,
        url: server.url,
        headers: server.headers,
      });
    }
    const useStateless =
      (process.env.HZ_MCP_STATELESS_HTTP ?? "").trim() === "1" ||
      server.headers?.["MCP-Protocol-Version"] === MCP_STATELESS_PROTOCOL_VERSION;
    if (useStateless && server.url !== undefined && this.opts.clientFactory === undefined) {
      const stateless = new McpStatelessHttpClient({
        serverId: server.id,
        endpointUrl: server.url,
        headers: server.headers,
        timeoutMs: this.opts.callTimeoutMs,
      });
      record.statelessClient = stateless;
      try {
        const listed = await stateless.listTools({ timeoutMs: this.opts.connectTimeoutMs });
        const sortedTools = sortMcpToolCatalog(listed.tools);
        registerMcpTools(
          server.id,
          sortedTools,
          stateless,
          this.opts.piiDetokenizeAllowlist
            ? { piiDetokenizeAllowlist: this.opts.piiDetokenizeAllowlist }
            : undefined,
        );
        if (record.cacheKey !== undefined) {
          this.resilienceCache.setListing(record.cacheKey, {
            updated: Date.now(),
            tools: sortedTools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
            })),
          });
          this.resilienceCache.recordSuccess(record.cacheKey);
        }
        record.tools = sortedTools.length;
        record.state = "connected";
        record.reason = undefined;
        record.coldStartRetry = undefined;
        this.clearColdStartRetryTimer(record);
        hooks.onNotice(`mcp: server ${server.id} connected stateless (${sortedTools.length} tool(s))`);
      } catch (err) {
        record.reason = err instanceof Error ? err.message : String(err);
        if (record.cacheKey !== undefined) {
          const cached = this.resilienceCache.getListing(record.cacheKey);
          if (cached !== undefined && record.tools === 0 && cached.tools.length > 0) {
            registerMcpTools(
              server.id,
              cached.tools.map((tool) => ({
                name: tool.name,
                description: tool.description ?? "",
                inputSchema: tool.inputSchema,
              })),
              stateless,
              this.opts.piiDetokenizeAllowlist
                ? { piiDetokenizeAllowlist: this.opts.piiDetokenizeAllowlist }
                : undefined,
            );
            record.tools = cached.tools.length;
          }
          record.coldStartRetry = this.resilienceCache.recordFailure(
            record.cacheKey,
            "cold-start",
            Date.now(),
          );
        } else {
          record.coldStartRetry = nextMcpColdStartRetry(record.coldStartRetry, Date.now());
        }
        this.scheduleColdStartRetry(record, hooks);
        hooks.onNotice(`mcp: server ${server.id} failed to connect — ${record.reason}`);
      }
      return;
    }
    const factory = this.opts.clientFactory ?? ((opts: McpClientOptions) => new McpClient(opts));
    let client: McpClient;
    try {
      client = factory({
        serverId: server.id,
        url: server.url,
        headers: server.headers,
        stateDir: kernelStateDir(hooks.workspace),
        connectTimeoutMs: this.opts.connectTimeoutMs,
        callTimeoutMs: this.opts.callTimeoutMs,
        maxInFlight: this.opts.maxInFlight,
        onTools: (_serverId, tools) => {
          const sortedTools = sortMcpToolCatalog(tools);
          registerMcpTools(
            server.id,
            sortedTools,
            client,
            this.opts.piiDetokenizeAllowlist
              ? { piiDetokenizeAllowlist: this.opts.piiDetokenizeAllowlist }
              : undefined,
          );
          if (record.cacheKey !== undefined) {
            this.resilienceCache.setListing(record.cacheKey, {
              updated: Date.now(),
              tools: sortedTools.map((tool) => ({
                name: tool.name,
                description: tool.description,
                inputSchema: tool.inputSchema,
              })),
            });
          }
          record.tools = sortedTools.length;
        },
        onDown: (_serverId, error) => {
          record.state = "down";
          record.reason = error.message;
          hooks.onNotice(`mcp: server ${server.id} is down — ${error.message}`);
        },
        onNotice: (message) => hooks.onNotice(message),
      });
    } catch (err) {
      record.reason = err instanceof Error ? err.message : String(err);
      hooks.onNotice(`mcp: server ${server.id} not started — ${record.reason}`);
      return;
    }
    record.client = client;
    try {
      await client.connect();
      if (record.cacheKey !== undefined) {
        const sortedTools = sortMcpToolCatalog(client.tools);
        this.resilienceCache.setListing(record.cacheKey, {
          updated: Date.now(),
          tools: sortedTools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        });
        this.resilienceCache.recordSuccess(record.cacheKey);
      }
      record.state = "connected";
      record.reason = undefined;
      record.coldStartRetry = undefined;
      this.clearColdStartRetryTimer(record);
      hooks.onNotice(`mcp: server ${server.id} connected (${client.tools.length} tool(s))`);
    } catch (err) {
      record.reason = err instanceof Error ? err.message : String(err);
      record.coldStartRetry =
        record.cacheKey !== undefined
          ? this.resilienceCache.recordFailure(record.cacheKey, "cold-start", Date.now())
          : nextMcpColdStartRetry(record.coldStartRetry, Date.now());
      this.scheduleColdStartRetry(record, hooks);
      hooks.onNotice(`mcp: server ${server.id} failed to connect — ${record.reason}`);
      try {
        await client.stop();
      } catch {
        /* already gone */
      }
    }
  }

  private async connectServer(server: McpServerConfig, hooks: McpManagerHooks): Promise<void> {
    const record: ServerRecord = {
      config: server,
      client: undefined,
      state: "failed",
      reason: undefined,
      tools: 0,
      listChangedGeneration: 0,
    };
    this.servers.set(server.id, record);

    // Streamable HTTP (ruling **1292**): ambient-Bun transport only — there is
    // no kernel HTTP executor yet, so under EffectHost-on the server is
    // refused outright (never silently downgraded to an ambient fetch loop).
    if (server.url !== undefined) {
      if (effectHostKernelMode(process.env) !== "off") {
        const refusal =
          "Streamable HTTP MCP transport is not kernel-routed yet; refused under EffectHost (set HZ_EFFECT_HOST_KERNEL=off for ambient HTTP)";
        record.reason = refusal;
        hooks.onNotice(`mcp: server ${server.id} not started — ${refusal}`);
        return;
      }
      const admitFail = await this.admitSpawn(server, hooks);
      if (admitFail !== undefined) {
        record.reason = admitFail;
        hooks.onNotice(`mcp: server ${server.id} not started — ${admitFail}`);
        return;
      }
      await this.connectHttpServer(server, hooks, record);
      return;
    }

    const spawnRefusal = effectHostMcpAmbientSpawnRefusal(server.id);
    if (spawnRefusal !== undefined) {
      if (await this.tryKernelListRegister(server, hooks, record, spawnRefusal)) return;
      record.reason = spawnRefusal;
      hooks.onNotice(`mcp: server ${server.id} not started — ${spawnRefusal}`);
      return;
    }

    // 1. The spawn admission, before any process exists.
    const admitFail = await this.admitSpawn(server, hooks);
    if (admitFail !== undefined) {
      record.reason = admitFail;
      hooks.onNotice(`mcp: server ${server.id} not started — ${admitFail}`);
      return;
    }

    // 2. The client. Its tool list is the registry's only source of tools:
    //    registration on every change (connect, list_changed, death, reconnect)
    //    keeps the visible set equal to what the server claims right now.
    const factory = this.opts.clientFactory ?? ((opts: McpClientOptions) => new McpClient(opts));
    let client: McpClient;
    try {
      client = factory({
        serverId: server.id,
        command: server.command,
        args: server.args,
        env: server.env,
        cwd: server.cwd,
        stateDir: kernelStateDir(hooks.workspace),
        connectTimeoutMs: this.opts.connectTimeoutMs,
        callTimeoutMs: this.opts.callTimeoutMs,
        maxInFlight: this.opts.maxInFlight,
        maxReconnects: this.opts.maxReconnects,
        reconnectBaseMs: this.opts.reconnectBaseMs,
        onTools: (_serverId, tools) => {
          registerMcpTools(
            server.id,
            sortMcpToolCatalog(tools),
            client,
            this.opts.piiDetokenizeAllowlist
              ? { piiDetokenizeAllowlist: this.opts.piiDetokenizeAllowlist }
              : undefined,
          );
          record.tools = tools.length;
          if (tools.length === 0 && record.state === "connected") {
            // The list came back empty without a death: the server says it has
            // nothing callable now. Name it rather than silently showing none.
            hooks.onNotice(`mcp: server ${server.id} listed no callable tools`);
          }
        },
        onDown: (_serverId, error) => {
          record.state = "down";
          record.reason = error.message;
          hooks.onNotice(`mcp: server ${server.id} is down — ${error.message}`);
        },
        onNotice: (message) => hooks.onNotice(message),
      });
    } catch (err) {
      record.reason = err instanceof Error ? err.message : String(err);
      hooks.onNotice(`mcp: server ${server.id} not started — ${record.reason}`);
      return;
    }
    record.client = client;

    try {
      await client.connect();
      record.state = "connected";
      record.reason = undefined;
      hooks.onNotice(`mcp: server ${server.id} connected (${client.tools.length} tool(s))`);
    } catch (err) {
      record.reason = err instanceof Error ? err.message : String(err);
      hooks.onNotice(`mcp: server ${server.id} failed to connect — ${record.reason}`);
      // A client that never connected still owns a child if the handshake died
      // halfway: reaping here is what keeps a half-started server out of the
      // process table.
      try {
        await client.stop();
      } catch {
        /* already gone */
      }
    }
  }

  /** The per-server outcomes, for a status surface or a test. */
  report(): McpServerReport[] {
    return [...this.servers.values()].map((record) => {
      const out: McpServerReport = { serverId: record.config.id, state: record.state, tools: record.tools };
      if (record.reason !== undefined) out.reason = record.reason;
      // Ruling 1102: surface sticky generation for observability (still not push).
      if (record.listChangedGeneration > 0) {
        out.listChangedGeneration = record.listChangedGeneration;
      }
      // Ruling 1131: surface last drained list_changed family when known.
      if (record.listChangedMethod !== undefined) {
        out.listChangedMethod = record.listChangedMethod;
      }
      // Ruling 1148: surface last listOnly catalog kind when known.
      if (record.listKind !== undefined) {
        out.listKind = record.listKind;
      }
      // Ruling 1230: surface retained resources/prompts catalogs (not subscribe).
      if (record.resources !== undefined) {
        out.resources = record.resources;
      }
      if (record.prompts !== undefined) {
        out.prompts = record.prompts;
      }
      // Ruling **1239**/**1240**/**1246**: never imply live subscribe from catalogs.
      out.resourcesSubscribe = "unsupported";
      out.promptsSubscribe = "unsupported";
      out.toolsSubscribe = "unsupported";
      return out;
    });
  }

  /**
   * Ruling **1239**: honest refuse for `resources/subscribe`. Catalog retention
   * (**1230**) lists URIs; it does not open a subscription or deliver live push.
   */
  subscribeResource(serverId: string, uri: string): { ok: false; error: string } {
    const id = serverId.trim();
    const target = uri.trim();
    return {
      ok: false,
      error:
        `mcp resources/subscribe refused for ${id || "(empty-server)"} (${target || "(empty-uri)"}): ` +
        "catalog retention only (**1230**/**1239**); full MCP client subscription / live push remain OPEN",
    };
  }

  /**
   * Ruling **1240**: honest refuse for prompts subscribe/push. Retained
   * `prompts/list` claims (**1230**) are not a live subscription surface.
   */
  subscribePrompt(serverId: string, name: string): { ok: false; error: string } {
    const id = serverId.trim();
    const prompt = name.trim();
    return {
      ok: false,
      error:
        `mcp prompts/subscribe refused for ${id || "(empty-server)"} (${prompt || "(empty-name)"}): ` +
        "catalog retention only (**1230**/**1240**); full MCP client subscription / live push remain OPEN",
    };
  }

  /**
   * Ruling **1246**: honest refuse for tools/subscribe. Tools registry +
   * list_changed drain/poll are not a live subscription / push API.
   */
  subscribeTools(serverId: string): { ok: false; error: string } {
    const id = serverId.trim();
    return {
      ok: false,
      error:
        `mcp tools/subscribe refused for ${id || "(empty-server)"}: ` +
        "list_changed drain/poll only (**998**/**1246**); full MCP client subscription / live push remain OPEN",
    };
  }

  /** True when every configured server connected (vacuously true with none). */
  allConnected(): boolean {
    return [...this.servers.values()].every((record) => record.state === "connected");
  }

  /** Pids of the live server children, for the reaping test. */
  pids(): number[] {
    const out: number[] = [];
    for (const record of this.servers.values()) {
      const pid = record.client?.pid;
      if (pid !== undefined) out.push(pid);
    }
    return out;
  }

  /** One server's client, for tests and for a future `/mcp` status command. */
  clientFor(serverId: string): McpClient | undefined {
    return this.servers.get(serverId)?.client;
  }

  /**
   * Ruling 1135 / **1230**: listOnly resources|prompts on a kernel-listed
   * session, retain the catalog on the server record for `report()`, and
   * notice the size. Does not register tools and is still not a full MCP
   * client subscription (`resources/subscribe` / live push remain OPEN).
   */
  private async noticeKernelListedCatalog(
    serverId: string,
    method: "resources" | "prompts",
  ): Promise<void> {
    const hooks = this.hooks;
    if (hooks === undefined || hooks.kernel === undefined) return;
    const record = this.servers.get(serverId);
    if (record === undefined) return;
    if (record.client !== undefined) return;
    if (record.state !== "connected" || record.reason === undefined || !record.reason.includes("kernel-listed")) {
      return;
    }
    try {
      const routed = await tryKernelMcpInvokeRoute(
        hooks.kernel,
        hooks.workspace,
        `mcp-list-${method}-${serverId}-${Date.now().toString(36)}`,
        {
          serverId,
          toolName: "*list*",
          listOnly: true,
          listKind: method,
          persist: true,
        },
        { sessionId: hooks.sessionId, admittedByLoop: true },
      );
      if (routed === undefined || !routed.result.ok) return;
      const payload = routed.mcpResult;
      let count = 0;
      if (method === "resources") {
        try {
          const parsed = parseResourcesList(payload, serverId).slice(0, MCP_CATALOG_RETENTION_CAP);
          record.resources = parsed;
          count = parsed.length;
        } catch {
          if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
            const arr = (payload as Record<string, unknown>).resources;
            if (Array.isArray(arr)) count = arr.length;
          }
        }
      } else {
        const parsed = parsePromptsListClaims(payload).slice(0, MCP_CATALOG_RETENTION_CAP);
        record.prompts = parsed;
        count = parsed.length;
      }
      // Ruling 1148: stamp report listKind after a successful kind catalog list.
      record.listKind = method;
      hooks.onNotice(
        `mcp: server ${serverId} ${method}/list → ${count} (1135/1230 catalog retained; not tools registry; subscribe/push still not live)`,
      );
    } catch {
      /* keep prior schemas */
    }
  }

  /**
   * P0-1 / ruling 992: re-run kernel listOnly for a kernel-listed server
   * (oneshot snapshot refresh). Not a live list_changed subscription — ambient
   * Bun stay refused. Returns false when the server is not kernel-listed or
   * refresh could not run.
   */
  async refreshKernelListed(serverId: string): Promise<boolean> {
    const hooks = this.hooks;
    if (hooks === undefined) return false;
    const record = this.servers.get(serverId);
    if (record === undefined) return false;
    if (record.client !== undefined) return false;
    if (record.state !== "connected" || record.reason === undefined || !record.reason.includes("kernel-listed")) {
      return false;
    }
    const spawnRefusal = effectHostMcpAmbientSpawnRefusal(record.config.id);
    if (spawnRefusal === undefined) return false;
    const handled = await this.tryKernelListRegister(record.config, hooks, record, spawnRefusal);
    if (!handled) return false;
    return record.state === "connected" && (record.reason?.includes("kernel-listed") ?? false);
  }

  /**
   * P0-1 / ruling 1074 / 1100 / 1131: drainOnly peek on a kernel-listed
   * persisted session. Returns listChanged plus sticky generation/method when
   * present. Does not itself re-list schemas.
   */
  async drainKernelListed(
    serverId: string,
  ): Promise<{
    listChanged: boolean;
    generation?: number;
    method?: "tools" | "resources" | "prompts";
  }> {
    const hooks = this.hooks;
    if (hooks === undefined || hooks.kernel === undefined) {
      return { listChanged: false };
    }
    if ((process.env.HZ_EFFECT_HOST_KERNEL_EXTENDED ?? "").trim() !== "1") {
      return { listChanged: false };
    }
    const record = this.servers.get(serverId);
    if (record === undefined) return { listChanged: false };
    if (record.client !== undefined) return { listChanged: false };
    if (record.state !== "connected" || record.reason === undefined || !record.reason.includes("kernel-listed")) {
      return { listChanged: false };
    }
    const routed = await tryKernelMcpInvokeRoute(
      hooks.kernel,
      hooks.workspace,
      `mcp-drain-${serverId}-${Date.now().toString(36)}`,
      {
        serverId,
        toolName: "*drain*",
        drainOnly: true,
        drainBudgetMs: 50,
      },
      { sessionId: hooks.sessionId, admittedByLoop: true },
    );
    if (routed?.listChangedMethod !== undefined) {
      record.listChangedMethod = routed.listChangedMethod;
    }
    return {
      listChanged: routed?.listChanged === true,
      ...(typeof routed?.listChangedGeneration === "number"
        ? { generation: routed.listChangedGeneration }
        : {}),
      ...(routed?.listChangedMethod !== undefined ? { method: routed.listChangedMethod } : {}),
    };
  }

  /** True when at least one connected kernel-listed server is present. */
  private hasKernelListedServers(): boolean {
    for (const record of this.servers.values()) {
      if (
        record.state === "connected" &&
        record.client === undefined &&
        (record.reason?.includes("kernel-listed") ?? false)
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Start (or keep) the background drainOnly interval for kernel-listed servers.
   * Honest residual: interval poll, not a live push subscription (**1074**).
   */
  private ensureListChangedPoll(): void {
    if (this.listChangedPollTimer !== undefined) return;
    const intervalMs = resolveListChangedPollMs(this.opts);
    if (intervalMs <= 0) return;
    if (!this.hasKernelListedServers()) return;
    this.listChangedPollTimer = setInterval(() => {
      void this.pollKernelListedListChanged();
    }, intervalMs);
    // Avoid keeping the process alive solely for MCP schema polling.
    if (
      typeof this.listChangedPollTimer === "object" &&
      this.listChangedPollTimer !== null &&
      "unref" in this.listChangedPollTimer &&
      typeof (this.listChangedPollTimer as { unref?: () => void }).unref === "function"
    ) {
      (this.listChangedPollTimer as { unref: () => void }).unref();
    }
  }

  private clearListChangedPoll(): void {
    if (this.listChangedPollTimer === undefined) return;
    clearInterval(this.listChangedPollTimer);
    this.listChangedPollTimer = undefined;
  }

  /**
   * Ruling 1105: watch kernel `{stateDir}/mcp-list-changed/*.gen` stamps written
   * by the idle drain thread / drainOnly/RPC paths. Still not a full MCP client
   * subscription — event-driven refresh of already-persisted sessions only.
   */
  private ensureListChangedPushWake(): void {
    if (this.listChangedPushWatcher !== undefined) return;
    if (!resolveListChangedPushWake(this.opts)) return;
    if (!this.hasKernelListedServers()) return;
    const hooks = this.hooks;
    if (hooks === undefined) return;
    if ((process.env.HZ_EFFECT_HOST_KERNEL_EXTENDED ?? "").trim() !== "1") return;
    // Ruling 1211: no ambient Bun mkdir under EffectHost-on (kernel creates stamps).
    const stampDir = prepareMcpListChangedStampDir(hooks.workspace);
    if (stampDir === undefined) return;
    try {
      const scanStamps = (): void => {
        let names: string[] = [];
        try {
          names = readdirSync(stampDir);
        } catch {
          return;
        }
        for (const name of names) {
          if (name.endsWith(".gen")) void this.onListChangedStampEvent(name);
        }
      };
      this.listChangedPushWatcher = watch(stampDir, (event, filename) => {
        if (filename === null || filename === undefined) {
          // Ruling 1358: win32 rename events may carry no filename.
          scanStamps();
          return;
        }
        const name = typeof filename === "string" ? filename : String(filename);
        if (!name.endsWith(".gen")) {
          // Kernel stamps land via tmp+rename; the rename may surface
          // only as the tmp name on some platforms.
          scanStamps();
          return;
        }
        void this.onListChangedStampEvent(name);
      });
      // Ruling 1358: a stamp written before the watcher armed (slow
      // spawn vs fixture push) would otherwise never fire an event.
      scanStamps();
      if (
        typeof this.listChangedPushWatcher === "object" &&
        this.listChangedPushWatcher !== null &&
        "unref" in this.listChangedPushWatcher &&
        typeof (this.listChangedPushWatcher as { unref?: () => void }).unref === "function"
      ) {
        (this.listChangedPushWatcher as { unref: () => void }).unref();
      }
    } catch {
      this.listChangedPushWatcher = undefined;
    }
  }

  private clearListChangedPushWake(): void {
    if (this.listChangedPushWatcher === undefined) return;
    try {
      this.listChangedPushWatcher.close();
    } catch {
      /* ignore */
    }
    this.listChangedPushWatcher = undefined;
  }

  /** Handle one stamp-file change from the kernel wake thread (1105). */
  private async onListChangedStampEvent(filename: string): Promise<void> {
    if (this.listChangedPushWakeInFlight) return;
    this.listChangedPushWakeInFlight = true;
    try {
      const hooks = this.hooks;
      if (hooks === undefined) return;
      const serverId = filename.replace(/\.gen$/i, "");
      if (serverId === "") return;
      const record = this.servers.get(serverId);
      if (
        record === undefined ||
        record.state !== "connected" ||
        record.client !== undefined ||
        !(record.reason?.includes("kernel-listed") ?? false)
      ) {
        return;
      }
      let generation: number | undefined;
      let stampMethod: "tools" | "resources" | "prompts" | undefined;
      try {
        const raw = await readFile(path.join(mcpListChangedStampDir(hooks.workspace), filename), "utf8");
        const parsed = parseListChangedStamp(raw);
        generation = parsed.generation;
        stampMethod = parsed.method;
      } catch {
        return;
      }
      if (typeof generation === "number" && generation <= record.listChangedGeneration) {
        return;
      }
      // Prefer stamp method; fall back to sticky drainOnly method (1132).
      let method = stampMethod ?? record.listChangedMethod;
      if (method === undefined) {
        try {
          const drained = await this.drainKernelListed(serverId);
          if (drained.method !== undefined) method = drained.method;
        } catch {
          /* keep unknown → tools refresh */
        }
      }
      if (method !== undefined) {
        record.listChangedMethod = method;
      }
      try {
        if (!shouldRefreshKernelTools(method)) {
          if (typeof generation === "number") {
            record.listChangedGeneration = generation;
          }
          hooks.onNotice(
            `mcp: server ${serverId} list_changed ${method ?? "unknown"} push-wake noticed (no tools re-list; 1132; not a full MCP client subscription)`,
          );
          if (method === "resources" || method === "prompts") {
            await this.noticeKernelListedCatalog(serverId, method);
          }
          return;
        }
        if (await this.refreshKernelListed(serverId)) {
          if (typeof generation === "number") {
            record.listChangedGeneration = generation;
          }
          hooks.onNotice(
            `mcp: server ${serverId} schemas refreshed after kernel list_changed push-wake (1105; not a full MCP client subscription)`,
          );
        }
      } catch {
        /* keep prior schemas */
      }
    } finally {
      this.listChangedPushWakeInFlight = false;
    }
  }

  /**
   * Ruling **1104**: after an RPC-observed list_changed refresh, schedule a
   * near-immediate drainOnly tick for other kernel-listed servers instead of
   * waiting for the next interval. Still not a live push subscription.
   */
  private kickListChangedPollSoon(): void {
    if (resolveListChangedPollMs(this.opts) <= 0) return;
    if (!this.hasKernelListedServers()) return;
    const timer = setTimeout(() => {
      void this.pollKernelListedListChanged();
    }, 0);
    if (
      typeof timer === "object" &&
      timer !== null &&
      "unref" in timer &&
      typeof (timer as { unref?: () => void }).unref === "function"
    ) {
      (timer as { unref: () => void }).unref();
    }
  }

  /**
   * One background tick: drainOnly then refreshKernelListed when flagged.
   * Ruling **1100**: skip re-list when sticky generation has not advanced past
   * the last applied generation (still not a live push).
   */
  async pollKernelListedListChanged(): Promise<number> {
    if (this.listChangedPollInFlight) return 0;
    this.listChangedPollInFlight = true;
    let refreshed = 0;
    try {
      const hooks = this.hooks;
      if (hooks === undefined) return 0;
      for (const record of this.servers.values()) {
        if (
          record.state !== "connected" ||
          record.client !== undefined ||
          !(record.reason?.includes("kernel-listed") ?? false)
        ) {
          continue;
        }
        const serverId = record.config.id;
        let drained: {
          listChanged: boolean;
          generation?: number;
          method?: "tools" | "resources" | "prompts";
        };
        try {
          drained = await this.drainKernelListed(serverId);
        } catch {
          continue;
        }
        if (!drained.listChanged) continue;
        if (
          typeof drained.generation === "number" &&
          drained.generation <= record.listChangedGeneration
        ) {
          continue;
        }
        if (drained.method !== undefined) {
          record.listChangedMethod = drained.method;
        }
        try {
          // Ruling 1132/1135: resources/prompts skip tools/list; kind-list + notice.
          if (!shouldRefreshKernelTools(drained.method)) {
            if (typeof drained.generation === "number") {
              record.listChangedGeneration = drained.generation;
            }
            refreshed += 1;
            hooks.onNotice(
              `mcp: server ${serverId} list_changed ${drained.method ?? "unknown"} drainOnly poll noticed (no tools re-list; 1132; push still not live)`,
            );
            if (drained.method === "resources" || drained.method === "prompts") {
              await this.noticeKernelListedCatalog(serverId, drained.method);
            }
            continue;
          }
          if (await this.refreshKernelListed(serverId)) {
            if (typeof drained.generation === "number") {
              record.listChangedGeneration = drained.generation;
            }
            refreshed += 1;
            hooks.onNotice(
              `mcp: server ${serverId} schemas refreshed after kernel list_changed drainOnly poll (1074/1100; push still not live)`,
            );
          }
        } catch {
          /* keep prior schemas */
        }
      }
      if (refreshed > 0) {
        // Ruling **1104**: follow-up tick for peers without waiting for interval.
        this.kickListChangedPollSoon();
      }
      return refreshed;
    } finally {
      this.listChangedPollInFlight = false;
    }
  }

  /**
   * Reap every child and unregister every tool this manager registered.
   * Idempotent; safe to call from a runtime's close().
   */
  async stop(): Promise<void> {
    this.clearListChangedPoll();
    this.clearListChangedPushWake();
    const hooks = this.hooks;
    const records = [...this.servers.values()];
    const stops: Array<Promise<void>> = [];
    for (const record of records) {
      record.state = "stopped";
      this.clearColdStartRetryTimer(record);
      if (record.client !== undefined) stops.push(record.client.stop());
      if (record.statelessClient !== undefined) {
        record.statelessClient.close();
        record.statelessClient = undefined;
      }
      // 996: disconnect any kernel-persisted MCP stdio session for this server.
      if (
        hooks?.kernel !== undefined &&
        (record.reason?.includes("kernel-listed") ?? false) &&
        (process.env.HZ_EFFECT_HOST_KERNEL_EXTENDED ?? "").trim() === "1"
      ) {
        stops.push(
          tryKernelMcpInvokeRoute(
            hooks.kernel,
            hooks.workspace,
            `mcp-disconnect-${record.config.id}-${Date.now().toString(36)}`,
            {
              serverId: record.config.id,
              toolName: "*disconnect*",
              disconnect: true,
            },
            { sessionId: hooks.sessionId, admittedByLoop: true },
          ).then(() => undefined),
        );
      }
      clearMcpTools(record.config.id);
    }
    await Promise.all(stops.map((promise) => promise.catch(() => undefined)));
    this.servers.clear();
  }
}

/** One-liner for a host that wants the manager without importing the class. */
export async function startMcpManager(
  config: McpConfig | undefined,
  hooks: McpManagerHooks,
  opts: McpManagerOptions = {},
): Promise<McpManager> {
  return await new McpManager(opts).start(config, hooks);
}

export {
  McpClient,
  McpError,
  McpTransportError,
  McpTimeoutError,
  McpProtocolError,
  McpRpcError,
  McpServerDownError,
  McpAbortedError,
  MCP_CONNECT_TIMEOUT_MS,
  MCP_CALL_TIMEOUT_MS,
  MCP_MAX_IN_FLIGHT,
  MCP_MAX_RECONNECTS,
  MCP_PROTOCOL_VERSION,
} from "./client";
export type { McpCallResult, McpClientOptions, McpResourceInfo, McpToolCaller, McpToolInfo } from "./client";
export {
  registerMcpTools,
  clearMcpTools,
  mcpToolSpecs,
  getMcpTool,
  isMcpToolName,
  mcpAdmissionFor,
  mcpToolName,
  fenceMcpData,
  fenceMcpResult,
  MCP_FENCE_OPEN,
  MCP_FENCE_CLOSE,
  MCP_TOOL_PREFIX,
  MCP_SERVER_ID_SLUG,
  listAllMcpTools,
  listAllMcpResources,
  mcpListRequestParams,
  parseMcpListNextCursor,
  MCP_LIST_MAX_PAGES,
} from "./registry";
export type { ListAllMcpListOptions, ListAllMcpToolsOptions, RegisterMcpToolsOptions } from "./registry";
export {
  PiiVault,
  getSessionPiiVault,
  clearSessionPiiVault,
  PII_VAULT_ENV,
  MCP_PII_DETOKENIZE_ALLOW_ENV,
} from "../pii-vault";
export {
  McpStatelessHttpClient,
  buildStatelessMcpHeaders,
  parseMcpCacheMetadata,
  sortMcpToolCatalog,
  MCP_STATELESS_PROTOCOL_VERSION,
  MCP_HEADER_METHOD,
  MCP_HEADER_NAME,
  MCP_HEADER_PROTOCOL_VERSION,
} from "./stateless-http";
export type {
  McpCacheScope,
  McpToolCacheMeta,
  StatelessMcpHeadersOptions,
  McpStatelessHttpClientOptions,
  StatelessListToolsResult,
  StatelessCallToolResult,
} from "./stateless-http";
