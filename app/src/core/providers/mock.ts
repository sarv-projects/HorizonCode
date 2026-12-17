/**
 * mock.ts — test-harness-only offline provider.
 *
 * Product builds do not enable this unless `HZ_ALLOW_MOCK_PROVIDER=1` (test preload,
 * gate E2E, harness spawns). Use `createScriptedProvider` for deterministic model
 * behaviour in unit tests; keep mock for legacy smoke paths that still pass `--mock`.
 *
 * When allowed: deterministic, instant and offline — one short greeting line and,
 * for “list files” style prompts, exactly one `glob` tool call so guard/receipt/
 * tool-card plumbing runs end to end without a second tool call in the same exchange.
 */

/** Gate mock behind an explicit env switch so normal CLI runs never use it. */
export function mockProviderAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HZ_ALLOW_MOCK_PROVIDER === "1";
}

import type { ChatMsg, Provider, ProviderEvent, ProviderRequest } from "../../contracts";
import { textFromChatContent } from "../chat-content";

export const MOCK_GREETING = "Hi! I am HzCode running in mock mode. Configure a provider key to talk to a real model.";
/** Said before the single tool call, so the turn reads like a conversation. */
export const MOCK_LOOKING = "Let me look at what is in this workspace.";
/** A request containing this makes the mock stream a short reasoning block first. */
export const MOCK_THINK_REQUEST = /think hard/i;
export const MOCK_TOOL_CALL_ID = "mock-1";

/** The one request the mock can act on: /list files|what.*here|ls\b/i */
export const MOCK_FILE_REQUEST = /list files|what.*here|ls\b/i;
/** Server interjection test: slow stream so `session.interject` can arrive mid-turn. */
export const MOCK_INTERJECT_SERVER_TEST = "HZ_INTERJECT_SERVER_TEST";

function lastMessage(messages: ChatMsg[]): ChatMsg | undefined {
  return messages.length > 0 ? messages[messages.length - 1] : undefined;
}

function latestUserText(messages: ChatMsg[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg && msg.role === "user") return typeof msg.content === "string" ? msg.content : "";
  }
  return "";
}

/** One short, honest summary of whatever the tool returned. */
function summarize(toolName: string, output: string): string {
  const text = typeof output === "string" ? output.trim() : "";
  if (text === "") return `Mock mode: the ${toolName} tool returned nothing.`;
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  const first = (lines[0] ?? "").trim();
  const shown = first.length > 160 ? first.slice(0, 160) + "\u2026" : first;
  const extra = lines.length > 1 ? ` (${lines.length} lines)` : "";
  return `Mock mode: the ${toolName} tool returned ${text.length} characters${extra}. First line: ${shown}`;
}

function createLiveMockProvider(): Provider {
  return {
    name: "mock",

    async *stream(req: ProviderRequest): AsyncIterable<ProviderEvent> {
      if (req.signal.aborted) {
        yield { type: "done", stopReason: "abort" };
        return;
      }
      const messages = Array.isArray(req.messages) ? req.messages : [];
      const last = lastMessage(messages);

      // Second turn of the single tool exchange: summarize the result and stop.
      if (last && last.role === "tool") {
        yield { type: "text", text: summarize(last.toolName ?? "tool", textFromChatContent(last.content)) };
        yield { type: "done", stopReason: "end" };
        return;
      }

      if (MOCK_THINK_REQUEST.test(latestUserText(messages))) {
        yield { type: "thinking", text: "The user wants a considered answer.\n" };
        yield { type: "thinking", text: "I can simply greet them.\n" };
      }

      // A loop is impossible: a tool result always takes the branch above and ends
      // the turn, so the mock can call a tool only once per exchange.
      if (latestUserText(messages).includes(MOCK_INTERJECT_SERVER_TEST)) {
        yield { type: "text", text: "slow " };
        for (let tick = 0; tick < 120; tick += 1) {
          if (req.signal.aborted) break;
          await new Promise((resolve) => setTimeout(resolve, 25));
          yield { type: "text", text: `${tick} ` };
        }
        yield { type: "done", stopReason: req.signal.aborted ? "abort" : "end" };
        return;
      }

      if (MOCK_FILE_REQUEST.test(latestUserText(messages))) {
        yield { type: "text", text: MOCK_LOOKING };
        yield { type: "tool_call", id: MOCK_TOOL_CALL_ID, name: "glob", arguments: JSON.stringify({ pattern: "*" }) };
        yield { type: "done", stopReason: "tool_use" };
        return;
      }

      yield { type: "text", text: MOCK_GREETING };
      yield { type: "done", stopReason: "end" };
    },
  };
}

/** Disabled mock: one clear error event instead of silent offline chat. */
function createDisabledMockProvider(): Provider {
  const message =
    "Mock provider is disabled. Set HZ_PROVIDER and an API key (see hzcode login / docs/33-handoff). " +
    "For automated tests only, set HZ_ALLOW_MOCK_PROVIDER=1.";
  return {
    name: "mock",
    async *stream(): AsyncIterable<ProviderEvent> {
      yield { type: "error", message };
      yield { type: "done", stopReason: "end" };
    },
  };
}

export function createMockProvider(env: NodeJS.ProcessEnv = process.env): Provider {
  if (!mockProviderAllowed(env)) return createDisabledMockProvider();
  return createLiveMockProvider();
}
