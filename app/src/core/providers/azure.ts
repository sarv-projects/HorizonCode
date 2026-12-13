/**
 * azure.ts — native Azure OpenAI adapter (ruling **1290**).
 *
 * Azure OpenAI is deployment-scoped: POST
 * `{endpoint}/openai/deployments/{deployment}/chat/completions?api-version=…`
 * with an `api-key` header (never Bearer). The request `model` IS the
 * deployment name. Everything else — SSE loop, tool assembly, retries — is
 * the shared OpenAI-compatible wire core (`streamOpenAiCompatible`); this
 * file only supplies the URL builder + api-key auth shape. Credentials are
 * env-only (`AZURE_OPENAI_API_KEY` via config resolution); no writes.
 */

import type { Provider, ProviderRequest } from "../../contracts";
import type { MessageFormatter } from "./message-formatter";
import { streamOpenAiCompatible, type OpenAiWireSettings } from "./openai";

export const DEFAULT_AZURE_API_VERSION = "2024-10-21";

/** Deployment-scoped chat-completions URL for one Azure resource endpoint. */
export function azureChatCompletionsUrl(endpoint: string, deployment: string, apiVersion: string): string {
  const root = endpoint.replace(/\/+$/, "");
  return `${root}/openai/deployments/${encodeURIComponent(deployment)}/chat/completions?api-version=${encodeURIComponent(apiVersion)}`;
}

export interface AzureOpenAiOptions {
  /** Provider name recorded in notices/errors. Default `azure`. */
  name?: string;
  /** Resource endpoint root, e.g. `https://res.openai.azure.com`. */
  endpoint: string;
  /** Raw API key (sent as the `api-key` header value, never Bearer). */
  apiKey: string;
  /** `api-version` query value. Default `2024-10-21`. */
  apiVersion?: string;
  maxTokens?: number;
  messageFormatter?: MessageFormatter;
  headers?: Record<string, string>;
  /** Transport override (tests); threaded through wire retry settings. */
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  retry?: OpenAiWireSettings["retry"];
}

export function createAzureOpenAiProvider(opts: AzureOpenAiOptions): Provider {
  const name = opts.name !== undefined && opts.name !== "" ? opts.name : "azure";
  const apiVersion = opts.apiVersion ?? DEFAULT_AZURE_API_VERSION;
  const endpoint = opts.endpoint;
  const settings: OpenAiWireSettings = {
    name,
    baseUrl: endpoint,
    maxTokens: opts.maxTokens,
    messageFormatter: opts.messageFormatter,
    headers: opts.headers,
    authorization: opts.apiKey,
    authorizationHeaderName: "api-key",
    chatCompletionsUrl: (model: string) => azureChatCompletionsUrl(endpoint, model, apiVersion),
    retry: { ...opts.retry, ...(opts.fetch !== undefined ? { fetch: opts.fetch } : {}) },
  };
  return {
    name,
    stream: (req: ProviderRequest) => streamOpenAiCompatible(settings, req),
  };
}
