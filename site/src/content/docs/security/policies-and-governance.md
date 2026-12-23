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

In the current Rust kernel (`kernel/src/managed_policy.rs`), `hzManagedPolicy` is an **Ed25519-signed envelope** embedded in `policy.json` and verified against trusted public keys supplied in `HZ_MANAGED_POLICY_PUBKEYS`:

- **Canonical signing payload**: `hz-managed-policy-v1\nkey_id=<id>\npayload_sha256=<hex>\nexpires_at=<rfc3339>`
- **Verification behavior**: The kernel validates the Ed25519 signature, checks `payload_sha256` against the canonical policy payload, and rejects expired or unknown-key envelopes fail-closed.

> **Scope note:** Org-wide wildcard `providers` / `models` / `tools` / `mcp` policy filters and `{identity:<id>}` gateway header interpolation are not yet wired in `app/src/`; workspace-level tool/command rules are enforced via `policy.json` and `execpolicy.rs`.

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
