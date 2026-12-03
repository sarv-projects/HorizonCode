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

import type { ApprovalRequest, GuardAction, GuardDecision } from "../../contracts";
import { canonicalJson, sha256Hex } from "../canon";
import { parseMcpServer, type McpConfig, type McpServerConfig } from "../config";
import { effectHostMcpAmbientSpawnRefusal } from "../effect-host-posture";
import { tryKernelMcpInvokeRoute } from "../effect-kernel-mutation-route";
import { guardEffectivelyAllows } from "../guard-g1-wire";
import type { KernelClient } from "../kernel";
import { kernelStateDir } from "../owned-spawn";
import {
  McpClient,
  McpProtocolError,
  McpTransportError,
  normalizeCallResult,
  parseToolsList,
  type McpClientOptions,
  type McpToolCaller,
} from "./client";
import { clearMcpTools, registerMcpTools } from "./registry";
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
  /** Configured server/tool destinations allowed to receive detokenized outbound PII args. */
  piiDetokenizeAllowlist?: readonly string[];
  /** Builds the client; tests substitute a fake transport here. */
  clientFactory?: (opts: McpClientOptions) => McpClient;
}

export type McpServerState = "connected" | "failed" | "down" | "stopped";

export interface McpServerReport {
  serverId: string;
  state: McpServerState;
  tools: number;
  /** Set when the server never connected, or went down. */
  reason?: string;
}

interface ServerRecord {
  config: McpServerConfig;
  client: McpClient | undefined;
  state: McpServerState;
  reason: string | undefined;
  /** The registered tool count at the last update, for the report. */
  tools: number;
}

/**
 * The admission a connect performs, per server: one `spawn` for the program,
 * naming exactly which one. The target is the mirror of code_mode's
 * `spawn code_mode <digest16>` — same kind, same digest length, same
 * fail-closed shape when the guard is unreachable.
 */
export function mcpSpawnAction(server: McpServerConfig): GuardAction {
  const programDigest = sha256Hex(canonicalJson({ command: server.command, args: server.args ?? [] })).slice(0, 16);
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
      if (routed.mcpResult !== undefined) return normalizeCallResult(routed.mcpResult);
      return { isError: false, text: routed.result.output, raw: routed.result.output };
    },
  };
}

export class McpManager {
  private readonly servers = new Map<string, ServerRecord>();
  private readonly opts: McpManagerOptions;
  private hooks: McpManagerHooks | undefined;
  private started = false;

  constructor(opts: McpManagerOptions = {}) {
    this.opts = opts;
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
      if (!approved) return "DECLINED by the user";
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

    const listEffectId = `mcp-list-${server.id}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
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
    });
    registerMcpTools(server.id, tools, caller, {
      kernelOneshot: true,
      ...(this.opts.piiDetokenizeAllowlist
        ? { piiDetokenizeAllowlist: this.opts.piiDetokenizeAllowlist }
        : {}),
    });
    record.state = "connected";
    // Kernel-persisted stdio session (**996**) — still no live list_changed push.
    record.reason = `kernel-listed persisted (no ambient spawn; no list_changed push; ${spawnRefusal})`;
    record.tools = tools.length;
    hooks.onNotice(
      `mcp: server ${server.id} kernel-listed (${tools.length} tool(s); ambient spawn refused; persisted stdio session — list_changed push not live)`,
    );
    if (tools.length === 0) {
      hooks.onNotice(`mcp: server ${server.id} listed no callable tools`);
    }
    return true;
  }

  private async connectServer(server: McpServerConfig, hooks: McpManagerHooks): Promise<void> {
    const record: ServerRecord = { config: server, client: undefined, state: "failed", reason: undefined, tools: 0 };
    this.servers.set(server.id, record);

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
            tools,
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
      return out;
    });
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
   * P0-1 / ruling **992**: re-run kernel listOnly for a kernel-listed server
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
   * Reap every child and unregister every tool this manager registered.
   * Idempotent; safe to call from a runtime's close().
   */
  async stop(): Promise<void> {
    const hooks = this.hooks;
    const records = [...this.servers.values()];
    const stops: Array<Promise<void>> = [];
    for (const record of records) {
      record.state = "stopped";
      if (record.client !== undefined) stops.push(record.client.stop());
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
