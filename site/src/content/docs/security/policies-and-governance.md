---
title: Policies & Governance
description: Enterprise managed policies (hzManagedPolicy), wildcard provider/model/tool governance, shared identity auth headers, and Ed25519 capability leases.
---

HorizonCode enforces security boundaries out-of-process in the compiled Rust kernel (`hz-kernel`). For teams and regulated environments, **managed policies** (`hzManagedPolicy`) layer organization-wide allow/deny rules on top of the kernel's fail-closed defaults.

## Precedence model

Every tool call, provider connection, and MCP server invocation is evaluated in strict **deny-first** order:

1. **Kernel hard denies** — Paths outside the workspace boundary, forbidden secret files, and unverified symlinks are unconditionally blocked.
2. **Managed policy denies (`hzManagedPolicy`)** — Organization-level deny rules cannot be bypassed by `--permission-mode bypass-permissions`, CLI flags, or repository-level `.hz/hzcode.json` files.
3. **Managed policy allowlists** — When an allowlist is configured (for providers, models, tools, or MCP servers), any unmatched target fails closed.
4. **Interactive permission mode** — `default`, `plan`, `accept-edits`, `read-only`, or `full-auto` governs remaining permitted operations.

## Wildcard governance (`hzManagedPolicy`)

Managed policies support glob-style wildcard patterns across providers, models, built-in tools, and MCP servers:

```json
{
  "hzManagedPolicy": {
    "providers": {
      "allow": ["anthropic", "openai", "azure-*"],
      "deny": ["*untrusted*"]
    },
    "models": {
      "allow": ["claude-*", "gpt-5*"],
      "deny": ["*-preview"]
    },
    "tools": {
      "deny": ["web_search", "shell_session"]
    },
    "mcp": {
      "allow": ["internal-*"],
      "deny": ["*"]
    }
  }
}
```

| Rule scope | Match target | Behavior when `allow` is set |
| --- | --- | --- |
| `providers` | Built-in or custom provider ID | Only matching providers can be selected or connected |
| `models` | Model ID (`claude-sonnet-4-6`, `gpt-5-codex`, etc.) | Unlisted models are blocked in `/model` and headless runs |
| `tools` | Static tool name (`shell`, `web_fetch`, `edit`, etc.) | Denied tools are hidden from the model and refused by the kernel |
| `mcp` | MCP server ID from `.hz/mcp.json` or user config | Unapproved MCP servers are never spawned |

## Shared authentication headers (`{identity:<id>}`)

Enterprise LLM gateways (such as corporate proxies, LiteLLM, or Portkey) often require caller-bound identity headers without duplicating secrets across every developer's `.hz/providers.json`.

HorizonCode supports `{identity:<id>}` interpolation tokens in custom provider headers, resolving the credential from the user's OS keyring (or `0600` credential store) at request time without ever writing the token to disk or session transcripts:

```json
{
  "providers": [
    {
      "id": "corp-gateway",
      "baseUrl": "https://llm.internal.example/v1",
      "headers": {
        "X-Corp-Identity": "{identity:corp-sso}",
        "X-Team": "platform-eng"
      }
    }
  ]
}
```

## Ed25519 capability leases & receipt verification

When a session is granted temporary elevated access (for example, approving a mutating command or scoped shell lease), the Rust kernel mints a signed **Ed25519 capability lease** bound to:

- the exact workspace root and session ID,
- the specific action class (`fs.write`, `shell.exec`, etc.), and
- an explicit expiration window and nonce (preventing replay).

Every policy evaluation and tool execution is appended to the workspace's hash-chained receipt log. Verify a completed session offline at any time:

```bash
hzcode session verify <session-id>
```

> **Network posture note:** Kernel filesystem boundaries and policy decisions are strictly enforced, while child-process shell network egress is reported honestly as `egress:advisory` on standard hosts (never falsely claimed as enforced).
