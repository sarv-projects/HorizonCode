/**
 * `hzcode doctor` (T-10): a diagnose-only environment report.
 *
 * Every check answers one question ("will this install behave?") with OK, WARN
 * or FAIL and, for anything not OK, a one-line fix hint. Nothing is changed and
 * no key is ever printed: the provider line says whether a key exists and where
 * it came from, never the value. The one filesystem touch is the kernel's own
 * `--selftest`, which works in a scratch directory under the OS temp dir that
 * the kernel removes (and that this module removes again) when it finishes.
 *
 * Everything the checks read is injected (`DoctorEnv`), so the tests drive each
 * line with a fake environment and no real terminal, kernel or network.
 */

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { accessSync, constants, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import * as path from "node:path";
import { CodeModeExecution } from "./code-mode-execution";
import { Op } from "./code-mode-vm";
import { LogRing, readyBody, statuszBody } from "./diag-server";
import { catalogModel, loadCatalog } from "./catalog/catalog";
import { parseModelsPollIntervalMs } from "./catalog/catalog-poll";
import { handoffStorePublication, summarizeHandoffStore } from "./memory/handoff";
import { summarizeProviderFailureCodes } from "./providers/failure-codes";
import { docs30SkipBacklogCount } from "./docs30-skip-backlog";
import { oauthCredentialsDbPath } from "./auth/credential-db";
import { readOAuthRefreshGeneration } from "./auth/oauth-refresh-notify";
import { readOAuthToken } from "./auth/store";
import { configErrorGuidance, defaultConfigPath, loadConfig, missingKey, readConfigFile, type EnvLike } from "./config";
import {
  kernelDetachEnvRequested,
  kernelDetachPeerHonesty,
} from "./kernel-detach-peer-honesty";
import { assessKernelSupervisorBinary } from "./kernel-binary-seal";
import { hostSupervisorLeaseHonesty } from "./kernel-supervisor-host";
import { bootBirthHonesty } from "./boot-birth-honesty";
import {
  ownerWorkerAncestorHonesty,
  ownerWorkerPipeEnvRequested,
} from "./owner-worker-ancestor-honesty";
import { projectProductGuardG1WireDoctorEnv } from "./guard-g1-wire";
import { guardG1WireDoctorFixLines, guardG1WireHonesty } from "./guard-g1-wire-honesty";
import {
  humanApprovalPrincipalDoctorFixLines,
  humanApprovalPrincipalHonesty,
  humanCryptoPrincipalEnvRequested,
  humanCryptographicPrincipalVerifierAvailable,
} from "./human-approval-principal-honesty";
import { resolveKernelBinary, resolveSandboxExecBinary } from "./kernel";
import { verifyKernelPin, type KernelPinResult } from "./kernel-pin";
import { hzEventCoverageReport } from "./event-catalogue";
import { memoryTopicsPublication, summarizeMemoryTopics } from "./memory/manifest";
import { memoryBanksPublication, summarizeMemoryBanks } from "./memory/store";
import { savedAllowsPath, savedAllowsPublication, summarizeSavedAllows } from "./saved-allows";
import { workspaceTrustGate, workspaceTrustNextSteps } from "./trust";
import {
  formatSessionKernelReconcileDoctorDetail,
  summarizeSessionKernelReconcileDoctor,
} from "./session-kernel-reconcile";
import { kernelStateDir } from "./paths";
import { tuiFullscreenBlocksLabel } from "../tui/escape-writer";
import { resolveTuiScreenMode } from "../tui/screen-mode";
import { detectColorLevel } from "../tui/style";
import { egressProxyFromEnv } from "./egress-env";
import {
  effectHostDoctorFixLines,
  effectHostDoctorPosture,
  effectHostPrototypeHonestyDoctorHint,
} from "./effect-host-posture";
import { postimageReplayDoctorFixLines, postimageReplayDoctorPosture } from "./effect-postimage-replay";
import {
  assessReceiptIssuerDoctorPosture,
  formatReceiptIssuerDoctorDetail,
} from "./receipt-issuer-doctor";
import { applyEffectHostKernelFromUserConfig, applyEffectHostKernelSandboxDefault } from "./effect-host-runtime";
import { effectReconcileBlockDoctorHint } from "./effect-reconcile-block";
import { formatEffectReconcileProbeSummary, probeEffectReconcile } from "./effect-reconcile-probe";
import {
  formatTerminalProbeSummary,
  probeWorkspaceTerminalReadOnly,
} from "./effect-reconcile-probe-terminal";
import {
  captureTerminalRunCapabilitySnapshot,
  formatTerminalRunCapabilityDoctorLine,
} from "./receipt-run-terminal";
import { tlsMitmPosture } from "./egress-tls-mitm";
import { netnsConnectDenialPosture } from "./sandbox-netns-denial";
import {
  assessNetnsParentProxyReachability,
  assessNetnsSpawnRoutedProxyWiring,
} from "./sandbox-netns-proxy";
import {
  assessNetnsSpawnVethRoutedStackPosture,
  type NetnsSpawnVethRoutedPosture,
} from "./sandbox-netns-spawn-veth";
import {
  assessNetnsSpawnWrappedConnectPosture,
  type NetnsSpawnWrappedConnectPosture,
} from "./sandbox-netns-spawn-wrapped-connect";
import {
  assessNetnsSpawnWrappedExecCreateConnectPosture,
  type NetnsSpawnWrappedExecCreatePosture,
} from "./sandbox-netns-spawn-wrapped-exec-create-connect";
import {
  assessSandboxNetnsProductSpawnPosture,
  sandboxNetnsProductSpawnDoctorFixLines,
  type SandboxNetnsProductSpawnPosture,
} from "./sandbox-netns-spawn-product-default";
import {
  assessNetnsVethBridgePosture,
  assessNetnsVethRoutedConnectPosture,
  type NetnsVethBridgePosture,
} from "./sandbox-netns-veth";
import { netnsEgressRoutePosture } from "./sandbox-netns-route";
import {
  assessProductNetnsCapability,
  formatProductNetnsCapabilityDoctorDetail,
  PRODUCT_NETNS_TLS_MITM_RESIDUAL,
  projectProductNetnsDoctorEnv,
} from "./sandbox-netns-runtime";
import {
  assessSandboxExecVethJoinPosture,
  assessSandboxExecVethJoinSpawnWiring,
  type SandboxExecVethJoinPosture,
} from "./sandbox-exec-veth-join";
import {
  assessSandboxExecVethCreatePosture,
  assessSandboxExecVethCreateSpawnWiring,
  type SandboxExecVethCreatePosture,
} from "./sandbox-exec-veth-create";
import { sandboxPlatformHonesty } from "./sandbox-platform-honesty";
import { assessKernelShellExecDoctorPosture } from "./kernel-shell-exec-doctor";
import { jsonlFsyncEnabled } from "./jsonl-append";
import { workspaceMountPosture } from "./workspace-mount";
import { assessBestOfNDoctor, formatBestOfNDoctorDetail } from "./best-of-n-doctor";
import {
  assessWebSearchDoctor,
  formatWebSearchDoctorDetail,
  WEB_SEARCH_DOCTOR_FIX_LINES,
} from "./web-search-doctor";
import {
  assessVisionDoctor,
  formatVisionDoctorDetail,
  VISION_DOCTOR_FIX_LINES,
} from "./vision-doctor";
import {
  assessSpeculationDoctor,
  formatSpeculationDoctorDetail,
  SPECULATION_DOCTOR_FIX_LINES,
} from "./speculation-doctor";
import { formatWorktreePoolLines, inspectWorktreePool, worktreePoolMaxFromEnv } from "./worktree-pool";
import { workspaceSnapshotHonesty } from "./workspace-snapshot";
import { parseAnthropicCacheKeepaliveMs } from "./providers/anthropic-cache-keepalive";
import {
  assessCacheHitProbeDoctor,
  formatCacheHitProbeDoctorDetail,
} from "./providers/cache-hit-probe-doctor";
import {
  assessResponsesSteerDoctor,
  formatResponsesSteerDoctorDetail,
} from "./providers/responses-steer-doctor";
import { metricContract } from "./metrics";
import { inspectLocalHumanKey } from "./human-principal-keys";

const REPO_ROOT = path.resolve(((import.meta as { dir?: string }).dir ?? path.dirname(fileURLToPath(import.meta.url))), "../../..");
const LICENSE_STATUS_DOC = "docs/LICENSE-STATUS.md";

export type DoctorStatus = "ok" | "warn" | "fail";

export interface DoctorCheck {
  /** Stable machine id (the JSON output keys on it). */
  id: string;
  /** Short human label for the table. */
  label: string;
  status: DoctorStatus;
  detail: string;
  /** What to do about it; present for every warn and fail. */
  hint?: string;
}

/** The result of running an external command (injected so tests need no processes). */
export interface SpawnResult {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface DoctorEnv {
  env: EnvLike;
  workspace: string;
  home: string;
  bunVersion: string | undefined;
  stdinIsTTY: boolean;
  stdoutIsTTY: boolean;
  /** Run a command with a timeout. Must not throw. */
  run: (cmd: string, args: string[], timeoutMs: number) => SpawnResult;
  /** Where the kernel binary is, or undefined when there is none. */
  kernelBinary: string | undefined;
  /** Explicit pin manifest (tests); defaults to `<repo>/kernel/kernel.sha256`. */
  kernelPinManifest?: string;
  /** True when the user explicitly accepted an untrusted kernel (--allow-untrusted). */
  allowUntrusted?: boolean;
  /** Host OS for cross-platform honesty checks (tests); defaults to `process.platform`. */
  platform?: string;
}

export interface RealDoctorEnvOptions {
  allowUntrusted?: boolean;
  kernelPinManifest?: string;
}

export function realDoctorEnv(workspace: string, env: EnvLike = process.env, opts: RealDoctorEnvOptions = {}): DoctorEnv {
  return {
    env,
    workspace,
    home: homedir(),
    bunVersion: (process.versions as { bun?: string }).bun,
    stdinIsTTY: Boolean(process.stdin.isTTY),
    stdoutIsTTY: Boolean(process.stdout.isTTY),
    run: (cmd, args, timeoutMs) => {
      try {
        const r = spawnSync(cmd, args, { encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"], env: env as NodeJS.ProcessEnv });
        if (r.error) return { ok: false, status: null, stdout: "", stderr: r.error.message };
        return { ok: r.status === 0, status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
      } catch (err) {
        return { ok: false, status: null, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
      }
    },
    kernelBinary: resolveKernelBinary(env),
    ...(opts.kernelPinManifest !== undefined ? { kernelPinManifest: opts.kernelPinManifest } : {}),
    ...(opts.allowUntrusted === true ? { allowUntrusted: true } : {}),
  };
}

const ok = (id: string, label: string, detail: string): DoctorCheck => ({ id, label, status: "ok", detail });
const warn = (id: string, label: string, detail: string, hint: string): DoctorCheck => ({ id, label, status: "warn", detail, hint });
const fail = (id: string, label: string, detail: string, hint: string): DoctorCheck => ({ id, label, status: "fail", detail, hint });

function parseVersion(v: string): [number, number, number] {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
}

/** The oldest Bun this tree is known to run on; the suite is exercised on 1.2.x. */
export const MIN_BUN = "1.1.0";

function checkBun(d: DoctorEnv): DoctorCheck {
  if (d.bunVersion === undefined) {
    return fail("bun", "bun", "not running under Bun", "run hzcode with Bun: install from https://bun.sh, then `bun run src/main.ts`");
  }
  const a = parseVersion(d.bunVersion);
  const b = parseVersion(MIN_BUN);
  const older = a[0] !== b[0] ? a[0] < b[0] : a[1] !== b[1] ? a[1] < b[1] : a[2] < b[2];
  return older
    ? warn("bun", "bun", `version ${d.bunVersion}`, `upgrade Bun to ${MIN_BUN} or newer (\`bun upgrade\`); the test suite runs on 1.2.x`)
    : ok("bun", "bun", `version ${d.bunVersion}`);
}

function kernelPinFix(d: DoctorEnv): string {
  const manifest = d.kernelPinManifest ?? path.join(path.resolve(((import.meta as { dir?: string }).dir ?? path.dirname(fileURLToPath(import.meta.url))), "../../.."), "kernel", "kernel.sha256");
  return `pin the exact binary you built: sha256sum ${d.kernelBinary ?? "kernel/target/release/hz-kernel"} > ${manifest} (or set HZ_KERNEL_SHA256); never rebuild just to make a mismatch disappear`;
}

function kernelPinCheck(d: DoctorEnv, pin: KernelPinResult): DoctorCheck {
  switch (pin.status) {
    case "verified":
      return ok("kernel.pin", "kernel pin", `sha256 ${pin.actual} matches ${pin.source === "env" ? "HZ_KERNEL_SHA256" : pin.manifest ?? "the manifest"}`);
    case "disabled":
      return warn(
        "kernel.pin",
        "kernel pin",
        `verification disabled by HZ_KERNEL_PIN=off${pin.actual !== undefined ? ` (sha256 ${pin.actual})` : ""}`,
        "set HZ_KERNEL_PIN=require (or auto) and pin the binary; off lets any file at that path become the trust boundary",
      );
    case "unverified":
      return warn(
        "kernel.pin",
        "kernel pin",
        `not pinned (HZ_KERNEL_PIN=auto; sha256 ${pin.actual ?? "unavailable"})`,
        `write ${pin.manifest ?? "kernel/kernel.sha256"} or set HZ_KERNEL_SHA256; HZ_KERNEL_PIN=require turns an absent pin into a refusal`,
      );
    case "missing-required":
      return fail("kernel.pin", "kernel pin", pin.reason, `${kernelPinFix(d)}; or set HZ_KERNEL_PIN=auto to start unverified`);
    case "mismatch":
      return fail(
        "kernel.pin",
        "kernel pin",
        pin.reason,
        `${kernelPinFix(d)}; if the binary changed unexpectedly, do not start it`,
      );
    case "invalid":
      return fail("kernel.pin", "kernel pin", pin.reason, "write one 64-hex-character sha256 line (optional filename), or fix HZ_KERNEL_SHA256");
    case "unreadable":
      return fail("kernel.pin", "kernel pin", pin.reason, "fix the binary's path/permissions, or remove it so the untrusted fallback is used explicitly");
  }
}

/** D-3 / ruling **707**: never claim boot-id birth on macOS/Windows; name reduced Darwin path. */
/**
 * Code Mode VM self-check: run a real bytecode program through the full
 * CodeModeExecution seam (interpreter + fuel + cell host) and verify the result.
 * Pure and deterministic — no subprocess, no provider, no IO.
 */
export function checkCodeModeVm(): DoctorCheck {
  try {
    const exec = new CodeModeExecution();
    exec.create("doctor-vm");
    const result = exec.runBytecode("doctor-vm", {
      words: [Op.PUSH_INT, 20, Op.PUSH_INT, 22, Op.ADD, Op.RETURN],
      consts: [],
    });
    if (result.halted === "return" && result.value === 42) {
      return ok("code_mode.vm", "code mode vm", "bytecode self-test returned 42 (interpreter + fuel + cell host)");
    }
    return {
      id: "code_mode.vm", label: "code mode vm", status: "fail",
      detail: `bytecode self-test failed: ${JSON.stringify(result)}`,
      hint: "check the code-mode VM interpreter and fuel meter",
    };
  } catch (err) {
    return {
      id: "code_mode.vm", label: "code mode vm", status: "fail",
      detail: `could not run bytecode self-test: ${err instanceof Error ? err.message : String(err)}`,
      hint: "check the code-mode VM modules",
    };
  }
}

export function checkDiagServerModel(): DoctorCheck {
  try {
    const ready = readyBody({ ready: true, state: "ready", version: "0.1.0" });
    const statusz = statuszBody({ ready: true, state: "ready", version: "0.1.0" });
    const ring = new LogRing(1024);
    ring.push("test line 1");
    ring.push("test line 2");
    const tail = ring.tail(512);
    if (ready.ready === true && statusz.statusz === true && tail.length === 2) {
      return ok("diag_server.model", "diagnostic server model", "readiness, statusz and log ring models verified");
    }
    return {
      id: "diag_server.model",
      label: "diagnostic server model",
      status: "fail",
      detail: "diagnostic response model invariant failed",
      hint: "check core/diag-server.ts",
    };
  } catch (err) {
    return {
      id: "diag_server.model",
      label: "diagnostic server model",
      status: "fail",
      detail: `diagnostic model check threw: ${err instanceof Error ? err.message : String(err)}`,
      hint: "check core/diag-server.ts",
    };
  }
}

export function checkBootBirthHonesty(d: DoctorEnv): DoctorCheck {
  const platform = d.platform ?? process.platform;
  const posture = bootBirthHonesty(platform);
  if (posture.method === "unavailable") {
    return warn("runtime.birth", "D-3 process births", posture.detail, "use Linux for boot-id tokens or WSL; native Windows spawn ledger birthIdentity may be null");
  }
  if (posture.method === "darwin-lstart") {
    return warn(
      "runtime.birth",
      "D-3 process births",
      posture.detail,
      "monotonic sleep-wake re-anchor remains OPEN; never expect boot:<bootId>: tokens on macOS",
    );
  }
  if (!posture.bootIdTokensAvailable) {
    return warn(
      "runtime.birth",
      "D-3 process births",
      posture.detail,
      "ensure /proc/stat exposes btime for boot-anchored spawn ledger tokens",
    );
  }
  return warn(
    "runtime.birth",
    "D-3 process births",
    `${posture.detail}; monotonic sleep-wake re-anchor without new boot_id still OPEN`,
    "boot-id tokens are Linux-only; macOS/Windows paths documented in boot-birth-honesty.ts",
  );
}

/** Ruling **712** / **717** / **719**: never claim cryptographic human identity on principal:"human" stamps. */
export function checkHumanApprovalPrincipalHonesty(d: DoctorEnv): DoctorCheck {
  const env = d.env as NodeJS.ProcessEnv;
  const posture = humanApprovalPrincipalHonesty(env);
  const wantsCrypto = humanCryptoPrincipalEnvRequested(env);
  const verifier = humanCryptographicPrincipalVerifierAvailable(env);
  if (wantsCrypto && !verifier) {
    return fail(
      "guard.human.principal",
      "Human approval principal",
      posture.detail,
      `unset HZ_HUMAN_CRYPTO_PRINCIPAL or create a local Ed25519 keypair under ~/.config/horizon/keys; default-on humanSig mint enforcement remains OPEN; run hzcode doctor --fix guard.human.principal`,
    );
  }
  if (posture.strictMintGateEnabled) {
    return ok(
      "guard.human.principal",
      "Human approval principal",
      `${posture.detail}; policy-allow citations stamp principal:policy (1098/1099); MCP list_changed sticky generation (1100) + push-wake (1105) + resources/prompts drain (1125) + listChangedMethod (1130/1131/1134) + method-gated tools refresh (1132) + listKind resources/prompts (1135/1137/1140/1148 report); preview OwnerLog under EXTENDED (1106/1107/1147 tool-path start; 1149/1155 EffectHost-on requires OwnerLog); agent EffectHost-admit (1107; not process.spawn OwnerLog); code_mode admit under HZ_CODEMODE_EFFECT_HOST (1108) + createRuntime default when unset (1110; OwnerLog detach under EXTENDED+KernelClient 1223; EffectHost-off ambient Bun); best_of_n EffectHost-admit (1114; worktree via shell tool, not OwnerLog); shell_session close registry-only (1109) + start/write/resize/close OwnerLog under EXTENDED (1116/1118/1119/1120/1122/1124/1128/1138/1139/1142/1144/1145/1146/1149/1155; native posix_openpt (+TIOCSWINSZ+SIGWINCH on Bun start/resize; registry stamps; tool-path start/write/resize/close; EffectHost-on start requires OwnerLog) then script else piped; HZ_NO_PTY=1 forces piped); grow --apply/--dream/consolidation + hzcode share + TUI /export/.hzs + review-fork job OwnerLog under EffectHost (1157/1158/1159/1160/1163/1164/1165) + replay outPath refuse (1161) + dream library refuse (1162) + preds/spill library refuse/skip (1167/1168) + oauth refresh.gen skip (1170) + catalog cache refuse (1171) + trust-store refuse (1172) + user-config theme/notify refuse (1173) + onboarding-seen OwnerLog (1174) + saveUserEnvVar refuse (1175) + session-location OwnerLog (1176) + TUI prefs refuse (1177) + TUI draft/handoff OwnerLog (1178) + analytics skip (1179) + oauth credential-db refuse (1180) + request-dump skip (1181) + human-key create refuse (1182) + H2H/ratchet refuse (1183) + batch-job mutate refuse (1184) + session-goal/skill refuse (1185) + durable-todos skip (1186) + verification/unknown refuse (1187) + markdown transcript skip (1188) + blob/saved-allows refuse (1189) + checkpoint append refuse (1190) + SpendLedger refuse (1191) + MEMORY/auto-dream refuse (1192) + journal/codemode-kv refuse (1193) + repo-map/symbol-graph refuse (1194) + shell-bg/CDP refuse (1195) + batch-cfg/eval-seed/MCP-materialize refuse (1196) + eval-run metrics/approval refuse (1197);`,
    );
  }
  if (wantsCrypto && verifier) {
    return warn(
      "guard.human.principal",
      "Human approval principal",
      `${posture.detail}; policy-allow citations stamp principal:policy (1098/1099); MCP list_changed sticky generation (1100) + push-wake (1105) + resources/prompts drain (1125) + listChangedMethod (1130/1131/1134) + method-gated tools refresh (1132) + listKind resources/prompts (1135/1137/1140/1148 report); preview OwnerLog under EXTENDED (1106/1107/1147 tool-path start; 1149/1155 EffectHost-on requires OwnerLog); agent EffectHost-admit (1107; not process.spawn OwnerLog); code_mode admit under HZ_CODEMODE_EFFECT_HOST (1108) + createRuntime default when unset (1110; OwnerLog detach under EXTENDED+KernelClient 1223; EffectHost-off ambient Bun); best_of_n EffectHost-admit (1114; worktree via shell tool, not OwnerLog); shell_session close registry-only (1109) + start/write/resize/close OwnerLog under EXTENDED (1116/1118/1119/1120/1122/1124/1128/1138/1139/1142/1144/1145/1146/1149/1155; native posix_openpt (+TIOCSWINSZ+SIGWINCH on Bun start/resize; registry stamps; tool-path start/write/resize/close; EffectHost-on start requires OwnerLog) then script else piped; HZ_NO_PTY=1 forces piped); grow --apply/--dream/consolidation + hzcode share + TUI /export/.hzs + review-fork job OwnerLog under EffectHost (1157/1158/1159/1160/1163/1164/1165) + replay outPath refuse (1161) + dream library refuse (1162) + preds/spill library refuse/skip (1167/1168) + oauth refresh.gen skip (1170) + catalog cache refuse (1171) + trust-store refuse (1172) + user-config theme/notify refuse (1173) + onboarding-seen OwnerLog (1174) + saveUserEnvVar refuse (1175) + session-location OwnerLog (1176) + TUI prefs refuse (1177) + TUI draft/handoff OwnerLog (1178) + analytics skip (1179) + oauth credential-db refuse (1180) + request-dump skip (1181) + human-key create refuse (1182) + H2H/ratchet refuse (1183) + batch-job mutate refuse (1184) + session-goal/skill refuse (1185) + durable-todos skip (1186) + verification/unknown refuse (1187) + markdown transcript skip (1188) + blob/saved-allows refuse (1189) + checkpoint append refuse (1190) + SpendLedger refuse (1191) + MEMORY/auto-dream refuse (1192) + journal/codemode-kv refuse (1193) + repo-map/symbol-graph refuse (1194) + shell-bg/CDP refuse (1195) + batch-cfg/eval-seed/MCP-materialize refuse (1196) + eval-run metrics/approval refuse (1197);`,
      "local verifier key present (1080); product mint requires humanSig under the crypto flag (1082); runtime ensures key then defaults the flag (1083/1084/1088); set HZ_HUMAN_PRINCIPAL_STRICT=1 for attribution mint gate; run hzcode doctor --fix guard.human.principal",
    );
  }
  return warn(
    "guard.human.principal",
    "Human approval principal",
    `${posture.detail}; cryptographic human identity default-on remains OPEN`,
    "sessionId is caller-claimed; fd-3 proves Bun parent only (ruling 352); set HZ_HUMAN_PRINCIPAL_STRICT=1 to refuse product-layer raw mint; run hzcode doctor --fix guard.human.principal",
  );
}

function doctorKernelTrustedForProductDefaults(d: DoctorEnv): boolean {
  if (d.kernelBinary === undefined || !existsSync(d.kernelBinary)) return false;
  const pin = verifyKernelPin({ binary: d.kernelBinary, env: d.env, manifestPath: d.kernelPinManifest });
  return pin.ok;
}

/** G1 — doctor honesty rulings 716 + product default 719 (legacy allow vs protocol V2 projection). */
export function checkGuardG1WireHonesty(d: DoctorEnv): DoctorCheck {
  const projected = projectProductGuardG1WireDoctorEnv(
    d.env as Record<string, string | undefined>,
    doctorKernelTrustedForProductDefaults(d),
  );
  const posture = guardG1WireHonesty(projected as NodeJS.ProcessEnv);
  if (posture.mode === "protocol-v2") {
    return ok(
      "guard.g1.wire",
      "G1 guard wire",
      `${posture.detail}; frozen-allow removal + raw lease/grant still OPEN`,
    );
  }
  return warn(
    "guard.g1.wire",
    "G1 guard wire",
    posture.detail,
    `set ${"HZ_GUARD_G1_WIRE"}=1 for V2 projection (trusted runtime defaults on when unset); run hzcode doctor --fix guard.g1.wire`,
  );
}

/** C-12 / ruling **704**: never claim ancestor-proved on Windows; name macOS reduced walk. */
export function checkOwnerWorkerAncestorHonesty(d: DoctorEnv): DoctorCheck {
  const platform = d.platform ?? process.platform;
  const posture = ownerWorkerAncestorHonesty(platform);
  const wantsPipe = ownerWorkerPipeEnvRequested(d.env as NodeJS.ProcessEnv);
  if (!posture.ancestorProvingAvailable && wantsPipe) {
    return fail(
      "owner_worker.ancestor",
      "C-12 owner/worker pipe",
      `${posture.detail}; HZ_OWNER_WORKER_PIPE=1 is set but handshake will refuse before FIFO reserve`,
      "use Linux for full /proc ancestor proof or macOS for reduced ps walk; clear HZ_OWNER_WORKER_PIPE on native Windows",
    );
  }
  if (posture.method === "darwin-ps" && wantsPipe) {
    return warn(
      "owner_worker.ancestor",
      "C-12 owner/worker pipe",
      posture.detail,
      "HZ_OWNER_WORKER_PIPE=1 is opt-in; full R170 cross-process atomicity and live D-6 over the pipe remain OPEN",
    );
  }
  if (!posture.ancestorProvingAvailable) {
    return warn("owner_worker.ancestor", "C-12 owner/worker pipe", posture.detail, "set HZ_OWNER_WORKER_PIPE=1 only on Linux or macOS (reduced)");
  }
  return wantsPipe
    ? warn(
        "owner_worker.ancestor",
        "C-12 owner/worker pipe",
        `${posture.detail}; HZ_OWNER_WORKER_PIPE=1 is enabled (opt-in)`,
        "full R170 cross-process atomicity and live D-6 events over the pipe remain OPEN",
      )
    : ok("owner_worker.ancestor", "C-12 owner/worker pipe", posture.detail);
}

/** H-29 / ruling **696**: never claim peer-proven detach lease on non-Unix. */
export function checkKernelDetachPeerHonesty(d: DoctorEnv): DoctorCheck {
  const platform = d.platform ?? process.platform;
  const posture = kernelDetachPeerHonesty(platform);
  const wantsDetach = kernelDetachEnvRequested(d.env as Record<string, string | undefined>);
  if (!posture.socketServeAvailable && wantsDetach) {
    return fail(
      "kernel.detach.peer",
      "H-29 detach peer lease",
      `${posture.detail}; HZ_KERNEL_SOCKET / HZ_KERNEL_DETACH is set but will not attach a socket listener`,
      "use Linux/macOS/WSL for detach reattach; clear HZ_KERNEL_DETACH on native Windows",
    );
  }
  if (!posture.peerCheckOnAccept) {
    return warn(
      "kernel.detach.peer",
      "H-29 detach peer lease",
      posture.detail,
      "peer check is Unix SO_PEERCRED on accept only — not a human principal",
    );
  }
  return ok("kernel.detach.peer", "H-29 detach peer lease", posture.detail);
}

/** H-30 / CB-6 / ruling **703** + **724**: cross-state-dir host supervisor lock honesty. */
export function checkKernelSupervisorHost(d: DoctorEnv): DoctorCheck {
  const platform = d.platform ?? process.platform;
  const env = d.env as Record<string, string | undefined>;
  const posture = hostSupervisorLeaseHonesty(platform, env);
  const detach =
    env.HZ_KERNEL_DETACH === "1" ||
    (typeof env.HZ_KERNEL_SOCKET === "string" && env.HZ_KERNEL_SOCKET.trim() !== "");
  if (!posture.crossProcessLock) {
    if (detach) {
      return fail(
        "kernel.supervisor.host",
        "H-30 host supervisor lease",
        posture.detail,
        "detach requires cross-process supervisor lock; use Linux/macOS/WSL or native Windows LockFileEx kernel (ruling 724)",
      );
    }
    return warn(
      "kernel.supervisor.host",
      "H-30 host supervisor lease",
      posture.detail,
      "cross-process host supervisor lock unavailable on this platform",
    );
  }
  if (posture.windowsFileLock && detach) {
    return fail(
      "kernel.supervisor.host",
      "H-30 host supervisor lease",
      `${posture.detail}; HZ_KERNEL_DETACH/HZ_KERNEL_SOCKET set`,
      "native Windows has LockFileEx host lock but detach socket/peer lease is Unix-only (ruling 696)",
    );
  }
  return ok("kernel.supervisor.host", "H-30 host supervisor lease", posture.detail);
}

/** H-30 / CB-6 / ruling **710**: detach binary-upgrade seal honesty. */
export function checkKernelSupervisorBinary(d: DoctorEnv): DoctorCheck {
  const detach =
    d.env.HZ_KERNEL_DETACH === "1" ||
    (typeof d.env.HZ_KERNEL_SOCKET === "string" && d.env.HZ_KERNEL_SOCKET.trim() !== "");
  const posture = assessKernelSupervisorBinary({
    detachRequested: detach,
    stateDir: kernelStateDir(d.workspace),
    kernelBinary: d.kernelBinary,
  });
  if (posture.status === "fail") {
    return fail("kernel.supervisor.binary", "H-30 detach binary seal", posture.detail, posture.hint);
  }
  if (posture.status === "warn") {
    return warn("kernel.supervisor.binary", "H-30 detach binary seal", posture.detail, posture.hint);
  }
  return ok("kernel.supervisor.binary", "H-30 detach binary seal", posture.detail);
}

function kernelModeDetail(d: DoctorEnv, trusted: boolean, why: string): string {
  if (trusted) return `trusted (Rust kernel); ${why}`;
  const choice =
    d.allowUntrusted === true
      ? "runtime mode: explicit --allow-untrusted — writes are not forced read-only; the configured permission mode applies"
      : "runtime mode: READ-ONLY — write, edit, shell, spawn, MCP and code_mode are refused (pass --allow-untrusted to opt out)";
  return `untrusted — ${why}; ${choice}`;
}

export function checkKernel(d: DoctorEnv): DoctorCheck[] {
  const override = typeof d.env.HZ_KERNEL_BIN === "string" ? d.env.HZ_KERNEL_BIN.trim() : "";
  if (d.kernelBinary === undefined) {
    return [
      warn(
        "kernel.binary",
        "kernel binary",
        override !== "" ? `HZ_KERNEL_BIN points at ${override}, which does not exist` : "no hz-kernel binary found",
        override !== ""
          ? "fix or unset HZ_KERNEL_BIN"
          : "build it: cd kernel && cargo build --release --locked (without it the TypeScript fallback runs UNTRUSTED)",
      ),
      warn("kernel.pin", "kernel pin", "not checked: no kernel binary", "build and pin the Rust kernel; the runtime is untrusted until then"),
      warn(
        "kernel.mode",
        "kernel mode",
        kernelModeDetail(d, false, "no kernel binary"),
        "build the Rust kernel to get trusted mode; the guard and receipts still run read-only, but not behind the process boundary",
      ),
    ];
  }
  const pin = verifyKernelPin({ binary: d.kernelBinary, env: d.env, manifestPath: d.kernelPinManifest });
  // DoctorEnv normally only names an existing file (realDoctorEnv resolves it).
  // A synthetic/injected env may name a path that is not there; that is a WARN
  // on the binary line, not a pin "mismatch" — unless a pin was actually
  // configured, in which case verifyKernelPin already refused it.
  const binaryPresent = existsSync(d.kernelBinary);
  const effectivePin: KernelPinResult =
    !binaryPresent && pin.status === "unreadable" && pin.source === "none"
      ? {
          ok: true,
          status: "unverified",
          mode: pin.mode,
          source: "none",
          reason: `kernel binary ${d.kernelBinary} is not present; sha256 unavailable`,
        }
      : pin;
  const out: DoctorCheck[] = [
    effectivePin.actual !== undefined
      ? ok("kernel.binary", "kernel binary", `${d.kernelBinary} (sha256 ${effectivePin.actual})`)
      : binaryPresent
        ? fail("kernel.binary", "kernel binary", `${d.kernelBinary} (sha256 unavailable)`, "fix the path/permissions; doctor cannot verify bytes it cannot read")
        : warn("kernel.binary", "kernel binary", `${d.kernelBinary} (not found; sha256 unavailable)`, "point HZ_KERNEL_BIN at the built kernel or build it"),
    kernelPinCheck(d, effectivePin),
  ];

  if (!effectivePin.ok) {
    // Never execute a binary whose pin failed: a selftest run is execution.
    out.push(
      warn(
        "kernel.selftest",
        "kernel selftest",
        "not run: the pin check failed, so the binary was not executed",
        "resolve kernel.pin first; do not run a mismatched kernel to see whether it works",
      ),
    );
    out.push(
      warn(
        "kernel.mode",
        "kernel mode",
        kernelModeDetail(d, false, `pin check refused (${effectivePin.status})`),
        "fix kernel.pin; the runtime will not start this binary and will use the read-only local fallback",
      ),
    );
    return out;
  }

  // The selftest needs a state dir; give it a throwaway one so no real state is touched.
  let scratch: string | undefined;
  try {
    scratch = mkdtempSync(path.join(tmpdir(), "hz-doctor-"));
    const selftestTimeoutMs = (d.platform ?? process.platform) === "win32" ? 45_000 : 20_000;
    const r = d.run(d.kernelBinary, ["--selftest", "--state-dir", scratch], selftestTimeoutMs);
    const tail = (r.stdout.trim().split("\n").pop() ?? "").trim();
    if (r.ok) {
      out.push(ok("kernel.selftest", "kernel selftest", tail !== "" ? tail : "passed"));
      const pinNote =
        effectivePin.status === "verified"
          ? `sha256 ${effectivePin.actual} pinned`
          : effectivePin.status === "disabled"
            ? "pin verification explicitly disabled (HZ_KERNEL_PIN=off)"
            : `sha256 ${effectivePin.actual ?? "unavailable"} not pinned (auto mode)`;
      out.push(ok("kernel.mode", "kernel mode", kernelModeDetail(d, true, pinNote)));
    } else {
      out.push(
        fail(
          "kernel.selftest",
          "kernel selftest",
          r.status === null ? `could not run: ${r.stderr.trim().split("\n")[0] ?? "unknown error"}` : `exit ${r.status}: ${(tail || r.stderr.trim().split("\n")[0]) ?? ""}`,
          "rebuild the kernel (cd kernel && cargo build --release --locked) and re-run `hzcode doctor`; if it still fails, attach this output to a bug report",
        ),
      );
      out.push(
        warn(
          "kernel.mode",
          "kernel mode",
          kernelModeDetail(d, false, "kernel selftest failed"),
          "fix the selftest failure above to get trusted mode",
        ),
      );
    }
  } catch (err) {
    out.push(fail("kernel.selftest", "kernel selftest", `could not run: ${err instanceof Error ? err.message : String(err)}`, "check that the temp directory is writable"));
  } finally {
    if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
  }
  out.push(checkKernelDetachPeerHonesty(d));
  out.push(checkKernelSupervisorHost(d));
  out.push(checkKernelSupervisorBinary(d));
  out.push(checkHumanApprovalPrincipalHonesty(d));
  out.push(checkLocalHumanApprovalKey(d));
  out.push(checkGuardG1WireHonesty(d));
  return out;
}

function checkConfig(d: DoctorEnv): DoctorCheck[] {
  const file = defaultConfigPath(d.home);
  const out: DoctorCheck[] = [];
  let raw: string | undefined;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    raw = undefined;
  }
  if (raw === undefined) {
    out.push(ok("config.file", "config file", `none at ${file} (defaults and environment apply)`));
  } else {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        out.push(
          fail(
            "config.file",
            "config file",
            `${file} is not a JSON object`,
            configErrorGuidance("config file", 'the config must be one JSON object, e.g. {"provider":"anthropic"}'),
          ),
        );
      } else {
        out.push(ok("config.file", "config file", `${file} parses`));
        // An inline key readable by other users is worth a warning (never its value).
        const inlineKey = typeof (parsed as { apiKey?: unknown }).apiKey === "string" && (parsed as { apiKey: string }).apiKey.trim() !== "";
        if (inlineKey) {
          if ((d.platform ?? process.platform) === "win32") {
            out.push(ok("config.perms", "config file mode", `${file} holds an apiKey (Windows NTFS ACLs apply; POSIX mode bits are not enforced)`));
          } else {
            const mode = statSync(file).mode & 0o077;
            if (mode !== 0) out.push(warn("config.perms", "config file mode", `${file} holds an apiKey and is readable by other users`, `chmod 600 ${file}`));
          }
        }
      }
    } catch (err) {
      out.push(
        fail(
          "config.file",
          "config file",
          `${file} does not parse: ${err instanceof Error ? err.message : String(err)}`,
          configErrorGuidance(
            "config file",
            "fix the JSON (a broken file is silently ignored at runtime, so your settings are NOT applied)",
          ),
        ),
      );
    }
  }
  return out;
}

function checkCatalogSource(d: DoctorEnv): DoctorCheck {
  const loaded = loadCatalog(d.env, d.home);
  const detail =
    loaded.source === "cache"
      ? `user cache (${Object.keys(loaded.providers).length} providers)`
      : loaded.source === "override"
        ? "HZ_MODELS_SNAPSHOT override"
        : loaded.source === "snapshot"
          ? `committed models-dev.snapshot.json (${Object.keys(loaded.providers).length} providers)`
          : loaded.source === "curated"
            ? "committed curated snapshot"
            : loaded.source;
  return ok("catalog.source", "model catalog", `source: ${detail}`);
}

function anthropicCacheBreakpointsOn(env: EnvLike): boolean {
  const v = env.HZ_ANTHROPIC_CACHE_BREAKPOINTS;
  if (typeof v !== "string") return false;
  const t = v.trim().toLowerCase();
  return t === "1" || t === "true" || t === "on";
}

function checkAnthropicCache(d: DoctorEnv): DoctorCheck {
  const bp = anthropicCacheBreakpointsOn(d.env);
  const keep = parseAnthropicCacheKeepaliveMs(d.env);
  const system =
    typeof d.env.HZ_ANTHROPIC_CACHE_SYSTEM === "string" &&
    ["1", "true", "on"].includes(d.env.HZ_ANTHROPIC_CACHE_SYSTEM.trim().toLowerCase());
  const detail = [
    bp ? "breakpoints on (HZ_ANTHROPIC_CACHE_BREAKPOINTS)" : "breakpoints off",
    system ? "system block cache marker on" : "system block cache marker off",
    keep !== undefined ? `keep-alive stub every ${keep}ms` : "keep-alive off",
    "local prefix measure on keep-alive tick when provider=anthropic (no API cache-hit)",
  ].join("; ");
  return ok("provider.cache", "Anthropic cache layout (B-4)", detail);
}

function checkProviderCacheHit(d: DoctorEnv): DoctorCheck {
  const posture = assessCacheHitProbeDoctor(d.env, d.home);
  const detail = formatCacheHitProbeDoctorDetail(posture);
  if (!posture.selfCheck.ok) {
    return fail(
      "provider.cache.hit",
      "provider cache-hit probe (B-4)",
      detail,
      "cache-hit probe hermetic self-check failed — see cache-hit-probe.ts",
    );
  }
  if (posture.liveRequested && posture.providerKeyMissing) {
    return warn(
      "provider.cache.hit",
      "provider cache-hit probe (B-4)",
      detail,
      "set a provider API key before expecting live cache-hit evidence (HZ_LIVE_CACHE=1 does not run from doctor)",
    );
  }
  return ok("provider.cache.hit", "provider cache-hit probe (B-4)", detail);
}

function checkResponsesSteer(d: DoctorEnv): DoctorCheck {
  const posture = assessResponsesSteerDoctor(d.env);
  const detail = formatResponsesSteerDoctorDetail(posture);
  if (!posture.selfCheck.ok) {
    return fail(
      "provider.responses.steer",
      "Responses response.steer (C-9)",
      detail,
      "responses-steer hermetic wire self-check failed — see responses-steer-wire.ts",
    );
  }
  if (posture.productRequested && posture.openAiKeyMissing) {
    return warn(
      "provider.responses.steer",
      "Responses response.steer (C-9)",
      detail,
      "set OPENAI_API_KEY before expecting live GPT-6 response.steer (doctor does not open the Responses WS)",
    );
  }
  return ok("provider.responses.steer", "Responses response.steer (C-9)", detail);
}

function checkCatalogPoll(d: DoctorEnv): DoctorCheck {
  const ms = parseModelsPollIntervalMs(d.env);
  if (ms === undefined) {
    return ok(
      "catalog.poll",
      "models.dev background poll",
      "off by default (HZ_MODELS_POLL_MS ≥60000 enables; kernel net.fetch on poll — rulings 180, 421)",
    );
  }
  return ok("catalog.poll", "models.dev background poll", `enabled every ${ms}ms (HZ_MODELS_POLL_MS; kernel net.fetch — rulings 180, 421)`);
}

function checkDocs30SkipBacklog(): DoctorCheck {
  const n = docs30SkipBacklogCount();
  return ok(
    "backlog.skip",
    "docs/30 SKIP backlog",
    `${n} explicit SKIP rows (Wave F + §8 list — not queued; see docs/MASTER-BACKLOG-ALL.md)`,
  );
}

function checkProvider(d: DoctorEnv): DoctorCheck[] {
  const out: DoctorCheck[] = [];
  const file = defaultConfigPath(d.home);
  const config = loadConfig(d.env, file);
  const where = config.sources.provider;
  if (config.permissionModeRejected !== undefined) {
    out.push(warn("config.permission_mode", "permission mode", "the config file's permissionMode was rejected", config.permissionModeRejected));
  }
  // I-7: every key the config layer rejects carries the same uniform
  // fix + doc link + escape hatch, not just permissionMode.
  for (const [key, reason] of [
    ["autonomy", config.autonomyRejected],
    ["providerClass", config.providerClassRejected],
    ["modelClass", config.modelClassRejected],
    ["formatMessageClass", config.formatMessageClassRejected],
  ] as const) {
    if (reason !== undefined) out.push(warn(`config.${key}`, key, `the config file's ${key} was rejected`, reason));
  }
  if (config.provider === "mock") {
    out.push(warn("provider", "provider", "mock (offline demo, no real model)", "set ANTHROPIC_API_KEY, OPENAI_API_KEY or GEMINI_API_KEY (or HZ_PROVIDER) to use a real model"));
  } else {
    out.push(ok("provider", "provider", `${config.provider} (from ${where})`));
  }
  const missing = missingKey(config);
  if (missing !== null) {
    out.push(fail("provider.key", "provider key", `${config.provider} needs a key and none is set`, `export ${missing}=... (the value is never printed by hzcode)`));
  } else if (config.provider === "mock" || config.provider === "ollama") {
    out.push(ok("provider.key", "provider key", "not required"));
  } else if (config.resolved?.credential.kind === "oauth") {
    out.push(ok("provider.key", "provider key", "oauth (value not shown)"));
  } else {
    out.push(ok("provider.key", "provider key", `present (source: ${config.sources.apiKey}; value not shown)`));
  }
  const oauth = checkOAuthToken(d, config);
  if (oauth !== undefined) out.push(oauth);
  const credStore = checkOAuthCredentialStore(d, config);
  if (credStore !== undefined) out.push(credStore);
  const refreshGen = checkOAuthRefreshGen(d, config);
  if (refreshGen !== undefined) out.push(refreshGen);
  if (config.provider !== "mock") {
    out.push(
      ok("provider.failure_codes", "provider failure codes", summarizeProviderFailureCodes()),
    );
  }
  // Model resolution against the catalog.
  const catalog = loadCatalog(d.env);
  if (config.provider === "mock") {
    out.push(ok("model", "model", `${config.model} (mock)`));
  } else if (config.model === "") {
    out.push(
      fail("model", "model", "no model configured for this provider", configErrorGuidance("model", "set HZ_MODEL or `model` in the config file")),
    );
  } else {
    const entry = catalogModel(catalog, config.provider, config.model);
    out.push(
      entry !== undefined
        ? ok("model", "model", `${config.model} found in the ${catalog.source} catalog (context ${entry.limit.context})`)
        : warn(
            "model",
            "model",
            `${config.model} is not in the ${catalog.source} catalog for ${config.provider}`,
            configErrorGuidance(
              "model",
              "check the spelling; a custom or new model still works, but its context window is a guess",
            ),
          ),
    );
  }
  out.push(checkProviderVision(d, config));
  return out;
}

export function checkProviderVision(d: DoctorEnv, config: ReturnType<typeof loadConfig>): DoctorCheck {
  const posture = assessVisionDoctor(config.provider, config.model, d.env);
  const detail = formatVisionDoctorDetail(posture);
  if (posture.support === false) {
    return warn(
      "provider.vision",
      "multimodal vision",
      detail,
      "use a vision-capable model or export HZ_VISION=1 (see hzcode doctor --fix provider.vision)",
    );
  }
  if (posture.support === "unknown") {
    return warn("provider.vision", "multimodal vision", detail, "set HZ_VISION=0 to force text-only wire if images fail at runtime");
  }
  return ok("provider.vision", "multimodal vision", detail);
}

function modeOf(p: string): number | undefined {
  try {
    return statSync(p).mode & 0o777;
  } catch {
    return undefined;
  }
}

function checkWorkspace(d: DoctorEnv): DoctorCheck[] {
  const out: DoctorCheck[] = [];
  try {
    if (!statSync(d.workspace).isDirectory()) throw new Error("not a directory");
    // access(2) rather than a probe file: doctor writes nothing.
    accessSync(d.workspace, constants.W_OK);
    out.push(ok("workspace", "workspace", `${d.workspace} is writable`));
  } catch (err) {
    out.push(fail("workspace", "workspace", `${d.workspace}: ${err instanceof Error ? err.message : String(err)}`, "run from a writable folder or pass --workspace <path>"));
    return out;
  }
  const kdir = kernelStateDir(d.workspace);
  if (!existsSync(kdir)) {
    out.push(ok("state.perms", "state directory", `${kdir} not created yet (made private on first run)`));
    return out;
  }
  if ((d.platform ?? process.platform) === "win32") {
    out.push(ok("state.perms", "state directory", `${kdir} exists (Windows NTFS ACLs apply; POSIX mode bits are not enforced)`));
    return out;
  }
  const bad: string[] = [];
  const dirMode = modeOf(kdir);
  if (dirMode !== undefined && (dirMode & 0o077) !== 0) bad.push(`${kdir} is ${dirMode.toString(8)}`);
  try {
    for (const name of readdirSync(kdir).slice(0, 50)) {
      const full = path.join(kdir, name);
      const m = modeOf(full);
      if (m !== undefined && statSync(full).isFile() && (m & 0o077) !== 0) bad.push(`${name} is ${m.toString(8)}`);
    }
  } catch {
    /* unreadable listing: the directory mode check above stands */
  }
  out.push(
    bad.length === 0
      ? ok("state.perms", "state directory", `${kdir} is private`)
      : warn("state.perms", "state directory", `readable by other users: ${bad.slice(0, 3).join(", ")}${bad.length > 3 ? ", ..." : ""}`, `chmod -R go-rwx ${kdir}`),
  );
  return out;
}

/** Reduced sandbox helper (docs/33 §5.3): report binary presence only — not enforcement. */
function checkSandboxExec(d: DoctorEnv): DoctorCheck {
  if (d.env.HZ_SANDBOX_EXEC === "0") {
    return ok("sandbox.exec", "hz-sandbox-exec", "disabled (HZ_SANDBOX_EXEC=0)");
  }
  const bin = resolveSandboxExecBinary(d.env);
  if (bin === undefined) {
    return warn(
      "sandbox.exec",
      "hz-sandbox-exec",
      "binary not found (shell auto-wrap inactive)",
      "build `hz-sandbox-exec` from kernel/ or set HZ_SANDBOX_EXEC_BIN; set HZ_SANDBOX_EXEC=1 to force wrap when the binary exists",
    );
  }
  return ok("sandbox.exec", "hz-sandbox-exec", `found (${bin}); optional shell child confinement when the kernel reports process enforced`);
}

/** Kernel-routed shell.exec wrap posture — never shell-net `enforced` (ruling **732**). */
function checkKernelShellExec(d: DoctorEnv): DoctorCheck {
  const posture = assessKernelShellExecDoctorPosture(d.env as Record<string, string | undefined>);
  if (posture.status === "ok") {
    return ok("kernel.shell.exec", "kernel shell.exec wrap", posture.detail);
  }
  if (posture.status === "fail") {
    return fail(
      "kernel.shell.exec",
      "kernel shell.exec wrap",
      posture.detail,
      posture.hint ?? "build hz-sandbox-exec or unset HZ_SANDBOX_REQUIRE",
    );
  }
  return warn("kernel.shell.exec", "kernel shell.exec wrap", posture.detail, posture.hint);
}

/** Seatbelt / macOS child_net unavailable on Linux builds — never claim enforced. */
function checkSandboxPlatformHonesty(_d: DoctorEnv): DoctorCheck {
  const { detail } = sandboxPlatformHonesty();
  return warn(
    "sandbox.platform",
    "cross-platform OS sandbox",
    detail,
    "see sandbox.report platformNotes and docs/33 §5.3 — enforcement claims are Linux hz-sandbox-exec only when tested",
  );
}

/** Honest Landlock posture (docs/33 §5.3): host capability only — never `enforced`. */
function checkLandlockHost(d: DoctorEnv): DoctorCheck {
  try {
    const lsm = readFileSync("/sys/kernel/security/lsm", "utf8").toLowerCase();
    if (lsm.includes("landlock")) {
      return ok(
        "sandbox.landlock",
        "host Landlock LSM",
        "landlock in LSM list (confirms kernel support only, not a live launch probe); hz-sandbox-exec applies a workspace FS fence (HZ_SANDBOX_FS_ROOT) when launched",
      );
    }
    return warn(
      "sandbox.landlock",
      "host Landlock LSM",
      "landlock absent from /sys/kernel/security/lsm (kernel Landlock support unconfirmed; not a live launch probe)",
      "run sh ops/landlock-probe.sh — exit 0 means Landlock is usable; docs/33 §5.3",
    );
  } catch {
    return warn(
      "sandbox.landlock",
      "host Landlock LSM",
      "LSM list unreadable (common on WSL); hz-sandbox-exec still applies Landlock when the create canary works",
      "run sh ops/landlock-probe.sh — exit 0 means Landlock is usable; docs/33 §5.3",
    );
  }
}

/** Shell children bypass net.fetch; warn unless outer confinement is explicit (docs/33 §5.2). */
function checkShellEgressHonesty(d: DoctorEnv): DoctorCheck {
  const sandboxOff = d.env.HZ_SANDBOX_EXEC === "0";
  const proxy = egressProxyFromEnv(d.env);
  if (sandboxOff) {
    return warn(
      "egress.shell",
      "shell network",
      "HZ_SANDBOX_EXEC=0 — shell children use ambient egress (net.fetch decider does not apply to curl/wget in shell)",
      "enable hz-sandbox-exec for netns confinement; egress proxy enforcement still needs MITM stage 1 + denial tests",
    );
  }
  const detail =
    proxy !== undefined
      ? "shell children use ambient egress (HZ_EGRESS_PROXY sets child proxy env only; unverified)"
      : "shell children use ambient egress (only net.fetch is decided; curl in shell is unconstrained)";
  return warn(
    "egress.shell",
    "shell network",
    detail,
    "MITM proxy + netns denial tests are required before any egress confinement claim (docs/33 §5.2); set HZ_EGRESS_PROXY for optional child proxy env",
  );
}

/** Netns CONNECT/TCP denial — partial only; never shell-net enforced (docs/33 §5.2). */
function checkEgressNetnsPartial(d: DoctorEnv): DoctorCheck {
  const posture = netnsConnectDenialPosture(d.env as Record<string, string | undefined>);
  if (posture.honesty === "off") {
    return warn(
      "egress.netns",
      "netns TCP deny",
      posture.detail,
      "build or set HZ_SANDBOX_EXEC_BIN to hz-sandbox-exec; HZ_SANDBOX_CHILD_NET=off for explicit network-off",
    );
  }
  return warn(
    "egress.netns",
    "netns TCP deny",
    posture.detail,
    "routed proxy-only netns egress and TLS MITM still open; see egress.shell / egress.proxy / egress.netns.route",
  );
}

/** Netns child can reach parent-loopback CONNECT proxy (ruling **289**; spawn wire **317**). */
function checkEgressNetnsProxyReach(d: DoctorEnv): DoctorCheck {
  const env = d.env as Record<string, string | undefined>;
  const reach = assessNetnsParentProxyReachability(env);
  const spawnWire = assessNetnsSpawnRoutedProxyWiring(env);
  const spawnSuffix =
    spawnWire.wired || spawnWire.detail.includes("HZ_EGRESS_NETNS_PROXY")
      ? `; ${spawnWire.detail}`
      : "";
  if (reach.kind === "not-applicable") {
    return warn(
      "egress.netns.proxy",
      "netns proxy reach",
      reach.detail,
      "set HZ_SANDBOX_EXEC=1 with default child net off to enable netns isolation probe",
    );
  }
  if (reach.kind === "no-proxy-configured") {
    return warn(
      "egress.netns.proxy",
      "netns proxy reach",
      reach.detail,
      "for routed egress set HZ_EGRESS_NETNS_PROXY=1 and HZ_EGRESS_NETNS_PROXY_ENDPOINT to a TCP-reachable host",
    );
  }
  if (reach.kind === "parent-loopback-blocked") {
    return warn(
      "egress.netns.proxy",
      "netns proxy reach",
      `parent-loopback blocked — ${reach.detail}${spawnSuffix}`,
      "set HZ_EGRESS_NETNS_PROXY=1 + HZ_EGRESS_NETNS_PROXY_ENDPOINT, or HZ_EGRESS_NETNS_PROXY_ROUTED=1 + HZ_EGRESS_NETNS_BRIDGE_HOST — spawn wiring advisory only; never claim enforced",
    );
  }
  return warn(
    "egress.netns.proxy",
    "netns proxy reach",
    `${reach.detail}${spawnSuffix}`,
    "hermetic veth/bridge route not proven on this host; CONNECT MITM still advisory only — never claim shell-net enforced",
  );
}

/** Product netns userns/CAP/WSL capability probe (ruling **715**; extends **672**). */
function checkEgressNetnsCapability(d: DoctorEnv): DoctorCheck {
  const cap = assessProductNetnsCapability({ env: d.env as Record<string, string | undefined>, run: d.run });
  const detail = formatProductNetnsCapabilityDoctorDetail(cap);
  const hint = cap.capable
    ? "trusted Rust kernel + unset HZ_SANDBOX_NETNS may default HZ_SANDBOX_NETNS=1 at createRuntime — advisory only"
    : cap.reason === "wsl"
      ? "WSL: child net defaults on; routed netns CREATE path stays off — set HZ_SANDBOX_CHILD_NET=off only to fail closed"
      : cap.reason === "no-cap-net-admin"
        ? "run on a host with CAP_NET_ADMIN for veth CREATE or keep product netns off"
        : "build or set HZ_SANDBOX_EXEC_BIN; product shell-net egress is never enforced";
  return warn("egress.netns.capability", "product netns capability", detail, hint);
}

/** Netns egress route: ambient vs deny-only vs proxy-env partial (ruling **288**). */
function checkEgressNetnsRoute(d: DoctorEnv): DoctorCheck {
  const base = d.env as Record<string, string | undefined>;
  const cap = assessProductNetnsCapability({ env: base, run: d.run });
  const env = projectProductNetnsDoctorEnv(base, cap);
  const posture = netnsEgressRoutePosture(env);
  const defaultOnNote = cap.capable
    ? "createRuntime default-on-when-capable (**672**): may set HZ_SANDBOX_NETNS=1 + child net off when trusted kernel + probe ok — "
    : `default-off (${cap.detail}) — `;
  const label =
    posture.route === "ambient"
      ? "ambient"
      : posture.route === "deny-only"
        ? "netns deny-only"
        : "proxy-routed partial";
  const mitmResidual = PRODUCT_NETNS_TLS_MITM_RESIDUAL;
  if (posture.route === "ambient") {
    return warn(
      "egress.netns.route",
      "netns egress route",
      `${defaultOnNote}${label} — ${posture.detail}; ${mitmResidual}`,
      "set HZ_SANDBOX_EXEC=1 + HZ_SANDBOX_NETNS=1 or default child net off for netns TCP deny; HZ_EGRESS_PROXY is advisory only",
    );
  }
  return warn(
    "egress.netns.route",
    "netns egress route",
    `${defaultOnNote}${label} — ${posture.detail}; ${mitmResidual}`,
    "true routed proxy-only netns egress (parent-loopback reachability) still open; never claim shell-net enforced",
  );
}

/** Host `terminal.run` capability snapshot (cols/rows/tty; ruling **298**). */
function checkTerminalRunCapability(d: DoctorEnv): DoctorCheck {
  const snap = captureTerminalRunCapabilitySnapshot({
    cols: d.stdoutIsTTY ? undefined : 80,
    rows: d.stdoutIsTTY ? undefined : 24,
    stdinIsTTY: d.stdinIsTTY,
    stdoutIsTTY: d.stdoutIsTTY,
  });
  const detail = formatTerminalRunCapabilityDoctorLine(snap);
  if (!d.stdinIsTTY && !d.stdoutIsTTY) {
    return warn(
      "terminal.run",
      "terminal.run capability",
      detail,
      "non-TTY host: geometry is nominal; RC-7 run snapshot still recorded on run.complete",
    );
  }
  return ok("terminal.run", "terminal.run capability", `${detail} (ruling **298**)`);
}

/** Allow-listed argv-only workspace terminal probes (docs/06; ruling **292**). */
function checkTerminalStateProbe(d: DoctorEnv): DoctorCheck {
  try {
    const snap = probeWorkspaceTerminalReadOnly(d.workspace, {
      run: (argv, cwd) => {
        const refused = argv.some((p) => p.includes("\0"));
        if (refused) {
          return { ok: false, exitCode: null, stdout: "", stderr: "refused" };
        }
        const r = d.run(argv[0] ?? "", [...argv.slice(1)], 8_000);
        return { ok: r.ok, exitCode: r.status, stdout: r.stdout, stderr: r.stderr };
      },
    });
    const detail = formatTerminalProbeSummary(snap);
    const anyRefused = snap.probes.some((p) => p.refused);
    if (anyRefused) {
      return fail(
        "terminal.state",
        "terminal.state probe",
        detail,
        "probe argv must match READ_ONLY_PROBE_ARGV_ALLOWLIST exactly (fail-closed)",
      );
    }
    const failed = snap.probes.filter((p) => !p.ok);
    if (failed.length > 0) {
      return warn(
        "terminal.state",
        "terminal.state probe",
        `${detail} — ${failed.map((p) => p.argv.join(" ")).join(", ")} failed`,
        "read-only workspace observation only; never shell-net enforcement",
      );
    }
    return ok(
      "terminal.state",
      "terminal.state probe",
      `${detail} (docs/06 allow-list; ruling **292**)`,
    );
  } catch (err) {
    return warn(
      "terminal.state",
      "terminal.state probe",
      `probe failed: ${err instanceof Error ? err.message : String(err)}`,
      "check workspace cwd is readable",
    );
  }
}

/** Read-only durable ledger vs kernel reconcile probe (docs/06; ruling **286**). */
/** Independent receipt postimage replay — off by default; require-mode auto-on at verify (**301**). */
function checkEffectPostimageReplay(d: DoctorEnv): DoctorCheck {
  const posture = postimageReplayDoctorPosture(d.env as Record<string, string | undefined>);
  if (posture.active) {
    return warn(
      "effect.postimage.replay",
      "Postimage digest replay at verify",
      posture.detail,
      `${posture.hint}; run hzcode doctor --fix effect.postimage.replay for export lines`,
    );
  }
  return warn(
    "effect.postimage.replay",
    "Postimage digest replay at verify",
    posture.detail,
    `${posture.hint}; run hzcode doctor --fix effect.postimage.replay for export lines`,
  );
}

function checkEffectReconcileProbe(d: DoctorEnv): DoctorCheck {
  try {
    const report = probeEffectReconcile(d.workspace);
    const detail = formatEffectReconcileProbeSummary(report);
    const blockHint = effectReconcileBlockDoctorHint(d.env as Record<string, string | undefined>);
    if (report.mismatches.length > 0) {
      return warn(
        "effect.reconcile",
        "EffectHost reconcile probe",
        detail,
        `${blockHint}; run /unknown reconcile --probe in-session; /unknown reconcile mutates ledger — probe does not`,
      );
    }
    return ok(
      "effect.reconcile",
      "EffectHost reconcile probe",
      `${detail} (read-only; docs/06 fs/vcs/terminal probe on mismatch — **290**/**292**); ${blockHint}`,
    );
  } catch (err) {
    return warn(
      "effect.reconcile",
      "EffectHost reconcile probe",
      `probe failed: ${err instanceof Error ? err.message : String(err)}`,
      "check .hz/state/effects.jsonl readability",
    );
  }
}

/** EffectHost kernel mutation route - report the same user-config precedence as createRuntime. */
function checkEffectHostKernel(d: DoctorEnv): DoctorCheck {
  const env = { ...d.env } as Record<string, string | undefined>;
  const configured = applyEffectHostKernelFromUserConfig(readConfigFile(defaultConfigPath(d.home)), env);
  // createRuntime may prefer =require after a trusted Rust kernel starts (**540**).
  // Doctor cannot certify trusted transport here — do not project require — and
  // only provisionally projects Linux sandbox-wrap =default (**340**).
  const sandbox = applyEffectHostKernelSandboxDefault(env, false);
  const netnsCap = assessProductNetnsCapability({ env, run: d.run });
  const netnsSpine =
    netnsCap.capable
      ? "createRuntime may default HZ_SANDBOX_NETNS=1 when trusted Rust kernel + userns/netns probe ok (**672** — product CREATE advisory only)"
      : `product netns default-off on this host (**672**): ${netnsCap.detail}`;
  const source = configured.applied === "config"
    ? `effective mode from user config (env unset); ${netnsSpine}`
    : sandbox.applied === "sandbox-default"
      ? `projected Linux sandbox-wrap default (kernel capability not probed; createRuntime prefers =require when trusted Rust kernel is active — **540**; ${netnsSpine})`
      : `effective mode from environment/default (createRuntime may set =require on Linux when trusted Rust kernel is active and env unset — **540**; ${netnsSpine}; trusted kernel not probed here)`;
  const posture = effectHostDoctorPosture(env);
  const detail = `${posture.detail}; ${source}`;
  const prototypeHint = effectHostPrototypeHonestyDoctorHint(env);
  const fixSuffix = "; run hzcode doctor --fix effect.host for export lines";
  const hintForOffOrOptIn =
    prototypeHint && posture.mode !== "default"
      ? `${posture.hint}; ${prototypeHint}${fixSuffix}`
      : `${posture.hint}${fixSuffix}`;
  if (posture.mode === "require") {
    return warn("effect.host", "EffectHost kernel route", detail, posture.hint);
  }
  if (posture.mode === "default") {
    return warn("effect.host", "EffectHost kernel route", detail, `${posture.hint}${fixSuffix}`);
  }
  return warn("effect.host", "EffectHost kernel route", detail, hintForOffOrOptIn);
}

/** Netns veth/bridge parent-proxy reach — capability probe only at doctor time (ruling **299**). */
function checkEgressNetnsVeth(d: DoctorEnv): DoctorCheck {
  const posture = assessNetnsVethBridgePosture(d.env as Record<string, string | undefined>, d.run);
  return formatNetnsVethDoctorCheck(posture);
}

/** Routed CONNECT on parent bridge IP — hermetic suite only; ruling **315**. */
function checkEgressNetnsVethRouted(d: DoctorEnv): DoctorCheck {
  const posture = assessNetnsVethRoutedConnectPosture(d.env as Record<string, string | undefined>, d.run);
  return formatNetnsVethRoutedDoctorCheck(posture);
}

/** spawnOwned ROUTED child proxy + veth bridge stack — ruling **319** (alongside hz-sandbox-exec). */
function checkEgressNetnsSpawnVethRouted(d: DoctorEnv): DoctorCheck {
  const posture = assessNetnsSpawnVethRoutedStackPosture(d.env as Record<string, string | undefined>, d.run);
  return formatNetnsSpawnVethRoutedDoctorCheck(posture);
}

/** spawnOwned-wrapped hz-sandbox-exec CONNECT via bridge proxy — ruling **321** (hermetic child_net=on only). */
function checkEgressNetnsSpawnWrapped(d: DoctorEnv): DoctorCheck {
  const posture = assessNetnsSpawnWrappedConnectPosture(d.env as Record<string, string | undefined>, d.run);
  return formatNetnsSpawnWrappedDoctorCheck(posture);
}

function formatNetnsSpawnWrappedExecCreateDoctorCheck(
  posture: NetnsSpawnWrappedExecCreatePosture,
): DoctorCheck {
  if (posture.kind === "not-applicable") {
    return warn(
      "egress.netns.spawn.wrapped.exec_create",
      "spawnOwned in-wrapper CREATE CONNECT",
      posture.detail,
      "set HZ_SANDBOX_EXEC=1 + HZ_SANDBOX_NETNS=1 + HZ_EGRESS_NETNS_PROXY_ROUTED=1 + HZ_SANDBOX_VETH_CREATE=1",
    );
  }
  if (posture.kind === "stack-unwired") {
    return warn(
      "egress.netns.spawn.wrapped.exec_create",
      "spawnOwned in-wrapper CREATE CONNECT",
      `${posture.detail} — never claim enforced`,
      "wire ROUTED bridge HTTP_PROXY first; see egress.netns.spawn.routed",
    );
  }
  if (posture.kind === "create-unwired") {
    return warn(
      "egress.netns.spawn.wrapped.exec_create",
      "spawnOwned in-wrapper CREATE CONNECT",
      `${posture.detail} — never claim enforced`,
      "set HZ_SANDBOX_VETH_CREATE=1 + HOST/PEER_ADDR + DEFAULT_ROUTE on wrapped spawn; ops/netns-spawn-wrapped-exec-create-connect-probe.sh",
    );
  }
  if (posture.kind === "cap-net-admin-missing") {
    return warn(
      "egress.netns.spawn.wrapped.exec_create",
      "spawnOwned in-wrapper CREATE CONNECT",
      `${posture.detail} — never claim enforced`,
      "run probe when CAP_NET_ADMIN present; parent plumb path remains egress.netns.spawn.wrapped",
    );
  }
  if (posture.kind === "nsenter-missing") {
    return warn(
      "egress.netns.spawn.wrapped.exec_create",
      "spawnOwned in-wrapper CREATE CONNECT",
      `${posture.detail} — never claim enforced`,
      "install util-linux nsenter for peer ADDR plumb; ops/netns-spawn-wrapped-exec-create-connect-probe.sh",
    );
  }
  if (posture.kind === "hermetic-exec-create-ok") {
    return warn(
      "egress.netns.spawn.wrapped.exec_create",
      "spawnOwned in-wrapper CREATE CONNECT",
      `${posture.detail} — hermetic suite only; never claim enforced`,
      "ops/netns-spawn-wrapped-exec-create-connect-probe.sh; production routed netns-only egress still open",
    );
  }
  return warn(
    "egress.netns.spawn.wrapped.exec_create",
    "spawnOwned in-wrapper CREATE CONNECT",
    `${posture.detail} — never claim enforced`,
    "run hermetic sandbox-netns-spawn-wrapped-exec-create-connect tests; ops/netns-spawn-wrapped-exec-create-connect-probe.sh",
  );
}

function checkEgressNetnsSpawnWrappedExecCreate(d: DoctorEnv): DoctorCheck {
  const posture = assessNetnsSpawnWrappedExecCreateConnectPosture(
    d.env as Record<string, string | undefined>,
    d.run,
  );
  return formatNetnsSpawnWrappedExecCreateDoctorCheck(posture);
}

function formatSandboxNetnsProductSpawnDoctorCheck(posture: SandboxNetnsProductSpawnPosture): DoctorCheck {
  const fixHint = "run hzcode doctor --fix egress.netns.spawn.product for export lines";
  if (posture.kind === "not-applicable") {
    return warn(
      "egress.netns.spawn.product",
      "spawnOwned product netns routing",
      posture.detail,
      `set HZ_SANDBOX_EXEC=1 + HZ_SANDBOX_NETNS_SPAWN_ROUTED=1; ${fixHint}`,
    );
  }
  if (posture.kind === "product-off-default") {
    return warn(
      "egress.netns.spawn.product",
      "spawnOwned product netns routing",
      `${posture.detail} — never claim enforced`,
      fixHint,
    );
  }
  if (posture.kind === "stack-partial") {
    return warn(
      "egress.netns.spawn.product",
      "spawnOwned product netns routing",
      `${posture.detail}`,
      fixHint,
    );
  }
  return warn(
    "egress.netns.spawn.product",
    "spawnOwned product netns routing",
    `${posture.detail}`,
    `${fixHint}; hermetic probes: egress.netns.spawn.wrapped / egress.netns.spawn.wrapped.exec_create`,
  );
}

function checkEgressNetnsSpawnProductDefault(d: DoctorEnv): DoctorCheck {
  const base = d.env as Record<string, string | undefined>;
  const cap = assessProductNetnsCapability({ env: base, run: d.run });
  const env = projectProductNetnsDoctorEnv(base, cap);
  const posture = assessSandboxNetnsProductSpawnPosture(env);
  const capNote = cap.capable
    ? "createRuntime default-on-when-capable (**672**): HZ_SANDBOX_NETNS=1 when trusted kernel + probe — "
    : `probe gap: ${cap.detail} — `;
  return formatSandboxNetnsProductSpawnDoctorCheck({
    ...posture,
    detail: `${capNote}${posture.detail}; ${PRODUCT_NETNS_TLS_MITM_RESIDUAL}`,
  });
}

function formatNetnsSpawnVethRoutedDoctorCheck(posture: NetnsSpawnVethRoutedPosture): DoctorCheck {
  if (posture.kind === "not-applicable") {
    return warn(
      "egress.netns.spawn.routed",
      "spawn ROUTED + veth stack",
      posture.detail,
      "set HZ_SANDBOX_EXEC=1 + HZ_SANDBOX_NETNS=1 + HZ_EGRESS_NETNS_PROXY_ROUTED=1 + HZ_EGRESS_NETNS_BRIDGE_HOST",
    );
  }
  if (posture.kind === "stack-unwired") {
    return warn(
      "egress.netns.spawn.routed",
      "spawn ROUTED + veth stack",
      `${posture.detail} — never claim enforced`,
      "wire HZ_EGRESS_NETNS_PROXY_ROUTED + bridge host before veth stack; see egress.netns.proxy",
    );
  }
  if (posture.kind === "cap-net-admin-missing") {
    return warn(
      "egress.netns.spawn.routed",
      "spawn ROUTED + veth stack",
      `${posture.detail} — never claim enforced`,
      "veth inside hz-sandbox-exec still open; run ops/netns-spawn-routed-veth-probe.sh when CAP_NET_ADMIN present — never claim enforced",
    );
  }
  if (posture.kind === "hermetic-stack-ok") {
    return warn(
      "egress.netns.spawn.routed",
      "spawn ROUTED + veth stack",
      `${posture.detail} — hermetic suite only; never claim enforced`,
      "see egress.netns.spawn.wrapped for product-runtime CONNECT probe; in-wrapper veth still open",
    );
  }
  return warn(
    "egress.netns.spawn.routed",
    "spawn ROUTED + veth stack",
    `${posture.detail} — never claim enforced`,
    "run hermetic sandbox-netns-spawn-veth tests; ops/netns-spawn-routed-veth-probe.sh exercises ROUTED env + veth",
  );
}

function formatSandboxExecVethJoinDoctorCheck(posture: SandboxExecVethJoinPosture): DoctorCheck {
  if (posture.kind === "not-applicable") {
    return warn(
      "egress.netns.exec.veth_join",
      "hz-sandbox-exec veth join",
      posture.detail,
      "set HZ_SANDBOX_EXEC=1 + HZ_SANDBOX_NETNS=1 to assess in-wrapper netns join",
    );
  }
  if (posture.kind === "join-off-default") {
    return warn(
      "egress.netns.exec.veth_join",
      "hz-sandbox-exec veth join",
      `${posture.detail} — never claim enforced`,
      "parent prepares netns + veth; set HZ_SANDBOX_VETH_JOIN=1 + HZ_SANDBOX_VETH_NETNS on wrapped spawn",
    );
  }
  if (posture.kind === "join-unconfigured") {
    return warn(
      "egress.netns.exec.veth_join",
      "hz-sandbox-exec veth join",
      `${posture.detail} — never claim enforced`,
      "set HZ_SANDBOX_VETH_NETNS to parent-prepared path or name under /var/run/netns",
    );
  }
  if (posture.kind === "cap-net-admin-missing") {
    return warn(
      "egress.netns.exec.veth_join",
      "hz-sandbox-exec veth join",
      `${posture.detail} — never claim enforced`,
      "run ops/netns-exec-veth-join-probe.sh when CAP_NET_ADMIN present; veth plumb still parent-side",
    );
  }
  const env = {
    HZ_SANDBOX_VETH_JOIN: "1",
    HZ_SANDBOX_VETH_NETNS: "hz-veth-reach-ns",
  } as Record<string, string | undefined>;
  const wire = assessSandboxExecVethJoinSpawnWiring(env, { sandboxWrapped: true });
  return warn(
    "egress.netns.exec.veth_join",
    "hz-sandbox-exec veth join",
    `${posture.detail} — advisory only; never claim enforced`,
    wire.wired
      ? "spawnOwned passes HZ_SANDBOX_VETH_* on wrapped children (**325**); parent must plumb veth; ops/netns-exec-veth-join-probe.sh"
      : "set HZ_SANDBOX_VETH_JOIN=1 + HZ_SANDBOX_VETH_NETNS (or NETNS_AUTO=1) on wrapped spawn; ops/netns-exec-veth-join-probe.sh",
  );
}

function checkSandboxExecVethJoin(d: DoctorEnv): DoctorCheck {
  const posture = assessSandboxExecVethJoinPosture(d.env as Record<string, string | undefined>, d.run);
  return formatSandboxExecVethJoinDoctorCheck(posture);
}

function formatSandboxExecVethCreateDoctorCheck(posture: SandboxExecVethCreatePosture): DoctorCheck {
  if (posture.kind === "not-applicable") {
    return warn(
      "egress.netns.exec.veth_create",
      "hz-sandbox-exec veth create",
      posture.detail,
      "set HZ_SANDBOX_EXEC=1 + HZ_SANDBOX_NETNS=1 to assess in-wrapper veth create",
    );
  }
  if (posture.kind === "create-off-default") {
    return warn(
      "egress.netns.exec.veth_create",
      "hz-sandbox-exec veth create",
      `${posture.detail} — never claim enforced`,
      "opt-in HZ_SANDBOX_VETH_CREATE=1 on wrapped child when parent-side plumb is insufficient",
    );
  }
  if (posture.kind === "addr-without-create") {
    return warn(
      "egress.netns.exec.veth_create",
      "hz-sandbox-exec veth create",
      `${posture.detail} — never claim enforced`,
      "set HZ_SANDBOX_VETH_CREATE=1 before ADDR/route env; ops/netns-exec-veth-create-probe.sh",
    );
  }
  if (posture.kind === "create-mutually-exclusive") {
    return warn(
      "egress.netns.exec.veth_create",
      "hz-sandbox-exec veth create",
      `${posture.detail} — never claim enforced`,
      "unset HZ_SANDBOX_VETH_JOIN when using in-wrapper create",
    );
  }
  if (posture.kind === "cap-net-admin-missing") {
    return warn(
      "egress.netns.exec.veth_create",
      "hz-sandbox-exec veth create",
      `${posture.detail} — never claim enforced`,
      "run ops/netns-exec-veth-create-probe.sh when CAP_NET_ADMIN present; prefer parent veth plumb otherwise",
    );
  }
  const env = {
    HZ_SANDBOX_VETH_CREATE: "1",
    HZ_SANDBOX_VETH_HOST: "hz-exec-veth-create-h",
    HZ_SANDBOX_VETH_PEER: "hz-exec-veth-create-p",
  } as Record<string, string | undefined>;
  const wire = assessSandboxExecVethCreateSpawnWiring(env, { sandboxWrapped: true });
  return warn(
    "egress.netns.exec.veth_create",
    "hz-sandbox-exec veth create",
    `${posture.detail} — advisory only; never claim enforced`,
    wire.wired
      ? "spawnOwned passes HZ_SANDBOX_VETH_CREATE (+ optional HOST/PEER) on wrapped children (**330**); ops/netns-exec-veth-create-probe.sh"
      : "set HZ_SANDBOX_VETH_CREATE=1 on wrapped spawn (not with JOIN); ops/netns-exec-veth-create-probe.sh",
  );
}

function checkSandboxExecVethCreate(d: DoctorEnv): DoctorCheck {
  const posture = assessSandboxExecVethCreatePosture(d.env as Record<string, string | undefined>, d.run);
  return formatSandboxExecVethCreateDoctorCheck(posture);
}

function formatNetnsSpawnWrappedDoctorCheck(posture: NetnsSpawnWrappedConnectPosture): DoctorCheck {
  if (posture.kind === "not-applicable") {
    return warn(
      "egress.netns.spawn.wrapped",
      "spawnOwned wrapped CONNECT",
      posture.detail,
      "set HZ_SANDBOX_EXEC=1 + HZ_SANDBOX_NETNS=1 + HZ_EGRESS_NETNS_PROXY_ROUTED=1 + parent veth plumbing",
    );
  }
  if (posture.kind === "stack-unwired") {
    return warn(
      "egress.netns.spawn.wrapped",
      "spawnOwned wrapped CONNECT",
      `${posture.detail} — never claim enforced`,
      "wire spawn ROUTED bridge HTTP_PROXY before wrapped CONNECT probe; see egress.netns.spawn.routed",
    );
  }
  if (posture.kind === "cap-net-admin-missing") {
    return warn(
      "egress.netns.spawn.wrapped",
      "spawnOwned wrapped CONNECT",
      `${posture.detail} — never claim enforced`,
      "run ops/netns-spawn-wrapped-connect-probe.sh when CAP_NET_ADMIN present; see egress.netns.spawn.wrapped.exec_create for in-wrapper CREATE",
    );
  }
  if (posture.kind === "hermetic-production-join-ok") {
    return warn(
      "egress.netns.spawn.wrapped",
      "spawnOwned wrapped CONNECT",
      `${posture.detail} — never claim enforced`,
      "hermetic **326** production child_net=off CONNECT after veth join proven; ops/netns-spawn-wrapped-connect-probe.sh; in-wrapper CREATE CONNECT: egress.netns.spawn.wrapped.exec_create (**332**)",
    );
  }
  if (posture.kind === "hermetic-wrapped-ok") {
    return warn(
      "egress.netns.spawn.wrapped",
      "spawnOwned wrapped CONNECT",
      `${posture.detail} — never claim enforced`,
      "run hermetic sandbox-netns-spawn-wrapped-connect tests; ops/netns-spawn-wrapped-connect-probe.sh",
    );
  }
  return warn(
    "egress.netns.spawn.wrapped",
    "spawnOwned wrapped CONNECT",
    `${posture.detail} — never claim enforced`,
    "run hermetic sandbox-netns-spawn-wrapped-connect tests; ops/netns-spawn-wrapped-connect-probe.sh",
  );
}

function formatNetnsVethDoctorCheck(posture: NetnsVethBridgePosture): DoctorCheck {
  if (posture.kind === "not-applicable") {
    return warn(
      "egress.netns.veth",
      "netns veth bridge",
      posture.detail,
      "set HZ_SANDBOX_EXEC=1 + HZ_SANDBOX_NETNS=1 to assess veth/bridge proxy reach",
    );
  }
  if (posture.kind === "cap-net-admin-missing") {
    return warn(
      "egress.netns.veth",
      "netns veth bridge",
      posture.detail,
      "veth/bridge parent CONNECT reach not available without CAP_NET_ADMIN — never claim shell-net enforced",
    );
  }
  if (posture.kind === "hermetic-reach-ok") {
    return warn(
      "egress.netns.veth",
      "netns veth bridge",
      `${posture.detail} — hermetic probe passed on this host; still advisory only`,
      "production routed netns egress not shipped; see egress.netns.proxy",
    );
  }
  return warn(
    "egress.netns.veth",
    "netns veth bridge",
    posture.detail,
    "veth/bridge to parent CONNECT proxy not proven; HZ_EGRESS_NETNS_PROXY_ENDPOINT workaround — never claim enforced",
  );
}

function formatNetnsVethRoutedDoctorCheck(posture: NetnsVethBridgePosture): DoctorCheck {
  if (posture.kind === "not-applicable") {
    return warn(
      "egress.netns.veth.routed",
      "netns veth routed CONNECT",
      posture.detail,
      "set HZ_SANDBOX_EXEC=1 + HZ_SANDBOX_NETNS=1; hermetic test proves bridge-IP proxy path when CAP_NET_ADMIN present",
    );
  }
  if (posture.kind === "cap-net-admin-missing" || !posture.capNetAdmin) {
    return warn(
      "egress.netns.veth.routed",
      "netns veth routed CONNECT",
      posture.detail,
      "CAP_NET_ADMIN gap — doctor does not run live veth CONNECT; never claim shell-net or routed egress enforced",
    );
  }
  if (posture.kind === "hermetic-routed-connect-ok") {
    return warn(
      "egress.netns.veth.routed",
      "netns veth routed CONNECT",
      `${posture.detail} — hermetic only; spawn+veth stack is partial (**319**)`,
      "see egress.netns.spawn.routed; veth inside hz-sandbox-exec still open — never claim shell-net enforced",
    );
  }
  return warn(
    "egress.netns.veth.routed",
    "netns veth routed CONNECT",
    posture.detail,
    "run hermetic sandbox-netns-veth tests when CAP_NET_ADMIN available; never claim enforced",
  );
}

/** TLS MITM — unavailable/advisory only; never claim enforced (docs/33 §5.2). */
function checkEgressTlsMitm(d: DoctorEnv): DoctorCheck {
  const posture = tlsMitmPosture(d.env as Record<string, string | undefined>);
  const hint =
    posture.honesty === "advisory"
      ? posture.tlsPeek
        ? posture.tlsIntercept
          ? "peek-only SNI logging (not decryption); HZ_EGRESS_TLS_INTERCEPT requires CA for hermetic stub — never enforced"
          : "SNI peek logs ClientHello hostnames only (not decryption); true TLS intercept and routed netns-only egress remain open"
        : posture.tlsIntercept
          ? "intercept stub flagged: needs HZ_EGRESS_TLS_INTERCEPT_CA for hermetic tests; CONNECT forward is passthrough only"
          : "CONNECT forward is TCP passthrough only; optional HZ_EGRESS_TLS_PEEK=1 for SNI peek (not intercept); MITM residual open"
      : posture.tlsIntercept
        ? "HZ_EGRESS_TLS_INTERCEPT without forward: stub unavailable; do not claim shell TLS inspection"
        : "do not claim shell TLS inspection; HZ_EGRESS_FORWARD=1 forwards bytes without terminating TLS";
  return warn("egress.tls", "TLS intercept", posture.detail, hint);
}

/** HZ_EGRESS_PROXY wiring — transport hint only, never enforcement. */
function checkEgressProxyEnv(d: DoctorEnv): DoctorCheck {
  const raw = d.env.HZ_EGRESS_PROXY;
  if (typeof raw !== "string" || raw.trim() === "" || raw === "0" || raw === "false") {
    return ok(
      "egress.proxy",
      "child HTTP proxy",
      "HZ_EGRESS_PROXY unset (spawnOwned does not inject HTTP_PROXY/HTTPS_PROXY)",
    );
  }
  const proxy = egressProxyFromEnv(d.env);
  if (proxy === undefined) {
    return warn(
      "egress.proxy",
      "child HTTP proxy",
      `HZ_EGRESS_PROXY is set but not parseable (${raw.trim()})`,
      "use http://host:port or host:port; confinement still unproven without denial tests",
    );
  }
  return ok(
    "egress.proxy",
    "child HTTP proxy",
    `HZ_EGRESS_PROXY → ${proxy} (HTTP_PROXY/HTTPS_PROXY on children; advisory routing only)`,
  );
}

/** Stage 0 (docs/33 §5.2): report outer egress firewall marker only — never claim enforcement. */
function checkOuterEgressFirewall(d: DoctorEnv): DoctorCheck {
  const marker = d.env.HZ_OUTER_EGRESS_FIREWALL;
  if (typeof marker === "string" && marker !== "" && marker !== "0" && marker !== "false") {
    return ok(
      "egress.outer",
      "outer egress firewall",
      "HZ_OUTER_EGRESS_FIREWALL is set (outer layer; unverifiable from inside and does not confine shell children)",
    );
  }
  return warn(
    "egress.outer",
    "outer egress firewall",
    "no HZ_OUTER_EGRESS_FIREWALL marker",
    "use the container/devcontainer egress recipe (docs/33 §5.2 stage 0) if you rely on an outer firewall; shell children still reach the network unless HZ_SANDBOX_EXEC=1",
  );
}

function checkOAuthCredentialStore(d: DoctorEnv, config: ReturnType<typeof loadConfig>): DoctorCheck | undefined {
  if (config.provider === "mock" || config.provider === "ollama") return undefined;
  const usesOAuth = config.resolved?.credential.kind === "oauth";
  const tok = readOAuthToken(config.provider, d.home);
  if (!usesOAuth && tok === undefined) return undefined;
  const dbPath = oauthCredentialsDbPath(d.home);
  if (!existsSync(dbPath)) {
    return warn(
      "auth.credentials_db",
      "oauth credential store",
      "credentials.db not present yet (legacy json migrates on first read)",
      "run `hzcode login` to populate credentials.db; refresh uses credentials.db.lock + per-provider refresh.gen broadcast",
    );
  }
  return ok("auth.credentials_db", "oauth credential store", "credentials.db present (OAuth refresh flock + refresh.gen wired)");
}

function checkOAuthRefreshGen(d: DoctorEnv, config: ReturnType<typeof loadConfig>): DoctorCheck | undefined {
  const id = config.provider;
  if (id === "mock" || id === "ollama") return undefined;
  const usesOAuth = config.resolved?.credential.kind === "oauth";
  const tok = readOAuthToken(id, d.home);
  if (!usesOAuth && tok === undefined) return undefined;
  const gen = readOAuthRefreshGeneration(id, d.home);
  return ok(
    "auth.oauth_refresh_gen",
    "oauth refresh notify",
    `provider ${id}: refresh.gen generation ${gen} (cross-process reload signal after SQLite refresh; not inotify)`,
  );
}

function checkOAuthToken(d: DoctorEnv, config: ReturnType<typeof loadConfig>): DoctorCheck | undefined {
  const id = config.provider;
  if (id === "mock" || id === "ollama") return undefined;
  const tok = readOAuthToken(id, d.home);
  const usesOAuth = config.resolved?.credential.kind === "oauth";
  if (!usesOAuth && tok === undefined) return undefined;
  if (tok === undefined) {
    return fail(
      "provider.oauth",
      "oauth token",
      `provider ${id} expects OAuth but no token file is stored`,
      "run hzcode login when the PKCE flow is configured, or store a dev token under the user oauth directory",
    );
  }
  const exp = tok.expiresAt ? Date.parse(tok.expiresAt) : Number.NaN;
  if (!Number.isNaN(exp) && exp < Date.now()) {
    return warn(
      "provider.oauth",
      "oauth token",
      "stored token is expired",
      "the next provider request runs refreshOAuthAccessToken under credentials.db.lock (or run hzcode login)",
    );
  }
  const detail = tok.expiresAt ? `present (expires ${tok.expiresAt}; value not shown)` : "present (value not shown)";
  return ok("provider.oauth", "oauth token", detail);
}

function checkGit(d: DoctorEnv): DoctorCheck {
  const r = d.run("git", ["--version"], 5_000);
  return r.ok
    ? ok("git", "git", r.stdout.trim())
    : warn("git", "git", "git not found on PATH", "install git; turn diffs, checkpoints and project detection work best inside a git repository");
}

/** Workspace full-tree snapshot posture (docs/12 S-50; ruling 270). */
export function checkWorkspaceSnapshot(_d: DoctorEnv): DoctorCheck {
  const { detail } = workspaceSnapshotHonesty();
  return ok("workspace.snapshot", "workspace snapshot (S-50)", detail);
}

function checkWorkspaceMount(d: DoctorEnv): DoctorCheck {
  let findmntFstype: string | undefined;
  const fm = d.run("findmnt", ["-n", "-o", "FSTYPE", "-T", d.workspace], 5_000);
  if (fm.ok && fm.stdout.trim() !== "") findmntFstype = fm.stdout.trim();
  let mountinfo: string | undefined;
  try {
    const p = "/proc/self/mountinfo";
    if (existsSync(p)) mountinfo = readFileSync(p, "utf8");
  } catch {
    /* unreadable */
  }
  const posture = workspaceMountPosture(d.workspace, { findmntFstype, mountinfo });
  if (posture.kind === "network") {
    return warn(
      "workspace.mount",
      "workspace mount",
      posture.detail,
      "prefer a local disk for .hz state; NFS/SMB SQLite WAL and POSIX locks are unsafe (docs/12 F9)",
    );
  }
  if (posture.kind === "local") return ok("workspace.mount", "workspace mount", posture.detail);
  return ok("workspace.mount", "workspace mount", posture.detail);
}

export function checkWorktreePool(d: DoctorEnv): DoctorCheck {
  const porcelain = d.run("git", ["worktree", "list", "--porcelain"], 10_000);
  if (!porcelain.ok || porcelain.stdout.trim() === "") {
    return ok("worktree.pool", "worktree pool", "not a git repository (hzcode --worktree needs git)");
  }
  const status = inspectWorktreePool(d.workspace, {
    max: worktreePoolMaxFromEnv(d.env as Record<string, string | undefined>),
    porcelain: porcelain.stdout,
  });
  const summary = formatWorktreePoolLines(status).join("; ");
  if (status.atCapacity) {
    return warn(
      "worktree.pool",
      "worktree pool",
      summary,
      "reuse idle trees with hzcode --worktree <name> or remove extras; raise HZ_WORKTREE_POOL_MAX",
    );
  }
  return ok("worktree.pool", "worktree pool", summary);
}

export function checkBestOfN(d: DoctorEnv): DoctorCheck {
  const posture = assessBestOfNDoctor(d.env);
  const detail = formatBestOfNDoctorDetail(posture);
  if (!posture.selfCheckOk) {
    return fail(
      "harness.best_of_n",
      "Best-of-N worktree racing",
      detail,
      "best-of-n hermetic self-check failed — see best-of-n.ts",
    );
  }
  if (!posture.racingEnabled) {
    return ok("harness.best_of_n", "Best-of-N worktree racing", detail);
  }
  if (posture.n > worktreePoolMaxFromEnv(d.env as Record<string, string | undefined>)) {
    return warn(
      "harness.best_of_n",
      "Best-of-N worktree racing",
      detail,
      "HZ_BEST_OF_N exceeds HZ_WORKTREE_POOL_MAX — lower N or raise pool max",
    );
  }
  return ok("harness.best_of_n", "Best-of-N worktree racing", detail);
}

/** Speculative execution — default-off; doctor names opt-in wire and prep-discard honesty (**730**). */
export function checkSpeculativeExecution(d: DoctorEnv): DoctorCheck {
  const posture = assessSpeculationDoctor(d.env);
  const detail = formatSpeculationDoctorDetail(posture);
  if (!posture.selfCheckOk) {
    return fail(
      "runtime.speculation",
      "Speculative execution",
      detail,
      "speculation hermetic self-check failed — see speculation.ts",
    );
  }
  if (!posture.enabled) {
    return ok("runtime.speculation", "Speculative execution", detail);
  }
  return warn(
    "runtime.speculation",
    "Speculative execution",
    detail,
    "prepped reads skip user hooks and decline ask during prep; see hzcode doctor --fix runtime.speculation",
  );
}

export function checkReceiptIssuerAttestation(d: DoctorEnv): DoctorCheck {
  const posture = assessReceiptIssuerDoctorPosture(d.workspace);
  const detail = formatReceiptIssuerDoctorDetail(posture);
  if (posture.nestedLinkClaims === 0) {
    return ok("receipt.issuer", "nested receipt attestation", detail);
  }
  if (!posture.attestationOk) {
    return posture.keyPresent
      ? fail(
          "receipt.issuer",
          "nested receipt attestation",
          detail,
          "re-run hzcode session verify; fix or remove invalid issuerStamp on parentReceiptId rows",
        )
      : warn(
          "receipt.issuer",
          "nested receipt attestation",
          detail,
          "launch the product Rust kernel with control-fd 3 so .receipt-issuer.key is created before nested parentReceiptId mint",
        );
  }
  return ok("receipt.issuer", "nested receipt attestation", detail);
}

/** R172 strict keyed receipt verification is opt-in, never silently assumed. */
export function checkLocalHumanApprovalKey(d: DoctorEnv): DoctorCheck {
  const posture = inspectLocalHumanKey(d.home);
  if (posture.symlink) {
    return fail(
      "human.key",
      "local approval key",
      `symlink refused at ${posture.privateKey}`,
      "remove the symlink and recreate the key with hzcode's local key helper",
    );
  }
  if (!posture.present) {
    return warn(
      "human.key",
      "local approval key",
      `no local ed25519 approval key at ${posture.privateKey}`,
      "host-local key material proves key possession only, not a cryptographic human; opt in deliberately",
    );
  }
  return ok(
    "human.key",
    "local approval key",
    `local ed25519 approval key present at ${posture.privateKey} (key possession, not human attestation)`,
  );
}

export function checkR172StrictMode(d: DoctorEnv): DoctorCheck {
  const strict = d.env.HZ_R172_REQUIRE_KEYED === "1";
  const effectHostOn = (() => {
    const raw = (d.env.HZ_EFFECT_HOST_KERNEL ?? "").trim().toLowerCase();
    return raw === "require" || raw === "default" || raw === "1" || raw === "true" || raw === "on" || raw === "yes";
  })();
  if (strict) {
    return ok(
      "receipt.issuer.strict",
      "R172 strict keyed verify",
      "enabled: session verify requires the kernel issuer key for v2 receipt chains (HZ_R172_REQUIRE_KEYED=1)",
    );
  }
  if (effectHostOn) {
    // createRuntime defaults keyed=1 under EffectHost-on (**974**/**981**); doctor env alone may still be unset.
    return warn(
      "receipt.issuer.strict",
      "R172 strict keyed verify",
      "unset in this env; createRuntime defaults HZ_R172_REQUIRE_KEYED=1 under EffectHost-on (rulings 974/981)",
      "export HZ_R172_REQUIRE_KEYED=1 explicitly, or rely on createRuntime under EffectHost-on; set =0 to opt out",
    );
  }
  return warn(
    "receipt.issuer.strict",
    "R172 strict keyed verify",
    "off: session verify checks nested issuer stamps when present but does not require keyed issuer evidence for all v2 chains",
    "export HZ_R172_REQUIRE_KEYED=1 to fail closed on unkeyed v2 receipt chains (createRuntime also defaults this under EffectHost-on)",
  );
}

export function checkWebSearch(d: DoctorEnv): DoctorCheck {
  const posture = assessWebSearchDoctor(d.env);
  const detail = formatWebSearchDoctorDetail(posture);
  if (!posture.selfCheckOk) {
    return fail("tools.web_search", "builtin.web_search", detail, "web-search parse self-check failed");
  }
  if (!posture.enabled) {
    return warn(
      "tools.web_search",
      "builtin.web_search",
      detail,
      "configure a search backend (see hzcode doctor --fix tools.web_search)",
    );
  }
  return ok("tools.web_search", "builtin.web_search", detail);
}

function utf8Locale(env: EnvLike): boolean {
  for (const key of ["LC_ALL", "LC_CTYPE", "LANG"]) {
    const v = env[key];
    if (typeof v === "string" && v !== "") return /utf-?8/i.test(v);
  }
  return false;
}

function checkTerminal(d: DoctorEnv): DoctorCheck[] {
  const out: DoctorCheck[] = [];
  out.push(
    d.stdinIsTTY && d.stdoutIsTTY
      ? ok("term.tty", "terminal", "stdin and stdout are a TTY (the chat bar is available)")
      : warn("term.tty", "terminal", `stdin ${d.stdinIsTTY ? "is" : "is not"} a TTY, stdout ${d.stdoutIsTTY ? "is" : "is not"} a TTY`, "this is normal in scripts and CI; for the chat bar run hzcode in a real terminal"),
  );
  const noColor = typeof d.env.NO_COLOR === "string" && d.env.NO_COLOR !== "";
  const level = detectColorLevel(d.env as Record<string, string | undefined>, d.stdoutIsTTY);
  const names = ["none", "16 colours", "256 colours", "truecolor"];
  if (noColor) out.push(ok("term.color", "colour", "off (NO_COLOR is set)"));
  else if (d.env.TERM === "dumb") out.push(warn("term.color", "colour", "TERM=dumb: plain text only", "use a terminal that sets TERM to xterm-256color or similar"));
  else if (!d.stdoutIsTTY && level === 0) out.push(ok("term.color", "colour", "off (stdout is not a terminal)"));
  else if (level === 0) out.push(warn("term.color", "colour", "this terminal reports no colour", "set TERM=xterm-256color, or COLORTERM=truecolor if your terminal supports 24-bit colour"));
  else out.push(ok("term.color", "colour", names[level] ?? String(level)));
  out.push(
    utf8Locale(d.env)
      ? ok("term.utf8", "locale", "UTF-8")
      : warn("term.utf8", "locale", "no UTF-8 locale in LC_ALL, LC_CTYPE or LANG", "export LANG=en_US.UTF-8 (or C.UTF-8); otherwise box drawing and symbols may render as garbage"),
  );
  return out;
}

/**
 * Launch-credential channel honesty (rulings 908/915/916): unix passes the
 * secret on an inherited private pipe (fd 3); Windows passes it in a one-shot
 * file inside the kernel state dir, which is weaker and must be said so.
 */
export function checkKernelControlChannel(platform: string = process.platform): DoctorCheck {
  if (platform !== "win32") {
    return ok(
      "kernel.control.channel",
      "kernel launch credential",
      "inherited private pipe (fd 3); the secret never appears in env, argv, logs or a response",
    );
  }
  return warn(
    "kernel.control.channel",
    "kernel launch credential",
    "private named pipe preferred (random per launch; the secret is written to the first connection only) with a one-shot state-dir FILE fallback when a pipe cannot be created; neither is fd-3 equality and peer identity is not yet proven (H-29)",
    "named-pipe peer proof (client PID or an in-band token) is still OPEN (H-29); keep the state dir owner-only (D-6 permm) for the file fallback",
  );
}

/** Owner license honesty (docs/LICENSE-STATUS.md): never imply Apache/MIT without a root LICENSE. */
export function checkRepoLicense(repoRoot: string = REPO_ROOT): DoctorCheck {
  const licensePath = path.join(repoRoot, "LICENSE");
  const noticePath = path.join(repoRoot, "NOTICE");
  const statusDoc = path.join(repoRoot, LICENSE_STATUS_DOC);
  const hasLicense = existsSync(licensePath);
  const hasNotice = existsSync(noticePath);
  const hasStatusDoc = existsSync(statusDoc);
  if (hasLicense) {
    const name = path.basename(licensePath);
    return ok("repo.license", "project license", `${name} present at repo root (verify it matches owner intent)`);
  }
  let noticeFreshness = "";
  if (hasNotice) {
    try {
      const mtime = statSync(noticePath).mtime.toISOString().slice(0, 10);
      noticeFreshness = `; NOTICE dated ${mtime} (refresh when Provenance tables change)`;
    } catch {
      noticeFreshness = "; NOTICE present (mtime unreadable)";
    }
  }
  const parts = [
    "no LICENSE at repo root — owner choice still OPEN",
    hasNotice
      ? `NOTICE present (attribution hygiene only, not a grant${noticeFreshness})`
      : "NOTICE missing",
    hasStatusDoc ? LICENSE_STATUS_DOC : `${LICENSE_STATUS_DOC} missing`,
  ];
  return warn(
    "repo.license",
    "project license",
    parts.join("; "),
    hasStatusDoc
      ? `read ${LICENSE_STATUS_DOC}; add a root LICENSE when the owner chooses terms — do not invent SPDX ids`
      : `add ${LICENSE_STATUS_DOC} and a root LICENSE when the owner chooses terms`,
  );
}

function checkSavedAllows(d: DoctorEnv): DoctorCheck {
  const summary = summarizeSavedAllows(d.workspace);
  if (!existsSync(savedAllowsPath(d.workspace))) {
    return ok(
      "perm.saved_allows",
      "saved allows",
      `${summary}; approve with [a]lways to persist exact targets for future sessions`,
    );
  }
  return ok("perm.saved_allows", "saved allows", summary);
}

function checkWorkspaceFolderTrust(d: DoctorEnv): DoctorCheck {
  const config = loadConfig(d.env, defaultConfigPath(d.home));
  const gate = workspaceTrustGate(d.workspace, d.home, config.trustedWorkspaceHooks);
  const steps = workspaceTrustNextSteps(gate, d.workspace, d.home);
  const hint = steps[0] ?? "run /trust in hzcode for fingerprints and next steps";
  if (gate === "no_surfaces") {
    return ok("workspace.trust", "folder trust", "no trust-gated workspace surfaces on disk");
  }
  if (gate === "trusted") {
    return ok("workspace.trust", "folder trust", "folder trust current — hooks/skills/agents/MCP/providers match trust.json");
  }
  return warn(
    "workspace.trust",
    "folder trust",
    `status=${gate}; workspace hooks/skills/agents/MCP/providers stay ignored until trust binds (see /trust)`,
    hint,
  );
}

function checkMemoryBanks(d: DoctorEnv): DoctorCheck {
  const summary = summarizeMemoryBanks(d.workspace, d.home);
  const topics = summarizeMemoryTopics(d.workspace);
  return ok(
    "memory.banks",
    "memory FTS banks",
    `${summary}; topics: ${topics} (memory_remember / memory_search)`,
  );
}

function checkHandoffStore(d: DoctorEnv): DoctorCheck {
  const env = d.env as NodeJS.ProcessEnv;
  const store = summarizeHandoffStore(d.workspace);
  if (store === null) {
    return ok(
      "handoff.store",
      "Engram handoffs",
      "no handoffs.db yet (handoff_create on first write; BM25 + optional MMR diversify)",
    );
  }
  const dur =
    env.HZ_TODO_DURABLE === "1"
      ? `; durable_todos=${store.durableTodoRows} across ${store.durableTodoBranches} branch(es) (HZ_TODO_DURABLE=1; handoff_resume merge_durable_branch)`
      : "";
  return ok(
    "handoff.store",
    "Engram handoffs",
    `branch=${store.branch}; handoffs=${store.handoffRows}; fts_sections=${store.ftsRows}; resume/search MMR default on${dur}`,
  );
}

function checkSessionKernelReconcile(d: DoctorEnv): DoctorCheck {
  const summary = summarizeSessionKernelReconcileDoctor(d.workspace);
  const detail = formatSessionKernelReconcileDoctorDetail(summary);
  if (summary.unpairedCalls > 0 || summary.unpairedReceipts > 0) {
    return warn(
      "session.kernel",
      "session↔kernel tool ledger",
      detail,
      "inspect kernel events + receipts.jsonl; in-session notice after tool batches (ruling 235); full R170 barrier still open",
    );
  }
  return ok("session.kernel", "session↔kernel tool ledger", detail);
}

function checkHzEventCoverage(_d: DoctorEnv): DoctorCheck {
  const r = hzEventCoverageReport();
  return ok(
    "events.rc18",
    "hz.* RC-18",
    `${r.literalCanonicalEmitted.length}/${r.canonicalTotal} literal canonical emissions; ${r.mappedCanonicalNames.length} mapped; ${r.unmappedCanonicalNames.length} unimplemented — honesty via event-catalogue.ts (not a completion claim)`,
  );
}

function checkStateDurability(d: DoctorEnv): DoctorCheck {
  const env = d.env as NodeJS.ProcessEnv;
  if (!jsonlFsyncEnabled(env)) {
    return warn(
      "state.durability",
      "JSONL durability",
      "HZ_JSONL_FSYNC=0 — JSONL appends skip file and directory fsync (fast/test only)",
      "unset HZ_JSONL_FSYNC for normal durability; SQLite synchronous=FULL is unchanged",
    );
  }
  const todoParts: string[] = [];
  if (env.HZ_TODO_DURABLE === "1") todoParts.push("HZ_TODO_DURABLE=1 → handoffs.db durable_todos");
  if (env.HZ_TODO_DURABLE_AUTOMERGE === "1") todoParts.push("HZ_TODO_DURABLE_AUTOMERGE=1 → merge on branch change");
  const todo = todoParts.length > 0 ? `; ${todoParts.join("; ")}` : "";
  return ok(
    "state.durability",
    "JSONL durability",
    `SQLite synchronous=FULL; JSONL appends fsync file + best-effort parent directory (HZ_JSONL_FSYNC=0 disables); F10 contract probe: ops/jsonl-fsync-contract-probe.sh (power-loss matrix not measured)${todo}`,
  );
}

function checkTuiScreen(d: DoctorEnv): DoctorCheck {
  const mode = resolveTuiScreenMode(d.env);
  if (mode === "fullscreen" || mode === "fullscreen-experimental") {
    return ok(
      "tui.screen",
      "TUI mode",
      `${mode}: reduced alt-screen chat (raw stdin, cellbuffer); ${tuiFullscreenBlocksLabel()}; residuals mouse/gutters/rich approval`,
    );
  }
  return ok(
    "tui.screen",
    "TUI mode",
    `scrollback (native terminal scrollback); ${tuiFullscreenBlocksLabel()}`,
  );
}

/** Run every check, in table order. Never throws: a check that blows up is reported as a FAIL line. */
export function runDoctor(d: DoctorEnv): DoctorCheck[] {
  const groups: Array<[string, () => DoctorCheck | DoctorCheck[]]> = [
    ["bun", () => [checkBun(d), checkCodeModeVm(), checkDiagServerModel()]],
    ["kernel", () => [...checkKernel(d), checkBootBirthHonesty(d), checkKernelControlChannel(), checkOwnerWorkerAncestorHonesty(d)]],
    ["config", () => checkConfig(d)],
    ["catalog", () => [checkCatalogSource(d), checkCatalogPoll(d), checkDocs30SkipBacklog()]],
    [
      "provider",
      () => [...checkProvider(d), checkAnthropicCache(d), checkProviderCacheHit(d), checkResponsesSteer(d)],
    ],
    [
      "workspace",
      () => [
        ...checkWorkspace(d),
        checkWorkspaceMount(d),
        checkWorkspaceSnapshot(d),
        checkMemoryBanks(d),
        checkHandoffStore(d),
        checkSessionKernelReconcile(d),
        checkSavedAllows(d),
        checkWorkspaceFolderTrust(d),
        checkHzEventCoverage(d),
        checkStateDurability(d),
        checkEffectReconcileProbe(d),
        checkEffectPostimageReplay(d),
        checkReceiptIssuerAttestation(d),
        checkR172StrictMode(d),
        checkTerminalRunCapability(d),
        checkTerminalStateProbe(d),
        checkSpeculativeExecution(d),
      ],
    ],
    ["git", () => [checkGit(d), checkWorktreePool(d), checkBestOfN(d)]],
    ["repo", () => checkRepoLicense()],
    [
      "sandbox",
      () => [
        checkSandboxExec(d),
        checkKernelShellExec(d),
        checkLandlockHost(d),
        checkSandboxPlatformHonesty(d),
        checkEffectHostKernel(d),
      ],
    ],
    [
      "egress",
      () => [
        checkWebSearch(d),
        checkShellEgressHonesty(d),
        checkEgressNetnsPartial(d),
        checkEgressNetnsCapability(d),
        checkEgressNetnsRoute(d),
        checkEgressNetnsProxyReach(d),
        checkEgressNetnsVeth(d),
        checkEgressNetnsVethRouted(d),
        checkEgressNetnsSpawnVethRouted(d),
        checkEgressNetnsSpawnWrapped(d),
        checkEgressNetnsSpawnWrappedExecCreate(d),
        checkEgressNetnsSpawnProductDefault(d),
        checkSandboxExecVethJoin(d),
        checkSandboxExecVethCreate(d),
        checkEgressTlsMitm(d),
        checkEgressProxyEnv(d),
        checkOuterEgressFirewall(d),
      ],
    ],
    ["terminal", () => [...checkTerminal(d), checkTuiScreen(d)]],
  ];
  const out: DoctorCheck[] = [];
  for (const [name, fn] of groups) {
    try {
      const r = fn();
      out.push(...(Array.isArray(r) ? r : [r]));
    } catch (err) {
      out.push(fail(`${name}.error`, name, `the check itself failed: ${err instanceof Error ? err.message : String(err)}`, "re-run with a clean environment; if it persists, report it"));
    }
  }
  return out;
}

export function doctorExitCode(checks: readonly DoctorCheck[]): number {
  return checks.some((c) => c.status === "fail") ? 1 : 0;
}

const TAGS: Record<DoctorStatus, string> = { ok: "OK  ", warn: "WARN", fail: "FAIL" };

/** The human table: one line per check, a `fix:` line under every WARN and FAIL, then a summary. */
export function renderDoctor(checks: readonly DoctorCheck[]): string {
  const width = Math.max(...checks.map((c) => c.label.length), 0);
  const lines: string[] = ["hzcode doctor", ""];
  for (const c of checks) {
    lines.push(`[${TAGS[c.status]}] ${c.label.padEnd(width)}  ${c.detail}`);
    if (c.status !== "ok" && c.hint !== undefined) lines.push(`       ${" ".repeat(width)}  fix: ${c.hint}`);
  }
  const n = (s: DoctorStatus): number => checks.filter((c) => c.status === s).length;
  lines.push("", `${n("ok")} ok, ${n("warn")} warning(s), ${n("fail")} failure(s)`);
  return lines.join("\n");
}

/**
 * H-7/ruling 529 (repo-wide sweep): the status counts `doctor` publishes are
 * numeric statistics, so each carries a contract on the machine-readable
 * surface. The human table (`renderDoctor`) stays byte-identical; this is a
 * parallel surface, per the 505/510/519 precedent. The population is the check
 * list actually run; there is no prior run to anchor against, and nothing is
 * excluded — a FAIL is a result too, not a discarded row.
 */
export function doctorPublication(
  checks: readonly DoctorCheck[],
  workspace?: string,
  home?: string,
): string[] {
  const n = (s: DoctorStatus): number => checks.filter((c) => c.status === s).length;
  const anchor = "none — first doctor run (no prior report of this workspace to compare against)";
  const population = `the ${checks.length} doctor check(s) executed in this run`;
  const excludes = "none — every check is counted; OK/WARN/FAIL are all reported, nothing discarded";
  const blocks = [
    metricContract({ metric: "doctor checks ok", anchor, population, excludes, value: n("ok") }),
    metricContract({ metric: "doctor checks warning", anchor, population, excludes, value: n("warn") }),
    metricContract({ metric: "doctor checks failure", anchor, population, excludes, value: n("fail") }),
  ];
  if (workspace !== undefined && workspace !== "") {
    blocks.push(...savedAllowsPublication(workspace));
    blocks.push(...memoryBanksPublication(workspace, home));
    blocks.push(...memoryTopicsPublication(workspace));
    blocks.push(...handoffStorePublication(workspace));
  }
  return blocks;
}

/** The machine form, suitable for attaching to a support ticket. */
export function renderDoctorJson(
  checks: readonly DoctorCheck[],
  workspace?: string,
  home?: string,
): string {
  const n = (s: DoctorStatus): number => checks.filter((c) => c.status === s).length;
  // Additive `published` (H-7): the existing keys are unchanged so consumers
  // that read `summary` / `checks` stay backward compatible.
  return JSON.stringify(
    {
      ok: doctorExitCode(checks) === 0,
      summary: { ok: n("ok"), warn: n("warn"), fail: n("fail") },
      checks,
      published: doctorPublication(checks, workspace, home),
    },
    null,
    2,
  );
}

/** Suggested exports for `hzcode doctor --fix <checkId>` — read-only, never mutates env files (ruling **299**). */
export function doctorFixSuggestion(
  checkId: string,
  env: Record<string, string | undefined> = process.env,
): string[] | undefined {
  if (checkId === "effect.host") return effectHostDoctorFixLines(env);
  if (checkId === "effect.postimage.replay") return postimageReplayDoctorFixLines(env);
  if (checkId === "egress.netns.spawn.product") return sandboxNetnsProductSpawnDoctorFixLines(env);
  if (checkId === "guard.g1.wire") return guardG1WireDoctorFixLines(env);
  if (checkId === "guard.human.principal") return humanApprovalPrincipalDoctorFixLines(env);
  if (checkId === "tools.web_search") return [...WEB_SEARCH_DOCTOR_FIX_LINES];
  if (checkId === "provider.vision") return [...VISION_DOCTOR_FIX_LINES];
  if (checkId === "runtime.speculation") return [...SPECULATION_DOCTOR_FIX_LINES];
  return undefined;
}
