/**
 * Headless browser verification via Chrome DevTools Protocol (ruling 643).
 *
 * Zero runtime deps: HTTP + WebSocket to an already-running Chromium with
 * `--remote-debugging-port`. Captures a PNG screenshot into the workspace
 * verification dir for Verification Artifacts.
 *
 * Does **not** bundle Chromium, claim Playwright parity, or start a browser
 * when none is listening (fail closed with a typed error).
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { KernelClient } from "./kernel-client";
import * as path from "node:path";
import { withEffectR170BunMutationFenceSync } from "./effect-r170-bun-mutation-fence";
import { effectHostKernelMode } from "./effect-kernel-mutation-route";
import {
  admitVerificationFsWrite,
  resolveHzVerificationPath,
} from "./verification-artifact";

export type BrowserCdpTarget = {
  id: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
  type?: string;
};

export type CaptureScreenshotResult = {
  ok: true;
  path: string;
  sha256: string;
  bytes: number;
  url: string;
} | {
  ok: false;
  error: string;
};

export function cdpEndpointFromEnv(
  env: Record<string, string | undefined> = process.env,
): string {
  const raw = env.HZ_BROWSER_CDP?.trim();
  if (raw !== undefined && raw !== "") return raw.replace(/\/$/, "");
  return "http://127.0.0.1:9222";
}

/** List open page targets from a CDP HTTP endpoint. */
export async function listCdpTargets(
  endpoint: string,
  fetchImpl: typeof fetch = fetch,
): Promise<BrowserCdpTarget[]> {
  const res = await fetchImpl(`${endpoint}/json/list`);
  if (!res.ok) {
    throw new Error(`CDP list failed: HTTP ${res.status}`);
  }
  const data = (await res.json()) as unknown;
  if (!Array.isArray(data)) return [];
  return data.filter((row): row is BrowserCdpTarget => {
    return (
      row !== null &&
      typeof row === "object" &&
      typeof (row as BrowserCdpTarget).id === "string" &&
      typeof (row as BrowserCdpTarget).url === "string"
    );
  });
}

function pickPageTarget(targets: BrowserCdpTarget[]): BrowserCdpTarget | undefined {
  return (
    targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ??
    targets.find((t) => t.webSocketDebuggerUrl)
  );
}

type WsLike = {
  send(data: string): void;
  close(): void;
  addEventListener(type: "message" | "open" | "error" | "close", fn: (ev: { data?: unknown }) => void): void;
};

export type CaptureScreenshotOpts = {
  endpoint?: string;
  workspace: string;
  /** Navigate before capture; omitted = screenshot current page. */
  navigateUrl?: string;
  fileName?: string;
  fetchImpl?: typeof fetch;
  /** Inject WebSocket for tests. */
  openWebSocket?: (url: string) => WsLike;
  timeoutMs?: number;
  /** Ruling 1384: when trusted, PNG bytes land via kernel OwnerLog. */
  kernel?: KernelClient;
};

/**
 * Kernel-routed screenshot persist (ruling 1384, closes 1195 CDP OPEN):
 * PNG bytes land via kernel `fs.write` bytes payload CAS.
 */
export async function writeScreenshotBytesGuarded(
  kernel: KernelClient,
  workspace: string,
  outPath: string,
  bytes: Uint8Array,
): Promise<void> {
  const rel = path.relative(path.resolve(workspace), path.resolve(outPath));
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("[effect-host-kernel] writeScreenshotBytesGuarded refused: target outside workspace");
  }
  mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  const current = existsSync(outPath) ? readFileSync(outPath) : null;
  const result = await kernel.executeEffect({
    effectId: `cdp-screenshot-${randomBytes(8).toString("hex")}`,
    sandboxRoot: workspace,
    dispatch: {
      kind: "fs.write",
      spec: {
        path: rel,
        bytes: [...bytes],
        expectedPreimageDigest: current !== null ? createHash("sha256").update(current).digest("hex") : null,
      },
    },
  });
  if (result.verdict !== "settled") {
    throw new Error(`[effect-host-kernel] screenshot kernel write not settled (${result.verdict})`);
  }
}
/**
 * Capture a PNG via CDP Page.captureScreenshot. Requires a live Chromium
 * remote-debugging endpoint (or injected WebSocket).
 */
export async function captureBrowserScreenshot(
  opts: CaptureScreenshotOpts,
): Promise<CaptureScreenshotResult> {
  const endpoint = opts.endpoint ?? cdpEndpointFromEnv();
  const timeoutMs = opts.timeoutMs ?? 15_000;
  let targets: BrowserCdpTarget[];
  try {
    targets = await listCdpTargets(endpoint, opts.fetchImpl ?? fetch);
  } catch (err) {
    return {
      ok: false,
      error: `browser CDP unreachable at ${endpoint}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const target = pickPageTarget(targets);
  if (!target?.webSocketDebuggerUrl) {
    return {
      ok: false,
      error: `no CDP page target with webSocketDebuggerUrl at ${endpoint}`,
    };
  }

  const openWs =
    opts.openWebSocket ??
    ((url: string) => new WebSocket(url) as unknown as WsLike);

  return await new Promise<CaptureScreenshotResult>((resolve) => {
    let settled = false;
    const finish = (result: CaptureScreenshotResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      resolve(result);
    };
    const timer = setTimeout(() => {
      finish({ ok: false, error: `CDP screenshot timed out after ${timeoutMs}ms` });
    }, timeoutMs);

    let nextId = 1;
    const pending = new Map<number, (result: unknown) => void>();
    const ws = openWs(target.webSocketDebuggerUrl!);

    const call = (method: string, params?: Record<string, unknown>): Promise<unknown> => {
      const id = nextId++;
      return new Promise((res, rej) => {
        pending.set(id, (msg) => {
          const row = msg as { result?: unknown; error?: { message?: string } };
          if (row.error) rej(new Error(row.error.message ?? "CDP error"));
          else res(row.result);
        });
        ws.send(JSON.stringify({ id, method, params: params ?? {} }));
      });
    };

    ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data ?? "")) as { id?: number };
        if (typeof msg.id === "number" && pending.has(msg.id)) {
          const cb = pending.get(msg.id)!;
          pending.delete(msg.id);
          cb(msg);
        }
      } catch {
        /* ignore malformed */
      }
    });
    ws.addEventListener("error", () => {
      finish({ ok: false, error: "CDP WebSocket error" });
    });

    const run = async () => {
      try {
        await call("Page.enable");
        if (opts.navigateUrl) {
          await call("Page.navigate", { url: opts.navigateUrl });
          // Best-effort wait; hosts that inject WS can resolve immediately.
          await new Promise((r) => setTimeout(r, 250));
        }
        const shot = (await call("Page.captureScreenshot", {
          format: "png",
          fromSurface: true,
        })) as { data?: string };
        if (typeof shot?.data !== "string" || shot.data === "") {
          finish({ ok: false, error: "Page.captureScreenshot returned no data" });
          return;
        }
        const bytes = Buffer.from(shot.data, "base64");
        const fileName = opts.fileName ?? `shot-${Date.now()}.png`;
        let outPath: string;
        try {
          outPath = resolveHzVerificationPath(opts.workspace, ["verification", "screenshots"], fileName);
        } catch (err) {
          finish({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
          return;
        }
        const refused = await admitVerificationFsWrite(outPath, opts.workspace);
        if (refused !== undefined) {
          finish({ ok: false, error: refused });
          return;
        }
        // Ruling 1384: trusted kernel lands the PNG bytes via OwnerLog.
        if (opts.kernel !== undefined && opts.kernel.mode === "trusted" && effectHostKernelMode(process.env) !== "off") {
          try {
            await writeScreenshotBytesGuarded(opts.kernel, opts.workspace, outPath, bytes);
          } catch (err) {
            finish({ ok: false, error: err instanceof Error ? err.message : String(err) });
            return;
          }
          const sha256 = createHash("sha256").update(bytes).digest("hex");
          finish({ ok: true, path: outPath, sha256, bytes: bytes.length, url: opts.navigateUrl ?? target.url });
          return;
        }
        // Ruling 1195: under EffectHost-on refuse ambient Bun CDP screenshot write (OwnerLog route OPEN).
        if (effectHostKernelMode(process.env) !== "off") {
          finish({
            ok: false,
            error:
              "[effect-host-kernel] captureBrowserScreenshot refused: ambient Bun write blocked under EffectHost",
          });
          return;
        }
        // P0-3/1042: Bun R170 fence around CDP screenshot persist (EffectHost off only).
        withEffectR170BunMutationFenceSync(opts.workspace, () => {
          mkdirSync(path.dirname(outPath), { recursive: true });
          writeFileSync(outPath, bytes);
        });
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        finish({
          ok: true,
          path: outPath,
          sha256,
          bytes: bytes.length,
          url: opts.navigateUrl ?? target.url,
        });
      } catch (err) {
        finish({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };

    let started = false;
    const start = () => {
      if (started) return;
      started = true;
      void run();
    };
    ws.addEventListener("open", start);
    // Test doubles / already-open sockets.
    const readyState = (ws as unknown as { readyState?: number }).readyState;
    if (typeof readyState === "number" && readyState === 1) {
      start();
    }
  });
}

/* ---------- Accessibility Tree & Diff-Only CDP Reads (Wave 4A) ---------- */

const INTERACTIVE_AX_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "listbox",
  "menuitem",
  "option",
  "tab",
  "switch",
  "slider",
  "spinbutton",
]);

export type AccessibilityNode = {
  ref: string;
  backendDOMNodeId?: number;
  role: string;
  name: string;
  value?: string;
  interactive: boolean;
  disabled?: boolean;
  checked?: boolean;
};

export type AccessibilityTreeSnapshot = {
  url: string;
  capturedAt: number;
  nodes: AccessibilityNode[];
  byRef: Record<string, AccessibilityNode>;
};

export type AccessibilityTreeDiff = {
  added: AccessibilityNode[];
  removed: AccessibilityNode[];
  changed: Array<{ before: AccessibilityNode; after: AccessibilityNode }>;
  unchangedCount: number;
  summary: string;
};

type RawAxValue = { value?: unknown };
type RawAxProperty = { name?: string; value?: RawAxValue };
type RawAxNode = {
  nodeId?: string;
  ignored?: boolean;
  role?: RawAxValue;
  name?: RawAxValue;
  value?: RawAxValue;
  backendDOMNodeId?: number;
  properties?: RawAxProperty[];
};

function axStr(v: RawAxValue | undefined): string {
  return typeof v?.value === "string" ? v.value.trim() : "";
}

function axPropBool(props: RawAxProperty[] | undefined, name: string): boolean | undefined {
  const hit = props?.find((p) => p.name === name);
  if (typeof hit?.value?.value === "boolean") return hit.value.value;
  return undefined;
}

/** Compact raw CDP `Accessibility.getFullAXTree` nodes into semantic nodes with stable `ref_N` handles. */
export function compactAccessibilityNodes(
  rawNodes: readonly RawAxNode[],
  maxNodes = 400,
): AccessibilityNode[] {
  const out: AccessibilityNode[] = [];
  let refCounter = 0;
  for (const raw of rawNodes) {
    if (out.length >= maxNodes) break;
    if (raw.ignored) continue;
    const role = axStr(raw.role).toLowerCase();
    if (!role || role === "none" || role === "generic" || role === "inlinetextbox") continue;
    const name = axStr(raw.name);
    const value = axStr(raw.value) || undefined;
    const interactive = INTERACTIVE_AX_ROLES.has(role);
    if (!interactive && name === "" && value === undefined) continue;
    refCounter += 1;
    out.push({
      ref: `ref_${refCounter}`,
      backendDOMNodeId: typeof raw.backendDOMNodeId === "number" ? raw.backendDOMNodeId : undefined,
      role,
      name,
      value,
      interactive,
      disabled: axPropBool(raw.properties, "disabled"),
      checked: axPropBool(raw.properties, "checked"),
    });
  }
  return out;
}

function nodeKey(n: AccessibilityNode): string {
  return n.backendDOMNodeId !== undefined ? `dom:${n.backendDOMNodeId}` : `${n.role}:${n.name}:${n.ref}`;
}

function nodeSignature(n: AccessibilityNode): string {
  return `${n.role}|${n.name}|${n.value ?? ""}|${n.disabled ?? ""}|${n.checked ?? ""}`;
}

/** Compute a token-efficient diff between two Accessibility Tree snapshots. */
export function diffAccessibilityTrees(
  prev: AccessibilityTreeSnapshot,
  next: AccessibilityTreeSnapshot,
): AccessibilityTreeDiff {
  const prevMap = new Map(prev.nodes.map((n) => [nodeKey(n), n]));
  const nextMap = new Map(next.nodes.map((n) => [nodeKey(n), n]));
  const added: AccessibilityNode[] = [];
  const removed: AccessibilityNode[] = [];
  const changed: Array<{ before: AccessibilityNode; after: AccessibilityNode }> = [];
  let unchangedCount = 0;

  for (const [k, after] of nextMap) {
    const before = prevMap.get(k);
    if (!before) added.push(after);
    else if (nodeSignature(before) !== nodeSignature(after)) changed.push({ before, after });
    else unchangedCount += 1;
  }
  for (const [k, before] of prevMap) {
    if (!nextMap.has(k)) removed.push(before);
  }
  const summary = `+${added.length} added, ~${changed.length} changed, -${removed.length} removed (${unchangedCount} unchanged)`;
  return { added, removed, changed, unchangedCount, summary };
}

export type CdpSessionOpts = {
  endpoint?: string;
  fetchImpl?: typeof fetch;
  openWebSocket?: (url: string) => WsLike;
  timeoutMs?: number;
};

async function withCdpSession<T>(
  opts: CdpSessionOpts,
  fn: (call: (method: string, params?: Record<string, unknown>) => Promise<unknown>, target: BrowserCdpTarget) => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  const endpoint = opts.endpoint ?? cdpEndpointFromEnv();
  const timeoutMs = opts.timeoutMs ?? 15_000;
  let targets: BrowserCdpTarget[];
  try {
    targets = await listCdpTargets(endpoint, opts.fetchImpl ?? fetch);
  } catch (err) {
    return {
      ok: false,
      error: `browser CDP unreachable at ${endpoint}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const target = pickPageTarget(targets);
  if (!target?.webSocketDebuggerUrl) {
    return { ok: false, error: `no CDP page target with webSocketDebuggerUrl at ${endpoint}` };
  }
  const openWs = opts.openWebSocket ?? ((url: string) => new WebSocket(url) as unknown as WsLike);
  return await new Promise((resolve) => {
    let settled = false;
    const finish = (res: { ok: true; value: T } | { ok: false; error: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      resolve(res);
    };
    const timer = setTimeout(() => finish({ ok: false, error: `CDP timed out after ${timeoutMs}ms` }), timeoutMs);
    let nextId = 1;
    const pending = new Map<number, (msg: unknown) => void>();
    const ws = openWs(target.webSocketDebuggerUrl!);
    const call = (method: string, params?: Record<string, unknown>): Promise<unknown> => {
      const id = nextId++;
      return new Promise((res, rej) => {
        pending.set(id, (raw) => {
          const row = raw as { result?: unknown; error?: { message?: string } };
          if (row.error) rej(new Error(row.error.message ?? "CDP error"));
          else res(row.result);
        });
        ws.send(JSON.stringify({ id, method, params: params ?? {} }));
      });
    };
    ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data ?? "")) as { id?: number };
        if (typeof msg.id === "number" && pending.has(msg.id)) {
          const cb = pending.get(msg.id)!;
          pending.delete(msg.id);
          cb(msg);
        }
      } catch {
        /* ignore */
      }
    });
    ws.addEventListener("error", () => finish({ ok: false, error: "CDP WebSocket error" }));
    let started = false;
    const start = () => {
      if (started) return;
      started = true;
      void fn(call, target)
        .then((value) => finish({ ok: true, value }))
        .catch((err) => finish({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    };
    ws.addEventListener("open", start);
    const readyState = (ws as unknown as { readyState?: number }).readyState;
    if (typeof readyState === "number" && readyState === 1) start();
  });
}

/** Read a compact Accessibility Tree snapshot via CDP `Accessibility.getFullAXTree`. */
export async function readAccessibilityTree(
  opts: CdpSessionOpts & { maxNodes?: number } = {},
): Promise<{ ok: true; snapshot: AccessibilityTreeSnapshot } | { ok: false; error: string }> {
  const res = await withCdpSession(opts, async (call, target) => {
    await call("Accessibility.enable");
    const raw = (await call("Accessibility.getFullAXTree")) as { nodes?: RawAxNode[] };
    const nodes = compactAccessibilityNodes(Array.isArray(raw?.nodes) ? raw.nodes : [], opts.maxNodes);
    const byRef: Record<string, AccessibilityNode> = {};
    for (const n of nodes) byRef[n.ref] = n;
    return { url: target.url, capturedAt: Date.now(), nodes, byRef };
  });
  if (res.ok === false) return { ok: false, error: res.error };
  return { ok: true, snapshot: res.value };
}

/** Evaluate a JS expression in the active page via CDP `Runtime.evaluate` (returnByValue). */
export async function cdpEvalJs(
  expression: string,
  opts: CdpSessionOpts = {},
): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  return await withCdpSession(opts, async (call) => {
    const raw = (await call("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })) as { result?: { value?: unknown }; exceptionDetails?: { text?: string } };
    if (raw?.exceptionDetails) {
      throw new Error(raw.exceptionDetails.text ?? "Runtime.evaluate exception");
    }
    return raw?.result?.value;
  });
}

/** Click an interactive accessibility ref using its `backendDOMNodeId` via `DOM.resolveNode` + `click()`. */
export async function cdpClickRef(
  snapshot: AccessibilityTreeSnapshot,
  ref: string,
  opts: CdpSessionOpts = {},
): Promise<{ ok: true; clickedRef: string } | { ok: false; error: string }> {
  const node = snapshot.byRef[ref];
  if (!node) return { ok: false, error: `unknown accessibility ref: ${ref}` };
  if (node.backendDOMNodeId === undefined) {
    return { ok: false, error: `accessibility ref ${ref} has no backendDOMNodeId` };
  }
  const res = await withCdpSession(opts, async (call) => {
    const resolved = (await call("DOM.resolveNode", { backendNodeId: node.backendDOMNodeId })) as {
      object?: { objectId?: string };
    };
    const objectId = resolved?.object?.objectId;
    if (!objectId) throw new Error(`could not resolve DOM node for ${ref}`);
    await call("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: "function() { this.click(); return true; }",
      returnByValue: true,
    });
    return ref;
  });
  if (res.ok === false) return { ok: false, error: res.error };
  return { ok: true, clickedRef: res.value };
}

