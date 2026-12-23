/**
 * kernel.ts — thin facade over the split trust-boundary modules:
 * - kernel-policy.ts   (path containment, policy rules, protected paths, leases/grants)
 * - kernel-receipts.ts (chain preimages, keyed anchors, private chain I/O)
 * - kernel-local.ts    (LocalKernel in-process fallback / parity target)
 * - kernel-client.ts   (KernelClient Rust NDJSON/socket transport + pin verification)
 */

export {
  KNOWN_GUARD_KINDS,
  findActiveSessionGrant,
  isMemoryManifestWrite,
  isSensitiveWriteTarget,
  loadPolicy,
  memoryManifestPathForStateDir,
  patternMatches,
  protectedPathRefusal,
  resolveSymlinkChain,
  resolvedInside,
  shellCommandReferencesKernelState,
  unknownKindRefusal,
  workspaceFromKernelStateDir,
  type LeaseMintOpts,
} from "./kernel-policy";

export {
  acceptLegacyAnchorsFromEnv,
  acceptLegacyAnchorsForStateDir,
  anchorKeyFromEnv,
  anchorKeyForStateDir,
  sanitizeStream,
  streamNameRefusal,
} from "./kernel-receipts";

export { LocalKernel, type ReconcileBarrierStatus } from "./kernel-local";

export {
  KernelClient,
  KernelRefusal,
  kernelBinaryCandidates,
  resolveKernelBinary,
  resolveKernelSocketPath,
  resolveSandboxExecBinary,
  type KernelClientOptions,
} from "./kernel-client";
