/**
 * openai-compatible.ts — a generic OpenAI chat-completions adapter.
 *
 * One OpenAI-chat-shaped provider parameterized by data — { name, baseUrl,
 * credential } — unlocks HorizonCode / Groq / Together / OpenRouter / xAI / vLLM /
 * NVIDIA-NIM / any compatible host as CONFIG, not code. It mirrors HorizonCode's
 * providers/openai-compatible.ts: the returned Provider.name is the configured
 * host id (e.g. "groq"), NOT the literal "openai-compatible".
 *
 * It reuses openai.ts's wire core (SSE loop, tool-call delta assembly,
 * finish-reason mapping, usage, bounded retry) through `streamOpenAiCompatible`
 * — there is no clone. The only thing this file decides is the Authorization
 * header, which is rendered from the credential (data), never from the provider
 * id (no `id.includes(...)` anywhere).
 */

import { homedir } from "node:os";
import type { Credential, Provider, ProviderEvent, ProviderRequest } from "../../contracts";
import { refreshOAuthAccessToken } from "../auth/refresh";
import { OAuthCredentialHandle } from "../auth/store";
import type { KernelClient } from "../kernel-client";
import type { ProviderOAuthEndpoints } from "../config";
import type { MessageFormatter } from "./message-formatter";
import { streamOpenAiCompatible } from "./openai";
import { normalizeToolCallEvents, type ToolIdRule } from "./tool-call-id";

export interface OpenAiCompatibleOptions {
  /** The real host id that becomes Provider.name (e.g. "groq"), not a literal. */
  name: string;
  /** The endpoint root; the request POSTs to `<baseUrl>/v1/chat/completions`. */
  baseUrl: string;
  /** How the host is authenticated (contracts.ts `Credential`). */
  credential: Credential;
  maxTokens?: number;
  oauth?: ProviderOAuthEndpoints;
  home?: string;
  /** Kernel client for OwnerLog-routed OAuth refresh commits (ruling **1305**). */
  kernel?: KernelClient;
  /** H-4: optional config-selected formatter; absent → native converter. */
  messageFormatter?: MessageFormatter;
  /** Optional extra request headers (from catalog/provider metadata). */
  headers?: Record<string, string>;
  /** V-15: optional data rule for vendors that constrain tool-call ids. */
  toolIdRule?: ToolIdRule;
}

/**
 * Render the Authorization header value from a credential, or `undefined` for a
 * keyless host. `apiKey` and `oauth` both use a Bearer token; `none` sends no
 * header at all. This is the whole auth policy — a pure function of the
 * credential, never of the provider name.
 */
function authorizationHeader(credential: Credential): string | undefined {
  if (credential.kind === "apiKey") return `Bearer ${credential.value}`;
  if (credential.kind === "oauth") return `Bearer ${credential.accessToken}`;
  return undefined; // kind "none" — a keyless host (e.g. a local vLLM)
}

/**
 * Build a Provider for any OpenAI-chat-compatible host. The returned provider's
 * `name` is the configured host id so logs, banners and errors read as the host
 * itself.
 */
export function createOpenAiCompatibleProvider(opts: OpenAiCompatibleOptions): Provider {
  let credential = opts.credential;
  const home = opts.home ?? homedir();
  const oauthHandle =
    opts.credential.kind === "oauth" ? new OAuthCredentialHandle(opts.name, home) : undefined;
  if (oauthHandle) oauthHandle.bindCredential(opts.credential);
  const wire = (): Parameters<typeof streamOpenAiCompatible>[0] => ({
    name: opts.name,
    baseUrl: opts.baseUrl,
    maxTokens: opts.maxTokens,
    messageFormatter: opts.messageFormatter,
    headers: opts.headers,
    getAuthorization: () => {
      const live = oauthHandle?.pollCredential() ?? credential;
      return authorizationHeader(live);
    },
    onUnauthorized:
      opts.oauth && credential.kind === "oauth"
        ? async () => {
            const next = await refreshOAuthAccessToken(opts.name, opts.oauth!, home, fetch, opts.kernel);
            if (!next || next.kind !== "oauth") return false;
            credential = next;
            oauthHandle?.bindCredential(next);
            return true;
          }
        : undefined,
  });
  const provider: Provider = {
    name: opts.name,
    stream: (req: ProviderRequest): AsyncIterable<ProviderEvent> => streamOpenAiCompatible(wire(), req),
  };
  if (opts.toolIdRule === undefined) return provider;
  // V-15: opt-in, data-driven id normalization. Without a rule the adapter is
  // byte-identical; tool results later reference the ids the loop saw here.
  const rule = opts.toolIdRule;
  return {
    name: provider.name,
    async *stream(req: ProviderRequest): AsyncIterable<ProviderEvent> {
      for await (const event of provider.stream(req)) {
        yield* normalizeToolCallEvents([event], rule);
      }
    },
  };
}
