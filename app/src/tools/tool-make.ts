/**
 * tool-make.ts — 3-channel Tool.make contract & scoped overlay registry.
 *
 * Separates every tool return into three explicit channels:
 *  1. `data`     — typed machine value for Code Mode / programmatic callers
 *  2. `content`  — bounded head+tail model-facing text (with optional spool callback)
 *  3. `metadata` — compact UI-only metadata (never fed into model history)
 *
 * Backward-compatible with legacy `ToolResult`: `output` mirrors `content` so
 * existing loop/UI callers continue working unchanged.
 */

import type { GuardAction, Tool, ToolContext, ToolExposure, ToolResult } from "../contracts";

export const DEFAULT_MAX_CONTENT_CHARS = 16_000;

export interface ToolChannels<TData = unknown> {
  data: TData;
  content: string;
  metadata?: Record<string, unknown>;
}

export interface ThreeChannelOutcome<TData = unknown> {
  ok?: boolean;
  /** Structured machine value returned to Code Mode / programmatic callers. */
  data: TData;
  /** Optional explicit model-facing text; defaults to compact JSON/string of `data`. */
  content?: string;
  /** Compact UI-only metadata (badges, timings, counts). */
  metadata?: Record<string, unknown>;
  error?: string;
  childEffectIds?: string[];
}

export interface MakeToolOptions<TData = unknown> {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  concurrencyClass?: "shared" | "exclusive";
  exposure?: ToolExposure;
  searchInfo?: { keywords: string[] };
  maxContentChars?: number;
  /** Optional spool callback invoked when `content` exceeds `maxContentChars`. */
  onSpill?: (fullContent: string, toolName: string) => string | undefined;
  guardAction?(args: Record<string, unknown>, workspace: string): GuardAction | undefined;
  admit?(
    args: Record<string, unknown>,
    workspace: string,
  ): { kind: "guard"; action: GuardAction; also?: GuardAction[] } | { kind: "session-state" } | undefined;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ThreeChannelOutcome<TData>>;
}

/**
 * Deterministic head+tail truncation so model context stays bounded while
 * preserving both the opening context and trailing summary/error lines.
 */
export function boundToolContent(
  raw: string,
  maxChars: number = DEFAULT_MAX_CONTENT_CHARS,
  spillRef?: string,
): { text: string; truncated: boolean; originalChars: number } {
  const originalChars = raw.length;
  const limit = Math.max(128, Math.floor(maxChars));
  if (originalChars <= limit) {
    return { text: raw, truncated: false, originalChars };
  }
  const omitted = originalChars - limit;
  const suffix = spillRef ? ` (full output spooled: ${spillRef})` : "";
  const marker = `\n...[truncated ${omitted} chars${suffix}]...\n`;
  const budget = Math.max(32, limit - marker.length);
  const headChars = Math.ceil(budget * 0.6);
  const tailChars = Math.max(0, budget - headChars);
  const head = raw.slice(0, headChars);
  const tail = tailChars > 0 ? raw.slice(originalChars - tailChars) : "";
  return {
    text: `${head}${marker}${tail}`,
    truncated: true,
    originalChars,
  };
}

/**
 * Normalize either a 3-channel `ToolResult` or a legacy `{ ok, output }` result
 * into `{ data, content, metadata }`.
 */
export function extractToolChannels(result: ToolResult): ToolChannels {
  const content = result.content ?? result.output ?? "";
  let data: unknown = result.data;
  if (data === undefined) {
    const trimmed = content.trim();
    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      try {
        data = JSON.parse(trimmed);
      } catch {
        data = content;
      }
    } else {
      data = content;
    }
  }
  return {
    data,
    content,
    ...(result.metadata !== undefined ? { metadata: result.metadata } : {}),
  };
}

/**
 * Construct a standard `Tool` backed by the 3-channel `Tool.make` contract.
 */
export function makeTool<TData = unknown>(spec: MakeToolOptions<TData>): Tool {
  const maxChars = spec.maxContentChars ?? DEFAULT_MAX_CONTENT_CHARS;
  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    ...(spec.concurrencyClass !== undefined ? { concurrencyClass: spec.concurrencyClass } : {}),
    ...(spec.exposure !== undefined ? { exposure: spec.exposure } : {}),
    ...(spec.searchInfo !== undefined ? { searchInfo: spec.searchInfo } : {}),
    ...(spec.guardAction ? { guardAction: spec.guardAction.bind(spec) } : {}),
    ...(spec.admit ? { admit: spec.admit.bind(spec) } : {}),
    async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
      const outcome = await spec.run(args, ctx);
      const ok = outcome.ok ?? outcome.error === undefined;
      const rawContent =
        outcome.content !== undefined
          ? outcome.content
          : typeof outcome.data === "string"
            ? outcome.data
            : outcome.data === undefined
              ? ""
              : JSON.stringify(outcome.data);
      const spillRef =
        rawContent.length > maxChars && spec.onSpill ? spec.onSpill(rawContent, spec.name) : undefined;
      const bounded = boundToolContent(rawContent, maxChars, spillRef);
      const metadata: Record<string, unknown> | undefined =
        bounded.truncated || outcome.metadata
          ? {
              ...(outcome.metadata ?? {}),
              ...(bounded.truncated
                ? {
                    truncated: true,
                    originalChars: bounded.originalChars,
                    ...(spillRef ? { spillRef } : {}),
                  }
                : {}),
            }
          : undefined;
      return {
        ok,
        output: bounded.text,
        content: bounded.text,
        data: outcome.data,
        ...(metadata !== undefined ? { metadata } : {}),
        ...(outcome.error !== undefined ? { error: outcome.error } : {}),
        ...(outcome.childEffectIds !== undefined ? { childEffectIds: outcome.childEffectIds } : {}),
      };
    },
  };
}

/**
 * Scoped tool overlay registry: registering a tool overlays any existing tool
 * with the same name, and invoking the returned disposer cleanly reveals the
 * exact prior registration (LIFO per tool name).
 */
export class ScopedToolRegistry {
  private readonly stacks = new Map<string, Tool[]>();

  constructor(initial: Iterable<Tool> = []) {
    for (const tool of initial) {
      this.stacks.set(tool.name, [tool]);
    }
  }

  /** Register a tool overlay and return an idempotent disposer that restores the prior entry. */
  registerScoped(tool: Tool): () => void {
    const stack = this.stacks.get(tool.name) ?? [];
    stack.push(tool);
    this.stacks.set(tool.name, stack);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const cur = this.stacks.get(tool.name);
      if (!cur) return;
      const idx = cur.lastIndexOf(tool);
      if (idx !== -1) cur.splice(idx, 1);
      if (cur.length === 0) this.stacks.delete(tool.name);
    };
  }

  /** Run an async callback with a temporary set of tool overlays, always restoring on exit. */
  async withOverlay<T>(tools: Iterable<Tool>, fn: () => Promise<T>): Promise<T> {
    const disposers: Array<() => void> = [];
    for (const tool of tools) {
      disposers.push(this.registerScoped(tool));
    }
    try {
      return await fn();
    } finally {
      for (let i = disposers.length - 1; i >= 0; i -= 1) {
        disposers[i]!();
      }
    }
  }

  get(name: string): Tool | undefined {
    const stack = this.stacks.get(name);
    return stack && stack.length > 0 ? stack[stack.length - 1] : undefined;
  }

  has(name: string): boolean {
    return this.get(name) !== undefined;
  }

  list(): Tool[] {
    const out: Tool[] = [];
    for (const stack of this.stacks.values()) {
      if (stack.length > 0) out.push(stack[stack.length - 1]!);
    }
    return out;
  }

  get size(): number {
    return this.stacks.size;
  }
}
