# Kernel & Guard G1

## Authority Separation

- TypeScript (`app/src/`) owns LLM orchestration, context assembly, and TUI rendering.
- Rust (`kernel/src/` → `hz-kernel`) owns policy evaluation (`deny > lease > ask`), target-bound leases, sandboxing, and hash-chained receipt persistence.

## EffectHost Spine Invariants

- When a trusted `hz-kernel` binary is present, HorizonCode defaults to `HZ_EFFECT_HOST_KERNEL=require` and `HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK=1`.
- `HZ_EFFECT_HOST_KERNEL_EXTENDED=1` routes `hooks.json` and MCP tool invocations through the kernel `OwnerLog`.
- `HZ_R170_SQLITE_BARRIER=1` and `HZ_R172_REQUIRE_KEYED=1` enforce SQLite mutator latches and keyed v2 issuer stamps on guarded receipts.
- `HZ_HUMAN_PRINCIPAL_STRICT=1` and `HZ_HUMAN_CRYPTO_PRINCIPAL=1` bind interactive approvals to a local human principal signature (`humanSig`).
