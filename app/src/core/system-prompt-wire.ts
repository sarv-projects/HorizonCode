/**
 * HorizonCode `systemPromptUpdate: 'in-history'` reduced (internal design spec §5.7).
 *
 * KV-cache discipline: keep the **stable** assembler prefix on `req.system` and
 * append volatile tail (environment, rails, hooks) as a trailing user envelope
 * tagged `[harness-system-update]`, so the cached message prefix is not rewritten
 * when those sections change. Anthropic/OpenAI wires call `wireSystemPromptInHistory`
 * when `HZ_SYSTEM_PROMPT_IN_HISTORY=1`.
 *
 * Residual: per-model catalog flag; live cache-hit measurement (B-4).
 */

import type { ChatMsg, ProviderRequest } from "../contracts";
import { staticPrompt } from "./prompt";

export const SYSTEM_UPDATE_TAG = "[harness-system-update]";
export const SYSTEM_PROMPT_UPDATE_ENV = "HZ_SYSTEM_PROMPT_IN_HISTORY";
/** Explicit structured boundary between cache-stable prefix and volatile tail. */
export const SYSTEM_PROMPT_BOUNDARY = "\n\n<!-- hz:volatile-boundary -->\n\n";

export interface StructuredSystemPrompt {
  stablePrefix: string;
  volatileTail: string;
}

export function systemPromptUpdateInHistory(env: Record<string, string | undefined> = process.env): boolean {
  return env[SYSTEM_PROMPT_UPDATE_ENV] === "1";
}

/** Combine a structured system prompt using the explicit volatile boundary marker. */
export function joinStructuredSystem(parts: StructuredSystemPrompt): string {
  if (parts.volatileTail.trim() === "") return parts.stablePrefix;
  return `${parts.stablePrefix}${SYSTEM_PROMPT_BOUNDARY}${parts.volatileTail}`;
}

/**
 * Split stable prefix from volatile tail.
 *
 * Precedence:
 * 1. Explicit `{ stablePrefix, volatileTail }` object.
 * 2. Explicit `SYSTEM_PROMPT_BOUNDARY` marker emitted by the prompt assembler.
 * 3. Legacy fallback markers (`"\n\nEnvironment:"`, `"\nEnvironment:"`, `"\n\n# Environment"`).
 */
export function splitStableSystem(
  system: string | StructuredSystemPrompt,
): { stable: string; volatile: string } {
  if (typeof system !== "string") {
    return { stable: system.stablePrefix, volatile: system.volatileTail };
  }
  const explicitAt = system.indexOf(SYSTEM_PROMPT_BOUNDARY);
  if (explicitAt !== -1) {
    return {
      stable: system.slice(0, explicitAt),
      volatile: system.slice(explicitAt + SYSTEM_PROMPT_BOUNDARY.length),
    };
  }
  for (const marker of ["\n\nEnvironment:", "\nEnvironment:", "\n\n# Environment"]) {
    const at = system.indexOf(marker);
    if (at !== -1) {
      return { stable: system.slice(0, at), volatile: system.slice(at) };
    }
  }
  return { stable: system, volatile: "" };
}

/**
 * Append-only system delta for in-history mode (never rewrite leading system).
 * Call when a mid-session system section changes outside the provider wire path.
 */
export function appendSystemPromptUpdate(messages: ChatMsg[], volatileTail: string): ChatMsg[] {
  const tail = volatileTail.trim();
  if (tail === "") return messages;
  const envelope = `${SYSTEM_UPDATE_TAG}\n${tail}`;
  return [...messages, { role: "user", content: envelope }];
}

export function wireSystemPromptInHistory(req: ProviderRequest): ProviderRequest {
  const full = typeof req.system === "string" ? req.system : "";
  if (full.trim() === "") return req;
  const { stable, volatile } = splitStableSystem(full);
  const tail = volatile.trim() !== "" ? volatile : full !== stable ? full.slice(stable.length) : "";
  const stablePrefix = stable.trim() !== "" ? stable : staticPrompt();
  const messages: ChatMsg[] = [...(req.messages ?? [])];
  const envelope =
    `${SYSTEM_UPDATE_TAG}\n` +
    (tail.trim() !== "" ? tail : full.slice(stablePrefix.length).trim() || "(system rail)");
  messages.push({ role: "user", content: envelope });
  return { ...req, system: stablePrefix, messages };
}
