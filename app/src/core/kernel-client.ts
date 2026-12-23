/**
 * kernel-client.ts — KernelClient: NDJSON stdio/socket client for the Rust
 * trust kernel with transparent fallback to LocalKernel.
 */

import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { Writable } from "node:stream";
import type {
  EventEnvelope,
  EventSeed,
  GuardAction,
  GuardDecision,
  GuardKind,
  PolicyScope,
  KernelMethod,
  KernelMode,
  KernelRequestMap,
  Lease,
  PolicyRule,
  Receipt,
  ReceiptInput,
} from "../contracts";
import { HUMAN_APPROVAL_PRINCIPAL } from "../contracts";
import { sha256Hex } from "./canon";
import {
  observeCapturedShellStreamDigest,
  observeKernelApplyPatchMultiOpResultDigest,
  observeKernelFsMutationResultDigest,
  shellExecResultDigestStable,
} from "./effect-evidence";
import { deleteFileInSandbox } from "./effect-host-atomic-delete";
import { renameFileInSandbox } from "./effect-host-atomic-rename";
import {
  writeBytesAtomicInSandbox,
  type PathIdentity,
} from "./effect-host-atomic-write";
import { renderKernelFsEditReplacement, resolveKernelFsEditOldString } from "./effect-host-edit-repair";
import { withEffectR170BunMutationFenceSyncForStateFile } from "./effect-r170-bun-mutation-fence";
import { applyGuardG1Wire } from "./guard-g1-wire";
import { assertHumanCryptoSigForMint } from "./human-approval-principal-honesty";
import { assertHumanApprovalPathAttestationForMint } from "./human-approval-principal-strict";
import { assertSupervisorBinarySeal } from "./kernel-binary-seal";
import { assessPostimageObservation, observePostimageDigest } from "./receipt-postimage";
import { LocalKernel, type ReconcileBarrierStatus } from "./kernel-local";
import { verifyKernelPin, type KernelPinResult } from "./kernel-pin";
import { DEFAULT_TIMEOUT_MS, protectedPathRefusal, resolvedInside, type LeaseMintOpts } from "./kernel-policy";
import { errorMessage, rereadCapturedStream, safeUnlink } from "./kernel-receipts";
import {
  clearKernelControlSecret,
  connectKernelSocket,
  kernelDetachLooksLive,
  readKernelControlSecret,
  readKernelSupervisorEpoch,
  resolveLiveSocketPath,
  waitForKernelSocket,
  writeKernelControlSecret,
} from "./kernel-socket";
import { kernelStateDir } from "./paths";

function kernelBinOverride(env: Record<string, string | undefined>): string {
  return typeof env.HZ_KERNEL_BIN === "string" ? env.HZ_KERNEL_BIN.trim() : "";
}

const KERNEL_ENV_STRIP_EXACT = new Set([
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "NPM_TOKEN",
  "DOCKER_AUTH_CONFIG",
  "HF_TOKEN",
  "SLACK_TOKEN",
  "STRIPE_SECRET",
  "STRIPE_API_KEY",
  "DATABASE_URL",
  "PGPASSWORD",
  "SSH_AUTH_SOCK",
  "GOOGLE_APPLICATION_CREDENTIALS",
]);

const KERNEL_ENV_STRIP_PREFIXES = [
  "OPENAI_",
  "ANTHROPIC_",
  "GEMINI_",
  "NVIDIA_",
  "OPENROUTER_",
  "AZURE_OPENAI_",
  "DEEPSEEK_",
  "XAI_",
  "GROQ_",
];

const KERNEL_ENV_STRIP_SUFFIXES = ["_API_KEY", "_SECRET_KEY", "_ACCESS_TOKEN"];

function isStrippedKernelEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (KERNEL_ENV_STRIP_EXACT.has(upper)) return true;
  if (KERNEL_ENV_STRIP_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true;
  if (KERNEL_ENV_STRIP_SUFFIXES.some((suffix) => upper.endsWith(suffix))) return true;
  return false;
}

/**
 * A-32: Build a filtered spawn environment for the Rust kernel sidecar.
 * Strips ambient provider credentials while preserving OS/runtime variables
 * (PATH, SYSTEMROOT, COMSPEC, WINDIR, PATHEXT, TEMP, TMP, HOME, USERPROFILE,
 * APPDATA, LOCALAPPDATA, XDG_*, LANG, LC_*, TERM, HZ_*, HORIZON_*, RUST_*,
 * BUN_*, CARGO_*, etc.).
 */
export function buildKernelSpawnEnv(
  baseEnv: Record<string, string | undefined>,
  workspace: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (isStrippedKernelEnvKey(key)) continue;
    out[key] = value;
  }
  out.HZ_KERNEL_WORKSPACE_ROOT = workspace;
  return out;
}

/**
 * H-29 / ruling 626: resolve the optional Unix socket path for durable kernel
 * serve. Explicit `HZ_KERNEL_SOCKET` wins; `HZ_KERNEL_DETACH=1` defaults to
 * `<stateDir>/hzk.sock`. Empty / unset → stdio-only (legacy product path).
 */
export function resolveKernelSocketPath(
  env: Record<string, string | undefined>,
  stateDir: string,
  platform: string = process.platform,
): string | undefined {
  // Native Windows has no Unix socket serve / SO_PEERCRED peer gate (ruling **696**).
  if (platform === "win32") return undefined;
  const explicit = typeof env.HZ_KERNEL_SOCKET === "string" ? env.HZ_KERNEL_SOCKET.trim() : "";
  if (explicit !== "") return explicit;
  const detach = typeof env.HZ_KERNEL_DETACH === "string" ? env.HZ_KERNEL_DETACH.trim() : "";
  if (detach === "1" || /^true$/i.test(detach)) {
    return path.join(stateDir, "hzk.sock");
  }
  return undefined;
}

/* ------------------------------ LocalKernel ------------------------------ */

/**
 * The in-process kernel: same contract, same files, no sandbox. It is the
 * fallback path, and it is what keeps the product usable on a machine where the
 * Rust binary has not been built yet.
 */
/** Result of querying the R170 cross-process reconcile barrier (`reconcile.gate`). */


export interface KernelClientOptions {
  workspace: string;
  stateDir?: string;
  timeoutMs?: number;
  /** Grace window (ms) to confirm child termination after SIGKILL (default 200). */
  killGraceMs?: number;
  /** When true (or HZ_REQUIRE_BINARY_SEAL === "1"), missing detach binary/epoch seals fail closed. */
  requireBinarySeal?: boolean;
  /** Called once whenever the client switches transport (start, fallback). */
  onModeChange?: (mode: KernelMode, reason: string) => void;
  /**
   * Environment snapshot for `HZ_KERNEL_BIN` and the pin variables (tests).
   * Defaults to process.env. Pinning is deliberately separate from the spawn
   * environment so a caller cannot accidentally verify one file and run another.
   */
  pinEnv?: Record<string, string | undefined>;
  /** Explicit pin manifest (tests); defaults to `<repo>/kernel/kernel.sha256`. */
  pinManifestPath?: string;
}

/**
 * Where the kernel binary lives: HZ_KERNEL_BIN when it is set, then the release
 * and debug builds of this repository's kernel crate.
 *
 * An explicit HZ_KERNEL_BIN is authoritative: a path that does not exist means
 * "no kernel", not "run some other binary instead". Silently starting a
 * different build than the one an operator pointed at would hide a
 * misconfiguration inside the trust boundary.
 */
function isBunRuntimeExecPath(execPath: string = process.execPath): boolean {
  const base = path.basename(execPath).toLowerCase();
  return base === "bun" || base === "bun.exe";
}

function hardenWindowsOwnerOnlyFile(filePath: string): void {
  if (process.platform !== "win32") return;
  const user = process.env.USERNAME || os.userInfo().username;
  if (!user) {
    throw new Error(`hardenWindowsOwnerOnlyFile: unable to resolve Windows user for ${filePath}`);
  }
  const principal = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${user}` : user;
  const res = spawnSync("icacls", [filePath, "/inheritance:r", "/grant:r", `${principal}:(F)`], {
    stdio: "pipe",
    windowsHide: true,
  });
  if (res.error) {
    throw new Error(`hardenWindowsOwnerOnlyFile: icacls failed for ${filePath}: ${res.error.message}`);
  }
  if (res.status !== 0) {
    const detail = res.stderr?.toString("utf8").trim() || res.stdout?.toString("utf8").trim() || "";
    throw new Error(
      `hardenWindowsOwnerOnlyFile: icacls exited with status ${res.status} for ${filePath}${detail ? `: ${detail}` : ""}`,
    );
  }
}

async function writeWindowsControlPipeSecret(
  pipePath: string,
  secret: string,
  child: ChildProcessWithoutNullStreams,
  timeoutMs: number,
  getSpawnErr?: () => Error | undefined,
): Promise<void> {
  const deadline = Date.now() + Math.max(500, Math.min(timeoutMs, 5_000));
  const payload = Buffer.from(`${secret}\n`, "utf8");
  let lastErr: unknown;
  while (Date.now() < deadline) {
    const earlySpawnErr = getSpawnErr?.();
    if (earlySpawnErr) {
      throw earlySpawnErr;
    }
    if (child.exitCode !== null || child.killed) {
      throw new Error("kernel exited before accepting --control-pipe-serve secret");
    }
    let fd: number | undefined;
    try {
      fd = openSync(pipePath, "w");
      writeSync(fd, payload);
      // Keep the pipe handle open briefly so the server's ConnectNamedPipe / ReadFile
      // drains the secret before EOF is signaled by closeSync.
      await new Promise((resolve) => setTimeout(resolve, 20));
      closeSync(fd);
      fd = undefined;
      return;
    } catch (err) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          /* ignore */
        }
      }
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "EBUSY" && code !== "EAGAIN") {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error("timed out connecting to kernel --control-pipe-serve");
}

export function resolveKernelBinary(env: Record<string, string | undefined> = process.env): string | undefined {
  const override = kernelBinOverride(env);
  if (override !== "") return existsSync(override) ? override : undefined;
  const repoRoot = path.resolve(((import.meta as { dir?: string }).dir ?? path.dirname(fileURLToPath(import.meta.url))), "../../..");
  const suffix = process.platform === "win32" ? ".exe" : "";
  const candidates = [...kernelBinaryCandidates(repoRoot, process.platform)];
  if (!isBunRuntimeExecPath()) {
    candidates.push(path.join(path.dirname(process.execPath), `hz-kernel${suffix}`));
  }
  return candidates.find((candidate) => existsSync(candidate));
}

/**
 * Candidate kernel binaries for a repo root and platform, release before debug.
 * Windows builds carry `.exe`; looking only for the bare name meant the product
 * never found its kernel there and silently ran untrusted/read-only.
 */
export function kernelBinaryCandidates(repoRoot: string, platform: string): string[] {
  const suffix = platform === "win32" ? ".exe" : "";
  return [
    path.join(repoRoot, "kernel", "target", "release", `hz-kernel${suffix}`),
    path.join(repoRoot, "kernel", "target", "debug", `hz-kernel${suffix}`),
  ];
}

/** Companion binary for `HZ_SANDBOX_EXEC=1` child wrapping (docs/33 §5.3). */
export function resolveSandboxExecBinary(
  env: Record<string, string | undefined> = process.env,
  platform: string = process.platform,
): string | undefined {
  const override = typeof env.HZ_SANDBOX_EXEC_BIN === "string" ? env.HZ_SANDBOX_EXEC_BIN.trim() : "";
  if (override !== "") return existsSync(override) ? override : undefined;
  const suffix = platform === "win32" ? ".exe" : "";
  const repoRoot = path.resolve(((import.meta as { dir?: string }).dir ?? path.dirname(fileURLToPath(import.meta.url))), "../../..");
  const candidates = [
    path.join(repoRoot, "kernel", "target", "release", `hz-sandbox-exec${suffix}`),
    path.join(repoRoot, "kernel", "target", "debug", `hz-sandbox-exec${suffix}`),
  ];
  if (!isBunRuntimeExecPath()) {
    candidates.push(path.join(path.dirname(process.execPath), `hz-sandbox-exec${suffix}`));
  }
  return candidates.find((candidate) => existsSync(candidate));
}

/**
 * A structured refusal from the kernel: the request reached it and it answered
 * with an error. Such a call must never be routed around: the kernel said no,
 * and a local retry would be the client overruling its own authority. Transport
 * and lifecycle failures (exit, timeout, malformed output) stay plain Error and
 * are the only ones that trigger the fallback.
 */
/** A security-significant kernel decision. Never fall back to Bun after this. */
export class KernelRefusal extends Error {
  /** A-13: Explicit child termination outcome tag when a refusal follows a kill. */
  outcome?: KernelKillOutcome;
  killConfirmed?: boolean;
}

export type KernelKillOutcome = "CONFIRMED" | "UNKNOWN";

export interface KernelKillResult {
  confirmed: boolean;
  outcome: KernelKillOutcome;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
  cleanup?: () => void;
}

/**
 * The kernel facade the runtime codes against. Everything below is expressed in
 * contracts.ts request/response shapes, so the local and the Rust kernel are
 * interchangeable from the caller's point of view.
 */
export class KernelClient {
  readonly workspace: string;
  readonly stateDir: string;
  private readonly timeoutMs: number;
  private readonly killGraceMs: number;
  private readonly requireBinarySeal?: boolean;
  private readonly onModeChange?: (mode: KernelMode, reason: string) => void;
  private readonly local: LocalKernel;
  private readonly pinEnv: Record<string, string | undefined>;
  private readonly pinManifestPath?: string;
  private child?: ChildProcessWithoutNullStreams;
  /** H-29 / 628: durable Unix NDJSON transport (optional; preferred when set). */
  private socket?: net.Socket;
  /** When true, close/disconnect must not SIGKILL the kernel (orphan survive). */
  private detachSurvive = false;
  private static readonly MAX_TIMED_OUT_IDS = 256;
  private readonly pending = new Map<string | number, PendingCall>();
  private readonly timedOutIds = new Set<string | number>();
  private writeChain: Promise<void> = Promise.resolve();
  private stdoutBuffer = "";
  private nextId = 1;
  private closed = false;
  private modeValue: KernelMode = "untrusted";
  /** Once a trusted kernel is lost, its pending effect outcome is unknowable.
   * The same KernelClient must never resume local mutations as a substitute. */
  private everTrusted = false;
  private lostTrustedKernel = false;
  /** A-13: Whether the most recent child termination was confirmed within the grace window. */
  private lastKillConfirmedValue = true;
  private killInFlight?: Promise<KernelKillResult>;
  private binaryPath?: string;
  /** The last pin decision for this client (undefined until startBinary). */
  private pinResultValue?: KernelPinResult;
  /** Launch-only parent control credential; NEVER stored in process.env/argv. */
  #controlSecret?: string;
  private reason = "local fallback";
  private startPromise?: Promise<KernelMode>;
  /** Windows launch credential file, cleaned on every exit path (ruling 908/915). */
  private windowsLaunchControlFile?: string;
  /** Windows one-shot control named-pipe server, closed after first delivery or teardown. */
  private windowsControlServer?: net.Server;
  private exitHook?: () => void;
  private readonly diagnostics: string[] = [];
  /**
   * H9: full OwnerLog + receipt + archive verification is O(n). Running it
   * before every mutation makes a long session quadratic. Verify fully at
   * most once per window, and use the cheaper unresolved-only status for the
   * mutations in between; effect.execute/receipt issuance still perform their
   * own full owner checks under the kernel lock.
   */
  private lastOwnerVerifyAt = 0;
  private readonly ownerVerifyIntervalMs = 30_000;

  constructor(opts: KernelClientOptions) {
    this.workspace = opts.workspace;
    // Canonical `<workspace>/.hz/state/kernel`, or the legacy
    // `<workspace>/.hzcode/kernel` in place (paths.ts owns the rule).
    this.stateDir = opts.stateDir ?? kernelStateDir(opts.workspace);
    this.timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
    this.killGraceMs =
      opts.killGraceMs !== undefined && Number.isFinite(opts.killGraceMs) && opts.killGraceMs >= 0
        ? Math.floor(opts.killGraceMs)
        : 200;
    this.requireBinarySeal = opts.requireBinarySeal;
    this.onModeChange = opts.onModeChange;
    this.pinEnv = opts.pinEnv ?? process.env;
    this.pinManifestPath = opts.pinManifestPath;
    this.local = new LocalKernel({ stateDir: this.stateDir });
  }

  /** A-13: Whether the most recent child termination was confirmed within the grace window. */
  get lastKillConfirmed(): boolean {
    return this.lastKillConfirmedValue;
  }

  /** A-13: Explicit termination outcome tag for the most recent child kill. */
  get lastKillOutcome(): KernelKillOutcome {
    return this.lastKillConfirmedValue ? "CONFIRMED" : "UNKNOWN";
  }

  get mode(): KernelMode {
    return this.modeValue;
  }

  /** Why the fallback is in use ("trusted" when the Rust kernel answered). */
  get modeReason(): string {
    return this.reason;
  }

  get binary(): string | undefined {
    return this.binaryPath;
  }

  /** The start-time pin decision (sha256, mode, manifest), when a start ran. */
  get pin(): KernelPinResult | undefined {
    return this.pinResultValue;
  }

  /** Start the Rust kernel when possible; resolve with the resulting mode. */
  async start(): Promise<KernelMode> {
    if (!this.startPromise) this.startPromise = this.startBinary();
    return this.startPromise;
  }

  private setMode(mode: KernelMode, reason: string): void {
    if (mode === "trusted") this.everTrusted = true;
    if (mode === "untrusted" && this.everTrusted) this.lostTrustedKernel = true;
    if (this.modeValue === mode && this.reason === reason) return;
    this.modeValue = mode;
    this.reason = reason;
    try {
      this.onModeChange?.(mode, reason);
    } catch {
      /* a listener error must not break the kernel client */
    }
  }

  private async startBinary(): Promise<KernelMode> {
    const binary = resolveKernelBinary(this.pinEnv);
    if (!binary) {
      const requested = kernelBinOverride(this.pinEnv);
      this.setMode(
        "untrusted",
        requested !== ""
          ? `HZ_KERNEL_BIN ${requested} is not a file — using the local fallback`
          : "kernel binary not found — using the local fallback",
      );
      return this.modeValue;
    }

    // Existence is not authenticity. Hash the exact file this client is about
    // to spawn and compare it with the configured pin BEFORE creating the
    // child: a mismatch must never run, and it must never send us looking for
    // a different build (release vs debug) to launch instead.
    const pin = verifyKernelPin({ binary, env: this.pinEnv, manifestPath: this.pinManifestPath });
    this.pinResultValue = pin;
    if (!pin.ok) {
      this.setMode(
        "untrusted",
        `kernel binary ${binary} refused by the pin check (${pin.reason}) — not started; ` +
          "no other kernel binary will be tried; start failed; using the local fallback",
      );
      return this.modeValue;
    }
    if (pin.status === "unverified") {
      this.setMode(
        "untrusted",
        `kernel binary ${binary} is unpinned under HZ_KERNEL_PIN=auto (${pin.reason}) — ` +
          "refusing to assert trusted mode without a verified digest; pin via HZ_KERNEL_SHA256 / kernel/kernel.sha256 " +
          "or set HZ_KERNEL_PIN=off for explicit unpinned local dev; using the local fallback",
      );
      return this.modeValue;
    }

    try {
      // H-29 / 626–628: optional durable Unix listener.
      const socketPath = resolveKernelSocketPath(process.env, this.stateDir);
      this.detachSurvive = Boolean(socketPath);

      // Reattach to a surviving orphan before spawning a second kernel.
      if (socketPath && kernelDetachLooksLive(this.stateDir, socketPath)) {
        const livePath = resolveLiveSocketPath(this.stateDir, socketPath) ?? socketPath;
        try {
          await this.attachSocket(livePath);
          const pong = await this.callRemote<"ping">("ping", {}, this.timeoutMs);
          this.binaryPath = binary;
          // H-30 / 634: on-disk epoch must match live ping (restarted kernel advances).
          this.assertSupervisorEpoch(pong?.supervisorEpoch);
          // H-30 / 710 / A-33: hzk.binary + ping.supervisorBinarySha256 must match client digest.
          assertSupervisorBinarySeal(
            this.stateDir,
            pin.actual,
            typeof pong?.supervisorBinarySha256 === "string" ? pong.supervisorBinarySha256 : undefined,
            { requireSeal: this.binarySealRequired(), env: this.pinEnv },
          );
          // Ruling 632 / A-34: recover sealed control secret for remint after detach.
          // Refuse trusted reattach without a valid hzk.control seal.
          const recovered = readKernelControlSecret(this.stateDir);
          if (recovered === undefined) {
            throw new Error(
              "HZ_PRECONDITION_FAILED: refusing trusted reattach without hzk.control seal",
            );
          }
          this.#controlSecret = recovered;
          const epochNote =
            typeof pong?.supervisorEpoch === "number"
              ? ` epoch=${pong.supervisorEpoch}`
              : "";
          this.setMode(
            "trusted",
            `kernel ${pong?.version ?? "unknown"} reattached via ${livePath} ` +
              `(H-29 detach; control remint restored from hzk.control${epochNote})`,
          );
          return this.modeValue;
        } catch (reattachErr) {
          this.capture(`socket reattach failed: ${errorMessage(reattachErr)}`);
          await this.disconnectTransport({ killOrphan: false });
        }
      }

      // The only controlling parent knows this key. A raw NDJSON caller can
      // invoke guard.check, but cannot mint a lease/grant or amend the
      // allowlist without proving control of this launch-private pipe.
      // The key is NOT passed in argv/environment or serialized in a result.
      const controlSecret = randomBytes(32).toString("hex");
      // Windows has no inherited fd 3 for a Node/Bun child. Prefer the
      // kernel-owned named pipe (`--control-pipe-serve` + `--control-parent-pid`,
      // enforced in Rust `control_auth.rs` with `FILE_FLAG_FIRST_PIPE_INSTANCE |
      // PIPE_REJECT_REMOTE_CLIENTS` + `GetNamedPipeClientProcessId`) and write
      // the secret via `node:fs` (avoiding Bun's `net.Socket` named-pipe client
      // panic). If that fails (e.g. legacy kernel binary), fall back to a
      // one-shot control file hardened with owner-only `icacls` permissions.
      const windowsControl = process.platform === "win32";
      let launchControlFile: string | undefined;
      const controlPipeServeName = windowsControl
        ? `\\\\.\\pipe\\hz-kctl-${process.pid}-${randomUUID()}`
        : undefined;
      const spawnEnv = buildKernelSpawnEnv(process.env, this.workspace);
      const spawnKernel = (args: string[]): ChildProcessWithoutNullStreams =>
        spawn(binary, args, {
          cwd: this.workspace,
          stdio: windowsControl ? ["pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe", "pipe"],
          env: spawnEnv,
        });

      const initialArgs = windowsControl
        ? [
            "--state-dir",
            this.stateDir,
            "--control-pipe-serve",
            controlPipeServeName as string,
            "--control-parent-pid",
            String(process.pid),
          ]
        : ["--state-dir", this.stateDir, "--control-fd", "3"];
      if (socketPath) initialArgs.push("--socket", socketPath);

      let child = spawnKernel(initialArgs);
      if (windowsControl) {
        let spawnErr: Error | undefined;
        const onEarlyError = (err: Error): void => {
          spawnErr = err;
        };
        child.once("error", onEarlyError);
        try {
          if (spawnErr) throw spawnErr;
          await writeWindowsControlPipeSecret(
            controlPipeServeName as string,
            controlSecret,
            child,
            this.timeoutMs,
            () => spawnErr,
          );
          child.off("error", onEarlyError);
        } catch (pipeErr) {
          child.off("error", onEarlyError);
          try {
            child.kill();
          } catch {
            /* already exited */
          }
          this.capture(
            `--control-pipe-serve unavailable (${errorMessage(pipeErr)}); falling back to owner-only control file`,
          );
          mkdirSync(this.stateDir, { recursive: true });
          launchControlFile = path.join(
            this.stateDir,
            `hzk.launch.${process.pid}.${randomUUID()}.control`,
          );
          // P0-3/1070: Bun R170 fence around one-shot Windows launch control seal.
          // Create empty file and enforce owner-only ACLs BEFORE writing the secret.
          withEffectR170BunMutationFenceSyncForStateFile(launchControlFile, () => {
            writeFileSync(launchControlFile!, "", { mode: 0o600 });
          });
          try {
            hardenWindowsOwnerOnlyFile(launchControlFile);
          } catch (aclErr) {
            safeUnlink(launchControlFile);
            throw aclErr;
          }
          withEffectR170BunMutationFenceSyncForStateFile(launchControlFile, () => {
            writeFileSync(launchControlFile!, `${controlSecret}\n`, { mode: 0o600 });
          });
          this.windowsLaunchControlFile = launchControlFile;
          const fallbackArgs = ["--state-dir", this.stateDir, "--control-file", launchControlFile];
          if (socketPath) fallbackArgs.push("--socket", socketPath);
          child = spawnKernel(fallbackArgs);
        }
      }
      this.child = child;
      // Bun emits child "error" asynchronously for EACCES/ENOEXEC after
      // spawn() returned. Attach the listener BEFORE touching child.stdio[3]:
      // failed spawns have null streams, and would otherwise raise an
      // unhandled error even though startBinary's try/catch ran.
      child.on("error", (err: Error) => {
        if (this.child === child) this.fallBack(`kernel process error: ${err.message}`);
      });
      const controlPipe = windowsControl ? null : (child.stdio[3] as Writable | null);
      if (!child.stdin || !child.stdout || !child.stderr ||
          (!windowsControl && (!controlPipe || typeof controlPipe.end !== "function"))) {
        if (launchControlFile !== undefined) safeUnlink(launchControlFile);
        this.closeWindowsControlServer();
        throw new Error("private kernel control channel unavailable");
      }
      this.#controlSecret = controlSecret;
      // H-29 / 632: seal control secret for detach reattach (mode 0600).
      if (this.detachSurvive) {
        try {
          writeKernelControlSecret(this.stateDir, controlSecret);
        } catch (sealErr) {
          this.capture(`detach control seal failed: ${errorMessage(sealErr)}`);
        }
      } else {
        clearKernelControlSecret(this.stateDir);
      }
      // A failed/old child can close fd 3 before the parent writes. Absorb
      // EPIPE as a kernel-start failure, not an unhandled process exception.
      if (controlPipe !== null) {
        controlPipe.on("error", (error: Error) =>
          this.capture(`private kernel control pipe: ${error.message}`),
        );
      }
      this.wire(child);
      if (controlPipe !== null) controlPipe.end(`${controlSecret}\n`);

      // Prefer socket RPC once the durable listener is up (stdio stays as
      // fallback drain on the kernel side).
      if (socketPath) {
        const ready = await waitForKernelSocket(socketPath, this.timeoutMs);
        if (ready) {
          try {
            await this.attachSocket(socketPath);
          } catch (sockErr) {
            this.capture(`socket attach after spawn failed (stdio still live): ${errorMessage(sockErr)}`);
          }
        }
      }

      const pong = await this.callRemote<"ping">("ping", {}, this.timeoutMs);
      this.binaryPath = binary;
      if (this.detachSurvive) {
        this.assertSupervisorEpoch(pong?.supervisorEpoch);
        assertSupervisorBinarySeal(
          this.stateDir,
          pin.actual,
          typeof pong?.supervisorBinarySha256 === "string" ? pong.supervisorBinarySha256 : undefined,
          { requireSeal: this.binarySealRequired(), env: this.pinEnv },
        );
      }
      const via = this.socket ? `, socket ${socketPath}` : "";
      const epochNote =
        typeof pong?.supervisorEpoch === "number" ? `, epoch ${pong.supervisorEpoch}` : "";
      this.setMode(
        "trusted",
        `kernel ${pong?.version ?? "unknown"} (${binary}${pin.status === "verified" ? ", sha256 verified" : ", sha256 unpinned (HZ_KERNEL_PIN=off)"}${via}${epochNote})`,
      );
      return this.modeValue;
    } catch (err) {
      this.capture(`start failed: ${errorMessage(err)}`);
      // Failed starts must never leave a half-bound orphan listener, nor a
      // one-shot Windows launch credential on disk.
      this.closeWindowsControlServer();
      if (this.windowsLaunchControlFile !== undefined) {
        safeUnlink(this.windowsLaunchControlFile);
        this.windowsLaunchControlFile = undefined;
      }
      await this.disconnectTransport({ killOrphan: true });
      this.setMode("untrusted", `kernel start failed (${errorMessage(err)}) — using the local fallback`);
      return this.modeValue;
    }
  }

  /** A-33: Whether missing detach binary/epoch seals must fail closed. */
  private binarySealRequired(): boolean {
    if (this.requireBinarySeal === true) return true;
    if (this.requireBinarySeal === false) return false;
    return this.pinEnv.HZ_REQUIRE_BINARY_SEAL === "1";
  }

  /**
   * H-30 / 634 / A-33: require `ping.supervisorEpoch` to match on-disk `hzk.epoch`
   * after detach serve. Mismatch means a restarted / foreign kernel.
   * When `requireSeal` (or `HZ_REQUIRE_BINARY_SEAL === "1"`) is set, missing both
   * on-disk epoch and `ping.supervisorEpoch` fails closed instead of returning silently.
   */
  private assertSupervisorEpoch(pingEpoch: number | undefined, requireSeal?: boolean): void {
    const disk = readKernelSupervisorEpoch(this.stateDir);
    const strict = requireSeal ?? this.binarySealRequired();
    if (disk === undefined && pingEpoch === undefined) {
      if (strict) {
        throw new Error(
          "HZ_PRECONDITION_FAILED: supervisor epoch seal required but both hzk.epoch and ping.supervisorEpoch are absent",
        );
      }
      return;
    }
    if (disk === undefined || pingEpoch === undefined || disk !== pingEpoch) {
      throw new Error(
        `HZ_PRECONDITION_FAILED: supervisor epoch mismatch (disk=${disk ?? "none"} ping=${pingEpoch ?? "none"})`,
      );
    }
  }

  /** Wire an NDJSON Unix socket as the preferred RPC transport. */
  private async attachSocket(socketPath: string): Promise<void> {
    const socket = await connectKernelSocket(socketPath);
    if (this.socket) {
      try {
        this.socket.destroy();
      } catch {
        /* already gone */
      }
    }
    this.socket = socket;
    socket.on("data", (chunk: string | Buffer) => this.onStdout(String(chunk)));
    socket.on("error", (err: Error) => {
      if (this.closed) return;
      this.fallBack(`kernel socket error: ${err.message}`);
    });
    socket.on("close", () => {
      if (this.closed || this.socket !== socket) return;
      // Stdio child may still be alive; only fall back when no child remains.
      if (!this.child) this.fallBack("kernel socket closed");
      else this.socket = undefined;
    });
  }

  private wire(child: ChildProcessWithoutNullStreams): void {
    // Absorb async EPIPE/write errors if the kernel dies mid-request.
    child.stdin.on("error", (err: Error) => this.capture(`kernel stdin error: ${err.message}`));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string | Buffer) => {
      // When socket RPC is primary, ignore stdio responses to avoid double-dispatch.
      if (this.socket) return;
      this.onStdout(String(chunk));
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string | Buffer) => this.capture(String(chunk)));
    // The spawn error handler was attached before validating the private
    // control pipe, so invalid executable errors never escape as unhandled.
    child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.closed) return;
      const how = signal ? `signal ${signal}` : `code ${code === null ? "null" : code}`;
      // Socket-only reattach has no child; detach orphans must not fall back
      // merely because we intentionally left the process alive.
      if (this.detachSurvive && this.socket) return;
      this.fallBack(`kernel exited unexpectedly (${how})`);
    });
    // H-29 / 628: detach mode leaves the kernel listening after parent exit.
    if (!this.detachSurvive) {
      this.exitHook = () => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      };
      process.once("exit", this.exitHook);
    }
  }

  private capture(text: string): void {
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed === "") continue;
      this.diagnostics.push(trimmed);
    }
    while (this.diagnostics.length > 40) this.diagnostics.shift();
  }

  /** Recent kernel stderr, kept for diagnostics only. */
  diagnosticsTail(): string[] {
    return this.diagnostics.slice();
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let index = this.stdoutBuffer.indexOf("\n");
    while (index >= 0) {
      const line = this.stdoutBuffer.slice(0, index).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(index + 1);
      if (line !== "") this.onLine(line);
      index = this.stdoutBuffer.indexOf("\n");
    }
  }

  private onLine(line: string): void {
    let message: { id?: unknown; result?: unknown; error?: { message?: unknown } };
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      // Not NDJSON. Most likely a banner on stdout; treat it as noise and let a
      // real protocol failure surface as a timeout.
      this.capture(`non-protocol output: ${line}`);
      return;
    }
    if (message === null || typeof message !== "object") return;
    const rawId = message.id;
    const id =
      typeof rawId === "number" && Number.isFinite(rawId) && rawId >= 0
        ? String(rawId)
        : typeof rawId === "string" && rawId.trim() !== ""
          ? rawId.trim()
          : undefined;
    if (id === undefined) return; // unsolicited line
    const numericId = typeof rawId === "number" ? rawId : Number.isFinite(Number(id)) ? Number(id) : undefined;
    const pendingKey: string | number = this.pending.has(id)
      ? id
      : numericId !== undefined && this.pending.has(numericId)
        ? numericId
        : id;
    const pending = this.pending.get(pendingKey);
    if (!pending) {
      const wasTimedOut =
        this.timedOutIds.delete(id) || (numericId !== undefined && this.timedOutIds.delete(numericId));
      if (wasTimedOut) {
        this.capture(`discarded late response for timed-out request id ${id}`);
        return;
      }
      this.fallBack(`kernel answered unknown request id ${id}`);
      return;
    }
    this.pending.delete(pendingKey);
    clearTimeout(pending.timer);
    pending.cleanup?.();
    if (message.error !== undefined && message.error !== null) {
      const text = typeof message.error.message === "string" ? message.error.message : JSON.stringify(message.error);
      pending.reject(new KernelRefusal(`kernel ${pending.method}: ${text}`));
      return;
    }
    pending.resolve(message.result);
  }

  private recordTimedOutId(idKey: string | number): void {
    this.timedOutIds.add(idKey);
    while (this.timedOutIds.size > KernelClient.MAX_TIMED_OUT_IDS) {
      const oldest = this.timedOutIds.values().next().value;
      if (oldest === undefined) break;
      this.timedOutIds.delete(oldest);
    }
  }

  /** A-13: Best-effort cancel notification before tearing down an aborted call. */
  private sendCancelNotification(id: number, method: string): Promise<void> {
    const socket = this.socket;
    const child = this.child;
    if (this.closed || (!socket && !child)) return Promise.resolve();
    const payload = JSON.stringify({ method: "cancel", params: { id, method } }) + "\n";
    const writePromise = this.writeChain.then(
      () =>
        new Promise<void>((done) => {
          try {
            if (this.closed) {
              done();
            } else if (socket && !socket.destroyed) {
              socket.write(payload, "utf8", () => done());
            } else if (child?.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
              child.stdin.write(payload, "utf8", () => done());
            } else {
              done();
            }
          } catch {
            done();
          }
        }),
      () => undefined,
    );
    this.writeChain = writePromise;
    return new Promise<void>((resolve) => {
      const cap = setTimeout(resolve, 50);
      cap.unref?.();
      writePromise.finally(() => {
        clearTimeout(cap);
        resolve();
      });
    });
  }

  private fallBack(reason: string): Promise<KernelKillResult> {
    if (this.closed) {
      return Promise.resolve({
        confirmed: this.lastKillConfirmedValue,
        outcome: this.lastKillConfirmedValue ? "CONFIRMED" : "UNKNOWN",
      });
    }
    // A child process that is dying during the handshake must release the pending
    // ping immediately, otherwise start-up would sit on the 5s timeout.
    if (!this.child && !this.socket && this.modeValue === "untrusted") {
      return (
        this.killInFlight ??
        Promise.resolve({
          confirmed: this.lastKillConfirmedValue,
          outcome: this.lastKillConfirmedValue ? "CONFIRMED" : "UNKNOWN",
        })
      );
    }
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const call of pending) {
      clearTimeout(call.timer);
      call.cleanup?.();
      call.reject(new Error(reason));
    }
    this.setMode("untrusted", reason);
    return this.killChild();
  }

  private closeWindowsControlServer(): void {
    const srv = this.windowsControlServer;
    this.windowsControlServer = undefined;
    if (srv) {
      try {
        srv.close();
      } catch {
        /* already closed */
      }
    }
  }

  private async disconnectTransport(opts: { killOrphan: boolean }): Promise<KernelKillResult> {
    this.closeWindowsControlServer();
    const socket = this.socket;
    this.socket = undefined;
    if (socket) {
      try {
        socket.end();
      } catch {
        /* already closed */
      }
      try {
        socket.destroy();
      } catch {
        /* already gone */
      }
    }
    const child = this.child;
    this.child = undefined;
    // H-29 / 632: keep sealed secret on detach; clear on kill so remint dies with orphan.
    if (opts.killOrphan || !this.detachSurvive) {
      clearKernelControlSecret(this.stateDir);
    } else if (this.#controlSecret) {
      try {
        writeKernelControlSecret(this.stateDir, this.#controlSecret);
      } catch {
        /* best-effort seal before memory drop */
      }
    }
    this.#controlSecret = undefined;
    this.stdoutBuffer = "";
    if (this.exitHook) {
      process.removeListener("exit", this.exitHook);
      this.exitHook = undefined;
    }
    if (!child) {
      return {
        confirmed: this.lastKillConfirmedValue,
        outcome: this.lastKillConfirmedValue ? "CONFIRMED" : "UNKNOWN",
      };
    }
    try {
      child.stdin.end();
    } catch {
      /* already closed */
    }
    // H-29 / 628: detachSurvive leaves the orphan listening unless explicitly killed.
    if (this.detachSurvive && !opts.killOrphan) {
      this.lastKillConfirmedValue = true;
      return { confirmed: true, outcome: "CONFIRMED" };
    }
    const isExited = (): boolean => child.exitCode !== null || child.signalCode !== null;
    const waitExit = (ms: number): Promise<void> =>
      new Promise<void>((resolve) => {
        if (isExited()) {
          resolve();
          return;
        }
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(t);
          child.removeListener?.("exit", finish);
          resolve();
        };
        const t = setTimeout(finish, ms);
        child.once?.("exit", finish);
      });
    try {
      child.kill("SIGTERM");
    } catch {
      /* already gone */
    }
    await waitExit(25);
    if (!isExited()) {
      const pid = child.pid;
      if (process.platform === "win32" && typeof pid === "number" && pid > 0) {
        try {
          spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], {
            stdio: "ignore",
            windowsHide: true,
            timeout: 2000,
          });
        } catch {
          /* fall through to direct kill */
        }
      } else if (process.platform !== "win32" && typeof pid === "number" && pid > 0) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          /* not a process group leader or already gone */
        }
      }
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      await waitExit(this.killGraceMs);
    }
    const confirmed = isExited();
    this.lastKillConfirmedValue = confirmed;
    if (!confirmed) {
      this.capture(
        `kernel child termination could not be confirmed within ${this.killGraceMs}ms grace window (UNKNOWN)`,
      );
    }
    return { confirmed, outcome: confirmed ? "CONFIRMED" : "UNKNOWN" };
  }

  private async killChild(): Promise<KernelKillResult> {
    // Fallback / error paths always tear down the process. Intentional detach
    // survival is only for `close()` when `detachSurvive` is set.
    if (this.killInFlight) return this.killInFlight;
    const run = this.disconnectTransport({ killOrphan: true }).finally(() => {
      if (this.killInFlight === run) this.killInFlight = undefined;
    });
    this.killInFlight = run;
    return run;
  }

  /** One request/response round trip against the Rust kernel. */
  private callRemote<M extends KernelMethod>(
    method: M,
    params: KernelRequestMap[M]["params"],
    timeoutMs: number = this.timeoutMs,
    signal?: AbortSignal,
  ): Promise<KernelRequestMap[M]["result"]> {
    return new Promise<KernelRequestMap[M]["result"]>((resolve, reject) => {
      if (signal?.aborted) {
        const reasonText =
          signal.reason instanceof Error
            ? signal.reason.message
            : typeof signal.reason === "string" && signal.reason.trim() !== ""
              ? signal.reason.trim()
              : "caller aborted";
        reject(new KernelRefusal(`kernel call ${method} aborted before dispatch (${reasonText})`));
        return;
      }
      const socket = this.socket;
      const child = this.child;
      if ((!socket && !child) || this.closed) {
        reject(new Error("kernel is not running"));
        return;
      }
      const id = this.nextId++;
      const idKey = String(id);
      const cleanup = () => {
        if (signal && onAbort) {
          signal.removeEventListener("abort", onAbort);
        }
      };
      const timer = setTimeout(() => {
        const call = this.pending.get(idKey);
        if (!call) return;
        this.pending.delete(idKey);
        call.cleanup?.();
        this.recordTimedOutId(idKey);
        call.reject(new Error(`kernel timeout after ${timeoutMs}ms (${method})`));
      }, timeoutMs);
      const onAbort = signal
        ? () => {
            const call = this.pending.get(idKey);
            if (!call) return;
            this.pending.delete(idKey);
            clearTimeout(call.timer);
            call.cleanup?.();
            this.recordTimedOutId(idKey);
            void (async () => {
              await this.sendCancelNotification(id, method);
              const killResult = await this.fallBack(`kernel call ${method} aborted by caller`);
              const reasonText =
                signal.reason instanceof Error
                  ? signal.reason.message
                  : typeof signal.reason === "string" && signal.reason.trim() !== ""
                    ? signal.reason.trim()
                    : "caller aborted";
              const tag = killResult.confirmed ? "CONFIRMED" : "UNKNOWN";
              const err = new KernelRefusal(
                `kernel call ${method} aborted (${reasonText}); outcome UNKNOWN [child_termination=${tag}]`,
              );
              err.outcome = killResult.outcome;
              err.killConfirmed = killResult.confirmed;
              call.reject(err);
            })();
          }
        : undefined;
      if (signal && onAbort) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.pending.set(idKey, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        method,
        cleanup,
      });
      const payload = JSON.stringify({ id, method, params: params ?? {} }) + "\n";
      // Writes are queued: never interleave two requests on the same transport.
      this.writeChain = this.writeChain.then(
        () =>
          new Promise<void>((done) => {
            try {
              // Ruling 1395: close() ends stdin/socket — queued writes after
              // close must no-op instead of emitting write-after-end errors.
              if (this.closed) {
                done();
              } else if (socket && !socket.destroyed) {
                socket.write(payload, "utf8", () => done());
              } else if (child?.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
                child.stdin.write(payload, "utf8", () => done());
              } else {
                done();
              }
            } catch {
              done();
            }
          }),
        () => undefined,
      );
    });
  }

  private callLocal<M extends KernelMethod>(method: M, params: KernelRequestMap[M]["params"]): Promise<KernelRequestMap[M]["result"]> {
    const p = params as Record<string, unknown>;
    switch (method) {
      case "ping":
        return this.local.ping() as unknown as Promise<KernelRequestMap[M]["result"]>;
      case "doctor.statusz": {
        // In-process fallback: ready + version only; no Rust OwnerLog counts.
        return this.local.ping().then((localPing) => ({
          ready: true,
          version: localPing.version,
          uptimeMs: 0,
        })) as unknown as Promise<KernelRequestMap[M]["result"]>;
      }
      case "log.append":
        return this.local.appendEvent(String(p.stream), p.event as EventSeed) as unknown as Promise<KernelRequestMap[M]["result"]>;
      case "log.read": {
        const fromSeq = typeof p.fromSeq === "number" ? p.fromSeq : undefined;
        const limit = typeof p.limit === "number" ? p.limit : undefined;
        return this.local
          .readEvents(String(p.stream), fromSeq, limit)
          .then((events) => ({ events })) as unknown as Promise<KernelRequestMap[M]["result"]>;
      }
      case "log.verify":
        return this.local.verifyEventChain(String(p.stream)) as unknown as Promise<KernelRequestMap[M]["result"]>;
      case "receipt.issue":
        return this.local.issueReceipt(p as unknown as ReceiptInput) as unknown as Promise<KernelRequestMap[M]["result"]>;
      case "receipt.verify":
        return this.local.verifyReceipts() as unknown as Promise<KernelRequestMap[M]["result"]>;
      case "effect.owner.status":
      case "effect.owner.verify":
      case "effect.owner.postimage.verify":
      case "effect.owner.recover":
        // A Bun fallback cannot assert a Rust-owned cross-process fence.
        return Promise.reject(new Error("HZ_PRECONDITION_FAILED: OwnerLog requires the trusted Rust kernel"));
      case "guard.check":
        return this.local.checkGuard(
          p.action as GuardAction,
          p.scope as PolicyScope | undefined,
          Array.isArray(p.leases) ? (p.leases as Lease[]) : [],
          typeof p.sessionId === "string" ? p.sessionId : undefined,
        ) as unknown as Promise<KernelRequestMap[M]["result"]>;
      case "guard.lease": {
        const mintOpts: LeaseMintOpts = {
          ...(p.principal === HUMAN_APPROVAL_PRINCIPAL ? { principal: HUMAN_APPROVAL_PRINCIPAL } : {}),
          ...(typeof p.humanSig === "string" ? { humanSig: p.humanSig } : {}),
          ...(typeof p.humanPubKeyHex === "string" ? { humanPubKeyHex: p.humanPubKeyHex } : {}),
          ...(typeof p.humanNonce === "string" ? { humanNonce: p.humanNonce } : {}),
          ...(typeof p.humanIssuedAt === "number" ? { humanIssuedAt: p.humanIssuedAt } : {}),
          ...(typeof p.intentDigest === "string" ? { intentDigest: p.intentDigest } : {}),
        };
        return this.local.makeLease(
          p.kind as GuardKind,
          String(p.pattern ?? "*"),
          typeof p.ttlMs === "number" ? p.ttlMs : 0,
          typeof p.sessionId === "string" ? p.sessionId : undefined,
          Object.keys(mintOpts).length > 0 ? mintOpts : undefined,
        ) as unknown as Promise<KernelRequestMap[M]["result"]>;
      }
      case "guard.grant": {
        const mintOpts: LeaseMintOpts = {
          ...(p.principal === HUMAN_APPROVAL_PRINCIPAL ? { principal: HUMAN_APPROVAL_PRINCIPAL } : {}),
          ...(typeof p.humanSig === "string" ? { humanSig: p.humanSig } : {}),
          ...(typeof p.humanPubKeyHex === "string" ? { humanPubKeyHex: p.humanPubKeyHex } : {}),
          ...(typeof p.humanNonce === "string" ? { humanNonce: p.humanNonce } : {}),
          ...(typeof p.humanIssuedAt === "number" ? { humanIssuedAt: p.humanIssuedAt } : {}),
          ...(typeof p.intentDigest === "string" ? { intentDigest: p.intentDigest } : {}),
        };
        return this.local.makeGrant(
          p.kind as GuardKind,
          String(p.pattern ?? "*"),
          typeof p.ttlMs === "number" ? p.ttlMs : 0,
          typeof p.sessionId === "string" ? p.sessionId : undefined,
          Object.keys(mintOpts).length > 0 ? mintOpts : undefined,
        ) as unknown as Promise<KernelRequestMap[M]["result"]>;
      }
      case "guard.grant.query":
        return Promise.resolve({
          grant: this.local.queryGrantForAction(
            p.action as GuardAction,
            typeof p.sessionId === "string" ? p.sessionId : undefined,
          ),
        }) as unknown as Promise<KernelRequestMap[M]["result"]>;
      case "effect.execute": {
        const effectId = String(p.effectId ?? "");
        if (!effectId) {
          return Promise.reject(new Error("effect.execute.effectId must be a non-empty string"));
        }
        const dispatch = p.dispatch as { kind?: string; spec?: Record<string, unknown> } | undefined;
        const kind = typeof dispatch?.kind === "string" ? dispatch.kind : "";
        const mutating = new Set([
          "fs.patch",
          "process.exec",
          "process.spawn",
          "files.write",
          "files.patch",
          "terminal.run",
          "net.fetch",
          "web.fetch",
          "artifact.write",
        ]);
        if (mutating.has(kind)) {
          return Promise.reject(
            new Error(
              `HZ_PRECONDITION_FAILED: effect.execute for dispatch kind "${kind}" is not implemented in the kernel; TypeScript owns real tool execution`,
            ),
          );
        }
        const kindLower = kind.toLowerCase();
        const SHELL_STDOUT_CAP = 256 * 1024;
        const SHELL_STDERR_CAP = 64 * 1024;
        const pathInsideSandbox = (
          root: string,
          rawPath: string,
          op: "fs.read" | "fs.write" | "fs.edit" | "fs.delete" | "fs.rename",
        ): string => {
          const resolvedRoot = path.resolve(root);
          const candidate = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.join(resolvedRoot, rawPath);
          if (resolvedInside(candidate, resolvedRoot) !== true) {
            throw new Error(`HZ_PRECONDITION_FAILED: effect.execute ${op} path must resolve inside sandboxRoot`);
          }
          return candidate;
        };
        const assertNotProtectedTarget = (candidate: string): void => {
          const refusal = protectedPathRefusal({ kind: "fs.write", target: candidate }, this.stateDir);
          if (refusal !== undefined) throw new Error(refusal);
        };
        if (kindLower === "fs.write") {
          const sandboxRoot = typeof p.sandboxRoot === "string" ? p.sandboxRoot : "";
          if (!sandboxRoot) {
            return Promise.reject(
              new Error(
                `HZ_PRECONDITION_FAILED: effect.execute for dispatch kind "fs.write" is not implemented in the kernel; TypeScript owns real tool execution`,
              ),
            );
          }
          const rawPath = typeof dispatch?.spec?.path === "string" ? dispatch.spec.path : "";
          if (!rawPath) {
            return Promise.reject(
              new Error("HZ_PRECONDITION_FAILED: effect.execute fs.write requires dispatch.spec.path"),
            );
          }
          const spec = dispatch?.spec ?? {};
          let payload: Buffer;
          if (typeof spec.text === "string") {
            payload = Buffer.from(spec.text, "utf8");
          } else if (Array.isArray(spec.bytes)) {
            payload = Buffer.from(spec.bytes as number[]);
          } else if (typeof spec.bytes === "string") {
            payload = Buffer.from(spec.bytes, "utf8");
          } else {
            return Promise.reject(
              new Error(
                "HZ_PRECONDITION_FAILED: effect.execute fs.write requires dispatch.spec.text or dispatch.spec.bytes",
              ),
            );
          }
          const candidate = pathInsideSandbox(sandboxRoot, rawPath, "fs.write");
          assertNotProtectedTarget(candidate);
          return writeBytesAtomicInSandbox(sandboxRoot, candidate, payload)
            .then(() => {
              const primary = observePostimageDigest(candidate);
              const confirm = observePostimageDigest(candidate);
              const stability = assessPostimageObservation(primary, confirm);
              const observationStable = stability.observationStable;
              const resultObs = observeKernelFsMutationResultDigest(
                "write",
                rawPath,
                observationStable ? primary : undefined,
                undefined,
              );
              const verdict =
                observationStable && resultObs.resultDigestStable ? "settled" : "unknown";
              const result: KernelRequestMap["effect.execute"]["result"] = {
                verdict,
                effectId,
                phases: ["allow", "execute", "observe"],
                postimageObservationStable: observationStable,
                resultDigestStable: resultObs.resultDigestStable,
                ...(observationStable && primary !== undefined ? { contentDigest: primary } : {}),
                ...(stability.confirmDigest !== undefined
                  ? { postimageConfirmDigest: stability.confirmDigest }
                  : {}),
                ...(resultObs.resultDigest ? { resultDigest: resultObs.resultDigest } : {}),
                writePath: candidate,
              };
              return result as unknown as KernelRequestMap[M]["result"];
            })
            .catch((err) => {
            const msg = errorMessage(err);
              if (msg.includes("HZ_PRECONDITION_FAILED")) {
                throw err instanceof Error ? err : new Error(msg);
              }
              throw new Error(`HZ_PRECONDITION_FAILED: effect.execute fs.write failed: ${msg}`);
            });
        }
        if (kindLower === "fs.batch") {
          const sandboxRoot = typeof p.sandboxRoot === "string" ? p.sandboxRoot : "";
          if (!sandboxRoot) {
            return Promise.reject(
              new Error(
                `HZ_PRECONDITION_FAILED: effect.execute for dispatch kind "fs.batch" is not implemented in the kernel; TypeScript owns real tool execution`,
              ),
            );
          }
          const opsRaw = dispatch?.spec?.ops;
          if (!Array.isArray(opsRaw) || opsRaw.length === 0) {
            return Promise.reject(
              new Error(
                "HZ_PRECONDITION_FAILED: effect.execute fs.batch requires a non-empty dispatch.spec.ops array",
              ),
            );
          }
          type BatchWrite = {
            path: string;
            payload: Buffer;
            expectedPreimageDigest?: string | null;
            opKind: "fs.write" | "fs.edit";
            /** Read-time leaf pin for disk-backed edits (**1075** / kernel disk_edit_identity). */
            expectedLeaf?: PathIdentity;
            /** Plan-time parent-dir pin (**1078** / Bun expectedParent parity). */
            expectedParent?: PathIdentity;
          };
          type BatchRename = {
            from: string;
            to: string;
            expectedPreimageDigest?: string | null;
            /** Plan-time source leaf pin (**1076**). */
            expectedSource?: PathIdentity;
          };
          type BatchDelete = {
            path: string;
            expectedPreimageDigest?: string;
            /** Plan-time leaf pin (**1076**). */
            expectedLeaf?: PathIdentity;
          };
          const planned: BatchWrite[] = [];
          const plannedRenames: BatchRename[] = [];
          const plannedDeletes: BatchDelete[] = [];
          const stagedContent = new Map<string, string>();
          for (let i = 0; i < opsRaw.length; i += 1) {
            const op = opsRaw[i] as Record<string, unknown> | undefined;
            if (!op || typeof op !== "object") {
              return Promise.reject(
                new Error(`HZ_PRECONDITION_FAILED: fs.batch ops[${i}] must be an object`),
              );
            }
            const opKindRaw = typeof op.kind === "string" ? op.kind : "";
            const opKindLower = opKindRaw.toLowerCase();
            const isWrite = opKindLower === "fs.write";
            const isEdit = opKindLower === "fs.edit";
            const isRename = opKindLower === "fs.rename";
            const isDelete = opKindLower === "fs.delete";
            if (!isWrite && !isEdit && !isRename && !isDelete) {
              return Promise.reject(
                new Error(
                  `HZ_PRECONDITION_FAILED: fs.batch accepts only exact fs.write/fs.edit/fs.rename/fs.delete ops; refused mixed/non-write kind ${JSON.stringify(opKindRaw)} at ops[${i}]`,
                ),
              );
            }
            if (isRename) {
              const from = typeof op.from === "string" ? op.from : "";
              const to = typeof op.to === "string" ? op.to : "";
              if (!from || !to) {
                return Promise.reject(
                  new Error(
                    `HZ_PRECONDITION_FAILED: fs.batch ops[${i}] fs.rename requires from and to`,
                  ),
                );
              }
              const entry: BatchRename = { from, to };
              if ("expectedPreimageDigest" in op) {
                entry.expectedPreimageDigest =
                  op.expectedPreimageDigest === null
                    ? null
                    : typeof op.expectedPreimageDigest === "string"
                      ? op.expectedPreimageDigest
                      : undefined;
              }
              plannedRenames.push(entry);
              continue;
            }
            if (isDelete) {
              const delPath = typeof op.path === "string" ? op.path : "";
              if (!delPath) {
                return Promise.reject(
                  new Error(`HZ_PRECONDITION_FAILED: fs.batch ops[${i}] fs.delete requires path`),
                );
              }
              const entry: BatchDelete = { path: delPath };
              if ("expectedPreimageDigest" in op && typeof op.expectedPreimageDigest === "string") {
                entry.expectedPreimageDigest = op.expectedPreimageDigest;
              }
              plannedDeletes.push(entry);
              continue;
            }
            const rawPath = typeof op.path === "string" ? op.path : "";
            if (!rawPath) {
              return Promise.reject(
                new Error(
                  `HZ_PRECONDITION_FAILED: fs.batch ops[${i}] ${isEdit ? "fs.edit" : "fs.write"} requires path`,
                ),
              );
            }
            let payload: Buffer;
            if (isEdit) {
              const oldString =
                typeof op.oldString === "string"
                  ? op.oldString
                  : typeof op.old_string === "string"
                    ? op.old_string
                    : undefined;
              const newString =
                typeof op.newString === "string"
                  ? op.newString
                  : typeof op.new_string === "string"
                    ? op.new_string
                    : undefined;
              if (typeof oldString !== "string") {
                return Promise.reject(
                  new Error(`HZ_PRECONDITION_FAILED: fs.batch ops[${i}] fs.edit requires oldString`),
                );
              }
              if (typeof newString !== "string") {
                return Promise.reject(
                  new Error(`HZ_PRECONDITION_FAILED: fs.batch ops[${i}] fs.edit requires newString`),
                );
              }
              const candidate = pathInsideSandbox(sandboxRoot, rawPath, "fs.edit");
              let content = stagedContent.get(rawPath);
              let editLeaf: PathIdentity | undefined;
              if (content === undefined) {
                if (!existsSync(candidate)) {
                  return Promise.reject(
                    new Error(
                      "HZ_PRECONDITION_FAILED: effect.execute fs.batch fs.edit requires an existing file",
                    ),
                  );
                }
                // P0-3/1075: pin leaf at disk read so commit refuses alias swap.
                const leafMeta = lstatSync(candidate);
                if (leafMeta.isSymbolicLink()) {
                  return Promise.reject(
                    new Error(
                      "HZ_PRECONDITION_FAILED: effect.execute fs.batch fs.edit refuses symlink (O_NOFOLLOW)",
                    ),
                  );
                }
                if (!leafMeta.isFile()) {
                  return Promise.reject(
                    new Error(
                      "HZ_PRECONDITION_FAILED: effect.execute fs.batch fs.edit requires an existing file",
                    ),
                  );
                }
                editLeaf = { dev: leafMeta.dev, ino: leafMeta.ino };
                content = readFileSync(candidate, "utf8");
              }
              const resolvedOld = resolveKernelFsEditOldString(content, oldString, process.env);
              if (resolvedOld.ok === false) {
                const msg =
                  resolvedOld.reason === "ambiguous"
                    ? "HZ_PRECONDITION_FAILED: effect.execute fs.batch fs.edit oldString must match exactly once"
                    : "HZ_PRECONDITION_FAILED: effect.execute fs.batch fs.edit oldString not found in file";
                return Promise.reject(new Error(msg));
              }
              const updated =
                content.slice(0, resolvedOld.start) +
                renderKernelFsEditReplacement(newString, resolvedOld, content) +
                content.slice(resolvedOld.end);
              payload = Buffer.from(updated, "utf8");
              stagedContent.set(rawPath, updated);
              const entry: BatchWrite = {
                path: rawPath,
                payload,
                opKind: "fs.edit",
                ...(editLeaf !== undefined ? { expectedLeaf: editLeaf } : {}),
              };
              if ("expectedPreimageDigest" in op) {
                entry.expectedPreimageDigest =
                  op.expectedPreimageDigest === null
                    ? null
                    : typeof op.expectedPreimageDigest === "string"
                      ? op.expectedPreimageDigest
                      : undefined;
                if (
                  entry.expectedPreimageDigest !== null &&
                  entry.expectedPreimageDigest !== undefined &&
                  !/^[a-f0-9]{64}$/.test(entry.expectedPreimageDigest)
                ) {
                  return Promise.reject(
                    new Error(
                      "HZ_PRECONDITION_FAILED: expectedPreimageDigest must be lowercase sha256 hex (or null for new fs.write)",
                    ),
                  );
                }
              }
              planned.push(entry);
              continue;
            } else if (typeof op.text === "string") {
              payload = Buffer.from(op.text, "utf8");
              stagedContent.set(rawPath, op.text);
            } else if (Array.isArray(op.bytes)) {
              payload = Buffer.from(op.bytes as number[]);
              stagedContent.set(rawPath, payload.toString("utf8"));
            } else if (typeof op.bytes === "string") {
              payload = Buffer.from(op.bytes, "utf8");
              stagedContent.set(rawPath, op.bytes);
            } else {
              return Promise.reject(
                new Error(
                  `HZ_PRECONDITION_FAILED: fs.batch ops[${i}] fs.write requires text or bytes`,
                ),
              );
            }
            const entry: BatchWrite = {
              path: rawPath,
              payload,
              opKind: isEdit ? "fs.edit" : "fs.write",
            };
            if ("expectedPreimageDigest" in op) {
              entry.expectedPreimageDigest =
                op.expectedPreimageDigest === null
                  ? null
                  : typeof op.expectedPreimageDigest === "string"
                    ? op.expectedPreimageDigest
                    : undefined;
              if (
                entry.expectedPreimageDigest !== null &&
                entry.expectedPreimageDigest !== undefined &&
                !/^[a-f0-9]{64}$/.test(entry.expectedPreimageDigest)
              ) {
                return Promise.reject(
                  new Error(
                    "HZ_PRECONDITION_FAILED: expectedPreimageDigest must be lowercase sha256 hex (or null for new fs.write)",
                  ),
                );
              }
            }
            planned.push(entry);
          }
          // Verify all preimages and protected-path containment before any write (LocalKernel mirror of Rust).
          for (const entry of planned) {
            const candidate = pathInsideSandbox(
              sandboxRoot,
              entry.path,
              entry.opKind === "fs.edit" ? "fs.edit" : "fs.write",
            );
            assertNotProtectedTarget(candidate);
            if (entry.expectedPreimageDigest === null) {
              if (existsSync(candidate)) {
                return Promise.reject(
                  new Error("HZ_PRECONDITION_FAILED: preimage missing-file assertion failed"),
                );
              }
            } else if (typeof entry.expectedPreimageDigest === "string") {
              const primary = observePostimageDigest(candidate);
              const confirm = observePostimageDigest(candidate);
              const stability = assessPostimageObservation(primary, confirm);
              if (!stability.observationStable || primary !== entry.expectedPreimageDigest) {
                return Promise.reject(
                  new Error("HZ_PRECONDITION_FAILED: preimage digest mismatch"),
                );
              }
            }
            // P0-3/1077: pin overwrite leaf at plan time when the path already exists
            // (edit pins at disk-read; write overwrite needs the same plan→commit bridge).
            if (entry.expectedLeaf === undefined && existsSync(candidate)) {
              try {
                const leafMeta = lstatSync(candidate);
                if (leafMeta.isSymbolicLink()) {
                  return Promise.reject(
                    new Error(
                      `HZ_PRECONDITION_FAILED: effect.execute fs.batch ${entry.opKind} refuses symlink (O_NOFOLLOW)`,
                    ),
                  );
                }
                if (leafMeta.isFile()) {
                  entry.expectedLeaf = { dev: leafMeta.dev, ino: leafMeta.ino };
                }
              } catch {
                /* commit path reports missing/race */
              }
            }
            // P0-3/1078: pin parent directory at plan time for write/edit commit.
            if (entry.expectedParent === undefined) {
              try {
                const parentPath = path.dirname(candidate);
                const parentMeta = lstatSync(parentPath);
                if (!parentMeta.isSymbolicLink() && parentMeta.isDirectory()) {
                  entry.expectedParent = { dev: parentMeta.dev, ino: parentMeta.ino };
                }
              } catch {
                /* mkdir-on-commit / missing parent handled by writer */
              }
            }
          }
          for (const ren of plannedRenames) {
            const fromCandidate = pathInsideSandbox(sandboxRoot, ren.from, "fs.rename");
            const toCandidate = pathInsideSandbox(sandboxRoot, ren.to, "fs.rename");
            assertNotProtectedTarget(fromCandidate);
            assertNotProtectedTarget(toCandidate);
            // P0-3/1076: pin source leaf at plan time for commit recheck.
            try {
              const srcMeta = lstatSync(fromCandidate);
              if (srcMeta.isSymbolicLink()) {
                return Promise.reject(
                  new Error(
                    "HZ_PRECONDITION_FAILED: effect.execute fs.batch fs.rename refuses symlink source (O_NOFOLLOW)",
                  ),
                );
              }
              if (!srcMeta.isFile()) {
                return Promise.reject(
                  new Error(
                    "HZ_PRECONDITION_FAILED: effect.execute fs.batch fs.rename requires an existing source file",
                  ),
                );
              }
              ren.expectedSource = { dev: srcMeta.dev, ino: srcMeta.ino };
            } catch {
              return Promise.reject(
                new Error(
                  "HZ_PRECONDITION_FAILED: effect.execute fs.batch fs.rename requires an existing source file",
                ),
              );
            }
            if (typeof ren.expectedPreimageDigest === "string") {
              const primary = observePostimageDigest(fromCandidate);
              const confirm = observePostimageDigest(fromCandidate);
              const stability = assessPostimageObservation(primary, confirm);
              if (!stability.observationStable || primary !== ren.expectedPreimageDigest) {
                return Promise.reject(
                  new Error("HZ_PRECONDITION_FAILED: preimage digest mismatch"),
                );
              }
            }
          }
          for (const del of plannedDeletes) {
            const delCandidate = pathInsideSandbox(sandboxRoot, del.path, "fs.delete");
            assertNotProtectedTarget(delCandidate);
            // P0-3/1076: pin leaf at plan time for commit recheck.
            try {
              const delMeta = lstatSync(delCandidate);
              if (delMeta.isSymbolicLink()) {
                return Promise.reject(
                  new Error(
                    "HZ_PRECONDITION_FAILED: effect.execute fs.batch fs.delete refuses symlink (O_NOFOLLOW)",
                  ),
                );
              }
              if (!delMeta.isFile()) {
                return Promise.reject(
                  new Error(
                    "HZ_PRECONDITION_FAILED: effect.execute fs.batch fs.delete requires an existing file",
                  ),
                );
              }
              del.expectedLeaf = { dev: delMeta.dev, ino: delMeta.ino };
            } catch {
              return Promise.reject(
                new Error(
                  "HZ_PRECONDITION_FAILED: effect.execute fs.batch fs.delete requires an existing file",
                ),
              );
            }
            if (typeof del.expectedPreimageDigest === "string") {
              const primary = observePostimageDigest(delCandidate);
              const confirm = observePostimageDigest(delCandidate);
              const stability = assessPostimageObservation(primary, confirm);
              if (!stability.observationStable || primary !== del.expectedPreimageDigest) {
                return Promise.reject(
                  new Error("HZ_PRECONDITION_FAILED: preimage digest mismatch"),
                );
              }
            }
          }
          // Same-path edits: keep only the final staged payload per path (ruling 553).
          // Preserve the first disk-read expectedLeaf/parent pins across collapses (**1075**/**1078**).
          const collapsed: BatchWrite[] = [];
          const lastIndexByPath = new Map<string, number>();
          for (const entry of planned) {
            const prev = lastIndexByPath.get(entry.path);
            if (prev === undefined) {
              lastIndexByPath.set(entry.path, collapsed.length);
              collapsed.push(entry);
            } else {
              const priorLeaf = collapsed[prev]?.expectedLeaf;
              const priorParent = collapsed[prev]?.expectedParent;
              collapsed[prev] = {
                ...entry,
                ...(priorLeaf !== undefined ? { expectedLeaf: priorLeaf } : {}),
                ...(priorParent !== undefined ? { expectedParent: priorParent } : {}),
              };
            }
          }
          return (async () => {
            const resolvedPaths: string[] = [];
            for (const entry of collapsed) {
              const candidate = pathInsideSandbox(
                sandboxRoot,
                entry.path,
                entry.opKind === "fs.edit" ? "fs.edit" : "fs.write",
              );
              assertNotProtectedTarget(candidate);
              const pins =
                entry.expectedLeaf !== undefined || entry.expectedParent !== undefined
                  ? {
                      ...(entry.expectedLeaf !== undefined
                        ? { expectedLeaf: entry.expectedLeaf }
                        : {}),
                      ...(entry.expectedParent !== undefined
                        ? { expectedParent: entry.expectedParent }
                        : {}),
                    }
                  : undefined;
              await writeBytesAtomicInSandbox(sandboxRoot, candidate, entry.payload, pins);
              resolvedPaths.push(candidate);
            }
            for (const ren of plannedRenames) {
              const fromPath = pathInsideSandbox(sandboxRoot, ren.from, "fs.rename");
              const toPath = pathInsideSandbox(sandboxRoot, ren.to, "fs.rename");
              assertNotProtectedTarget(fromPath);
              assertNotProtectedTarget(toPath);
              await renameFileInSandbox(
                sandboxRoot,
                fromPath,
                toPath,
                ren.expectedSource !== undefined
                  ? { expectedSource: ren.expectedSource }
                  : undefined,
              );
              // Prefer observing rename destinations; drop the source write path if renamed.
              const srcIdx = resolvedPaths.indexOf(fromPath);
              if (srcIdx >= 0) resolvedPaths[srcIdx] = toPath;
              else resolvedPaths.push(toPath);
            }
            for (const del of plannedDeletes) {
              const delPath = pathInsideSandbox(sandboxRoot, del.path, "fs.delete");
              assertNotProtectedTarget(delPath);
              await deleteFileInSandbox(
                sandboxRoot,
                delPath,
                del.expectedLeaf !== undefined ? { expectedLeaf: del.expectedLeaf } : undefined,
              );
              resolvedPaths.push(delPath);
            }
            const contentDigests: Array<string | null> = [];
            let allStable = true;
            for (const candidate of resolvedPaths) {
              if (!existsSync(candidate)) {
                contentDigests.push(null);
                continue;
              }
              const primary = observePostimageDigest(candidate);
              const confirm = observePostimageDigest(candidate);
              const stability = assessPostimageObservation(primary, confirm);
              if (!stability.observationStable || primary === undefined) {
                allStable = false;
                contentDigests.push(null);
              } else {
                contentDigests.push(primary);
              }
            }
            const batchOpCount = collapsed.length + plannedRenames.length + plannedDeletes.length;
            const relPaths = [
              ...collapsed.map((e) => e.path),
              ...plannedRenames.map((r) => `${r.from}→${r.to}`),
              ...plannedDeletes.map((d) => `delete:${d.path}`),
            ].join(", ");
            const lastDigest =
              [...contentDigests].reverse().find((d): d is string => typeof d === "string") ??
              undefined;
            const resultObs = observeKernelApplyPatchMultiOpResultDigest(
              batchOpCount,
              relPaths,
              lastDigest,
            );
            const resultDigestStable = allStable && resultObs.resultDigestStable;
            const verdict =
              allStable && resultDigestStable ? ("settled" as const) : ("unknown" as const);
            const result: KernelRequestMap["effect.execute"]["result"] = {
              verdict,
              effectId,
              phases: ["allow", "execute", "observe"],
              postimageObservationStable: allStable,
              resultDigestStable,
              batchOpCount,
              writePaths: resolvedPaths,
              contentDigests,
              renameCount: plannedRenames.length,
              deleteCount: plannedDeletes.length,
              ...(lastDigest !== undefined ? { contentDigest: lastDigest } : {}),
              ...(resultObs.resultDigest ? { resultDigest: resultObs.resultDigest } : {}),
              ...(resolvedPaths[0] !== undefined ? { writePath: resolvedPaths[0] } : {}),
            };
            return result as unknown as KernelRequestMap[M]["result"];
          })().catch((err) => {
            const msg = errorMessage(err);
            if (msg.includes("HZ_PRECONDITION_FAILED")) {
              throw err instanceof Error ? err : new Error(msg);
            }
            throw new Error(`HZ_PRECONDITION_FAILED: effect.execute fs.batch failed: ${msg}`);
          });
        }
        if (kindLower === "fs.edit") {
          const sandboxRoot = typeof p.sandboxRoot === "string" ? p.sandboxRoot : "";
          if (!sandboxRoot) {
            return Promise.reject(
              new Error(
                `HZ_PRECONDITION_FAILED: effect.execute for dispatch kind "fs.edit" is not implemented in the kernel; TypeScript owns real tool execution`,
              ),
            );
          }
          const rawPath = typeof dispatch?.spec?.path === "string" ? dispatch.spec.path : "";
          const spec = dispatch?.spec ?? {};
          const oldString =
            typeof spec.oldString === "string"
              ? spec.oldString
              : typeof spec.old_string === "string"
                ? spec.old_string
                : "";
          const newString =
            typeof spec.newString === "string"
              ? spec.newString
              : typeof spec.new_string === "string"
                ? spec.new_string
                : "";
          const hasOld = typeof spec.oldString === "string" || typeof spec.old_string === "string";
          const hasNew = typeof spec.newString === "string" || typeof spec.new_string === "string";
          if (!rawPath || !hasOld || !hasNew) {
            return Promise.reject(
              new Error(
                "HZ_PRECONDITION_FAILED: effect.execute fs.edit requires dispatch.spec.path, oldString, and newString",
              ),
            );
          }
          const candidate = pathInsideSandbox(sandboxRoot, rawPath, "fs.edit");
          assertNotProtectedTarget(candidate);
          if (!existsSync(candidate)) {
            return Promise.reject(
              new Error("HZ_PRECONDITION_FAILED: effect.execute fs.edit requires an existing file"),
            );
          }
          // P0-3/1075: pin leaf at read so writeBytesAtomic refuses alias swap.
          const leafMeta = lstatSync(candidate);
          if (leafMeta.isSymbolicLink()) {
            return Promise.reject(
              new Error(
                "HZ_PRECONDITION_FAILED: effect.execute fs.edit refuses symlink (O_NOFOLLOW)",
              ),
            );
          }
          if (!leafMeta.isFile()) {
            return Promise.reject(
              new Error("HZ_PRECONDITION_FAILED: effect.execute fs.edit requires an existing file"),
            );
          }
          const expectedLeaf: PathIdentity = { dev: leafMeta.dev, ino: leafMeta.ino };
          let expectedParent: PathIdentity | undefined;
          try {
            const parentMeta = lstatSync(path.dirname(candidate));
            if (!parentMeta.isSymbolicLink() && parentMeta.isDirectory()) {
              expectedParent = { dev: parentMeta.dev, ino: parentMeta.ino };
            }
          } catch {
            expectedParent = undefined;
          }
          const content = readFileSync(candidate, "utf8");
          const resolvedOld = resolveKernelFsEditOldString(content, oldString, process.env);
          if (resolvedOld.ok === false) {
            const msg =
              resolvedOld.reason === "ambiguous"
                ? "HZ_PRECONDITION_FAILED: effect.execute fs.edit oldString must match exactly once"
                : "HZ_PRECONDITION_FAILED: effect.execute fs.edit oldString not found in file";
            return Promise.reject(new Error(msg));
          }
          const updated =
            content.slice(0, resolvedOld.start) +
            renderKernelFsEditReplacement(newString, resolvedOld, content) +
            content.slice(resolvedOld.end);
          const payload = Buffer.from(updated, "utf8");
          return writeBytesAtomicInSandbox(sandboxRoot, candidate, payload, {
            expectedLeaf,
            ...(expectedParent !== undefined ? { expectedParent } : {}),
          })
            .then(() => {
              const primary = observePostimageDigest(candidate);
              const confirm = observePostimageDigest(candidate);
              const stability = assessPostimageObservation(primary, confirm);
              const observationStable = stability.observationStable;
              const resultObs = observeKernelFsMutationResultDigest(
                "edit",
                rawPath,
                observationStable ? primary : undefined,
                undefined,
              );
              const verdict =
                observationStable && resultObs.resultDigestStable ? "settled" : "unknown";
              const result: KernelRequestMap["effect.execute"]["result"] = {
                verdict,
                effectId,
                phases: ["allow", "execute", "observe"],
                postimageObservationStable: observationStable,
                resultDigestStable: resultObs.resultDigestStable,
                ...(observationStable && primary !== undefined ? { contentDigest: primary } : {}),
                ...(stability.confirmDigest !== undefined
                  ? { postimageConfirmDigest: stability.confirmDigest }
                  : {}),
                ...(resultObs.resultDigest ? { resultDigest: resultObs.resultDigest } : {}),
                editPath: candidate,
              };
              return result as unknown as KernelRequestMap[M]["result"];
            })
            .catch((err) => {
              const msg = errorMessage(err);
              if (msg.includes("HZ_PRECONDITION_FAILED")) {
                throw err instanceof Error ? err : new Error(msg);
              }
              throw new Error(`HZ_PRECONDITION_FAILED: effect.execute fs.edit failed: ${msg}`);
            });
        }
        if (kindLower === "fs.delete") {
          const sandboxRoot = typeof p.sandboxRoot === "string" ? p.sandboxRoot : "";
          if (!sandboxRoot) {
            return Promise.reject(
              new Error(
                `HZ_PRECONDITION_FAILED: effect.execute for dispatch kind "fs.delete" is not implemented in the kernel; TypeScript owns real tool execution`,
              ),
            );
          }
          const rawPath = typeof dispatch?.spec?.path === "string" ? dispatch.spec.path : "";
          if (!rawPath) {
            return Promise.reject(
              new Error("HZ_PRECONDITION_FAILED: effect.execute fs.delete requires dispatch.spec.path"),
            );
          }
          const candidate = pathInsideSandbox(sandboxRoot, rawPath, "fs.delete");
          assertNotProtectedTarget(candidate);
          const missing = (): boolean => !existsSync(candidate);
          let deletePins: { expectedLeaf: PathIdentity } | undefined;
          try {
            const delMeta = lstatSync(candidate);
            if (!delMeta.isSymbolicLink() && delMeta.isFile()) {
              deletePins = { expectedLeaf: { dev: delMeta.dev, ino: delMeta.ino } };
            }
          } catch {
            /* deleteFileInSandbox reports missing */
          }
          return deleteFileInSandbox(sandboxRoot, candidate, deletePins)
            .then(() => {
              const observationStable = missing() && missing();
              const emptyDigest = sha256Hex("");
              const resultObs = observeKernelFsMutationResultDigest(
                "delete",
                rawPath,
                observationStable ? emptyDigest : undefined,
              );
              const verdict =
                observationStable && resultObs.resultDigestStable ? "settled" : "unknown";
              const result: KernelRequestMap["effect.execute"]["result"] = {
                verdict,
                effectId,
                phases: ["allow", "execute", "observe"],
                postimageObservationStable: observationStable,
                resultDigestStable: resultObs.resultDigestStable,
                ...(observationStable ? { contentDigest: emptyDigest } : {}),
                ...(resultObs.resultDigest ? { resultDigest: resultObs.resultDigest } : {}),
                deletePath: candidate,
              };
              return result as unknown as KernelRequestMap[M]["result"];
            })
            .catch((err) => {
              const msg = errorMessage(err);
              if (msg.includes("HZ_PRECONDITION_FAILED")) {
                throw err instanceof Error ? err : new Error(msg);
              }
              throw new Error(`HZ_PRECONDITION_FAILED: effect.execute fs.delete failed: ${msg}`);
            });
        }
        if (kindLower === "fs.rename") {
          const sandboxRoot = typeof p.sandboxRoot === "string" ? p.sandboxRoot : "";
          if (!sandboxRoot) {
            return Promise.reject(
              new Error(
                `HZ_PRECONDITION_FAILED: effect.execute for dispatch kind "fs.rename" is not implemented in the kernel; TypeScript owns real tool execution`,
              ),
            );
          }
          const rawFrom = typeof dispatch?.spec?.from === "string" ? dispatch.spec.from : "";
          const rawTo = typeof dispatch?.spec?.to === "string" ? dispatch.spec.to : "";
          if (!rawFrom || !rawTo) {
            return Promise.reject(
              new Error("HZ_PRECONDITION_FAILED: effect.execute fs.rename requires dispatch.spec.from and spec.to"),
            );
          }
          const fromCandidate = pathInsideSandbox(sandboxRoot, rawFrom, "fs.rename");
          const toCandidate = pathInsideSandbox(sandboxRoot, rawTo, "fs.rename");
          assertNotProtectedTarget(fromCandidate);
          assertNotProtectedTarget(toCandidate);
          let renamePins: { expectedSource: PathIdentity } | undefined;
          try {
            const srcMeta = lstatSync(fromCandidate);
            if (!srcMeta.isSymbolicLink() && srcMeta.isFile()) {
              renamePins = { expectedSource: { dev: srcMeta.dev, ino: srcMeta.ino } };
            }
          } catch {
            /* renameFileInSandbox reports missing */
          }
          return renameFileInSandbox(sandboxRoot, fromCandidate, toCandidate, renamePins)
            .then(() => {
              const primary = observePostimageDigest(toCandidate);
              const confirm = observePostimageDigest(toCandidate);
              const stability = assessPostimageObservation(primary, confirm);
              const observationStable = stability.observationStable;
              const resultObs = observeKernelFsMutationResultDigest(
                "rename",
                rawTo,
                observationStable ? primary : undefined,
                rawFrom,
              );
              const verdict =
                observationStable && resultObs.resultDigestStable ? "settled" : "unknown";
              const result: KernelRequestMap["effect.execute"]["result"] = {
                verdict,
                effectId,
                phases: ["allow", "execute", "observe"],
                postimageObservationStable: observationStable,
                resultDigestStable: resultObs.resultDigestStable,
                ...(observationStable && primary !== undefined ? { contentDigest: primary } : {}),
                ...(stability.confirmDigest !== undefined
                  ? { postimageConfirmDigest: stability.confirmDigest }
                  : {}),
                ...(resultObs.resultDigest ? { resultDigest: resultObs.resultDigest } : {}),
                renameToPath: toCandidate,
              };
              return result as unknown as KernelRequestMap[M]["result"];
            })
            .catch((err) => {
              const msg = errorMessage(err);
              if (msg.includes("HZ_PRECONDITION_FAILED")) {
                throw err instanceof Error ? err : new Error(msg);
              }
              throw new Error(`HZ_PRECONDITION_FAILED: effect.execute fs.rename failed: ${msg}`);
            });
        }
        if (kindLower === "shell.exec") {
          const sandboxRoot = typeof p.sandboxRoot === "string" ? p.sandboxRoot : "";
          if (!sandboxRoot) {
            return Promise.reject(
              new Error(
                `HZ_PRECONDITION_FAILED: effect.execute for dispatch kind "shell.exec" is not implemented in the kernel; TypeScript owns real tool execution`,
              ),
            );
          }
          const spec = dispatch?.spec ?? {};
          const argvRaw = spec.argv;
          if (!Array.isArray(argvRaw) || argvRaw.length === 0) {
            return Promise.reject(
              new Error("HZ_PRECONDITION_FAILED: effect.execute shell.exec requires dispatch.spec.argv (array)"),
            );
          }
          const argv: string[] = [];
          for (let i = 0; i < argvRaw.length; i += 1) {
            const item = argvRaw[i];
            if (typeof item !== "string" || item === "") {
              return Promise.reject(
                new Error(`HZ_PRECONDITION_FAILED: effect.execute shell.exec spec.argv[${i}] must be a non-empty string`),
              );
            }
            if (/[\0\n\r]/.test(item)) {
              return Promise.reject(
                new Error(
                  `HZ_PRECONDITION_FAILED: effect.execute shell.exec spec.argv[${i}] must not contain control characters`,
                ),
              );
            }
            argv.push(item);
          }
          let shellCwd: string;
          try {
            const cwdRaw = typeof spec.cwd === "string" && spec.cwd !== "" ? spec.cwd : ".";
            shellCwd = pathInsideSandbox(sandboxRoot, cwdRaw, "fs.read");
          } catch (err) {
            return Promise.reject(err instanceof Error ? err : new Error(errorMessage(err)));
          }
          try {
            const execEnv: Record<string, string> =
              process.platform === "win32"
                ? {
                    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
                    ...(process.env.COMSPEC ? { COMSPEC: process.env.COMSPEC } : {}),
                    ...(process.env.PATHEXT ? { PATHEXT: process.env.PATHEXT } : {}),
                    PATH: process.env.PATH ?? "",
                    HOME: shellCwd,
                    USERPROFILE: shellCwd,
                    LANG: "C.UTF-8",
                  }
                : { PATH: "/usr/bin:/bin", HOME: shellCwd, LANG: "C.UTF-8" };
            const proc = spawnSync(argv[0], argv.slice(1), {
              cwd: shellCwd,
              env: execEnv,
              encoding: "buffer",
              maxBuffer: SHELL_STDOUT_CAP + SHELL_STDERR_CAP,
              stdio: ["ignore", "pipe", "pipe"],
            });
            if (proc.error) {
              return Promise.reject(
                new Error(`HZ_PRECONDITION_FAILED: effect.execute shell.exec failed: ${proc.error.message}`),
              );
            }
            if (proc.status === null) {
              return Promise.reject(
                new Error("HZ_PRECONDITION_FAILED: effect.execute shell.exec process terminated by signal"),
              );
            }
            const stdoutBuf = Buffer.isBuffer(proc.stdout) ? proc.stdout : Buffer.from([]);
            const stderrBuf = Buffer.isBuffer(proc.stderr) ? proc.stderr : Buffer.from([]);
            const stdoutTruncated = stdoutBuf.length > SHELL_STDOUT_CAP;
            const stderrTruncated = stderrBuf.length > SHELL_STDERR_CAP;
            const stdout = stdoutTruncated ? stdoutBuf.subarray(0, SHELL_STDOUT_CAP) : stdoutBuf;
            const stderr = stderrTruncated ? stderrBuf.subarray(0, SHELL_STDERR_CAP) : stderrBuf;
            // D-5: a genuine second observation for the local fallback too — the
            // captured bytes are written and re-read through an independent I/O
            // path, and the digests are compared (one buffer hashed twice is not
            // a check).
            const stdoutSecond = rereadCapturedStream(stdout);
            const stderrSecond = rereadCapturedStream(stderr);
            const stdoutObs = observeCapturedShellStreamDigest(stdout, stdoutSecond);
            const stderrObs = observeCapturedShellStreamDigest(stderr, stderrSecond);
            const resultDigestStable = shellExecResultDigestStable(stdoutObs, stderrObs);
            const result: KernelRequestMap["effect.execute"]["result"] = {
              verdict: resultDigestStable ? "settled" : "unknown",
              effectId,
              phases: ["allow", "execute", "observe"],
              exitCode: proc.status,
              resultDigestStable,
              shellCwd,
              stdoutTruncated,
              stderrTruncated,
              stdout: stdout.toString("utf8"),
              stderr: stderr.toString("utf8"),
              ...(stdoutObs.observationStable && stdoutObs.digest ? { stdoutDigest: stdoutObs.digest } : {}),
              ...(stderrObs.observationStable && stderrObs.digest ? { stderrDigest: stderrObs.digest } : {}),
              ...(stdoutObs.confirmDigest ? { stdoutConfirmDigest: stdoutObs.confirmDigest } : {}),
              stdoutDoubleObserved: stdoutObs.doubleObserved,
              stderrDoubleObserved: stderrObs.doubleObserved,
              ...(stderrObs.confirmDigest ? { stderrConfirmDigest: stderrObs.confirmDigest } : {}),
            };
            return Promise.resolve(result) as unknown as Promise<KernelRequestMap[M]["result"]>;
          } catch (err) {
            return Promise.reject(
              new Error(`HZ_PRECONDITION_FAILED: effect.execute shell.exec failed: ${errorMessage(err)}`),
            );
          }
        }
        if (kindLower === "fs.read") {
          const sandboxRoot = typeof p.sandboxRoot === "string" ? p.sandboxRoot : "";
          const rawPath = typeof dispatch?.spec?.path === "string" ? dispatch.spec.path : "";
          if (!sandboxRoot || !rawPath) {
            return Promise.reject(
              new Error(
                "HZ_PRECONDITION_FAILED: effect.execute fs.read requires sandboxRoot and dispatch.spec.path",
              ),
            );
          }
          let candidate: string;
          try {
            candidate = pathInsideSandbox(sandboxRoot, rawPath, "fs.read");
          } catch (err) {
            return Promise.reject(err instanceof Error ? err : new Error(errorMessage(err)));
          }
          try {
            const bytes = readFileSync(candidate);
            const contentDigest = createHash("sha256").update(bytes).digest("hex");
            const result: KernelRequestMap["effect.execute"]["result"] = {
              verdict: "settled",
              effectId,
              phases: ["allow", "execute", "observe"],
              contentDigest,
              readPath: candidate,
            };
            return Promise.resolve(result) as unknown as Promise<KernelRequestMap[M]["result"]>;
          } catch (err) {
            return Promise.reject(
              new Error(`HZ_PRECONDITION_FAILED: effect.execute fs.read failed: ${errorMessage(err)}`),
            );
          }
        }
        const hermetic = new Set(["pure", "echo", "test"]);
        if (!hermetic.has(kindLower)) {
          return Promise.reject(
            new Error(
              `HZ_PRECONDITION_FAILED: effect.execute dispatch kind "${kind}" is unknown; only hermetic pure/echo/test/fs.read/fs.write/fs.edit/shell.exec (with sandboxRoot) are supported`,
            ),
          );
        }
        if (typeof p.sandboxRoot === "string" && p.sandboxRoot) {
          return Promise.reject(
            new Error(
              "HZ_PRECONDITION_FAILED: effect.execute sandboxRoot is only valid for fs.read, fs.write, fs.edit, and shell.exec",
            ),
          );
        }
        const result: KernelRequestMap["effect.execute"]["result"] = {
          verdict: "settled",
          effectId,
          phases: ["allow", "execute", "observe"],
          ...(kindLower === "echo" && typeof dispatch?.spec?.echo === "string"
            ? { echo: dispatch.spec.echo }
            : {}),
        };
        return Promise.resolve(result) as unknown as Promise<KernelRequestMap[M]["result"]>;
      }
      case "effect.reconcile": {
        const reconcile = p as KernelRequestMap["effect.reconcile"]["params"];
        const phases = Array.isArray(reconcile.phases) ? reconcile.phases : [];
        const hasAllow = phases.includes("allow");
        const hasExecute = phases.includes("execute");
        const hasObserve = phases.includes("observe");
        if (!hasAllow || !hasExecute || !hasObserve) {
          return Promise.resolve({ verdict: "unknown" }) as unknown as Promise<KernelRequestMap[M]["result"]>;
        }
        const receiptId = typeof reconcile.receiptId === "string" ? reconcile.receiptId : "";
        const receiptSeq = reconcile.receiptSeq;
        if (!receiptId || receiptSeq === undefined) {
          return Promise.resolve({ verdict: "unknown" }) as unknown as Promise<KernelRequestMap[M]["result"]>;
        }
        if (
          reconcile.resultDigestStable === false ||
          reconcile.postimageMissing === true ||
          reconcile.postimageObservationStable === false
        ) {
          return Promise.resolve({ verdict: "unknown" }) as unknown as Promise<KernelRequestMap[M]["result"]>;
        }
        return Promise.resolve({ verdict: "settled" }) as unknown as Promise<KernelRequestMap[M]["result"]>;
      }
      default:
        return Promise.reject(new Error(`unsupported kernel method: ${String(method)}`));
    }
  }

  /** Trusted transport when possible, local fallback otherwise. */
  private async rpc<M extends KernelMethod>(
    method: M,
    params: KernelRequestMap[M]["params"],
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<KernelRequestMap[M]["result"]> {
    if (signal?.aborted) {
      const reasonText =
        signal.reason instanceof Error
          ? signal.reason.message
          : typeof signal.reason === "string" && signal.reason.trim() !== ""
            ? signal.reason.trim()
            : "caller aborted";
      throw new KernelRefusal(`kernel call ${method} aborted before dispatch (${reasonText})`);
    }
    // The parent may issue client-observed receipts. The Rust OwnerLog issues
    // independently observed effect receipts internally; raw NDJSON callers
    // cannot forge either class on the product-bound transport.
    const authMethod = method === "guard.lease" || method === "guard.grant" ||
      method === "guard.allowlist.amend" || method === "receipt.issue" ||
      method === "effect.owner.recover";
    if (this.modeValue === "trusted" && (this.child || this.socket) && !this.closed) {
      try {
        if (authMethod && !this.#controlSecret) {
          throw new KernelRefusal("HZ_PRECONDITION_FAILED: trusted kernel parent credential unavailable");
        }
        const remoteParams = authMethod
          ? ({ ...params, approvalProof: this.#controlSecret } as KernelRequestMap[M]["params"])
          : params;
        return await this.callRemote(method, remoteParams, timeoutMs ?? this.timeoutMs, signal);
      } catch (err) {
        // A refusal is an answer, not a transport failure: surface it and leave
        // the mode alone. Everything else may fall back to the local kernel.
        if (err instanceof KernelRefusal) throw err;
        const killResult = await this.fallBack(`kernel call ${method} failed: ${errorMessage(err)}`);
        this.capture(`${method}: ${errorMessage(err)}`);
        const killTag = killResult.confirmed ? "" : " [child_termination=UNKNOWN]";
        if (method === "effect.execute") {
          // This request may have executed before transport failed. A local
          // replay is a second mutation that bypasses OwnerLog; refuse it.
          const refusal = new KernelRefusal(
            `HZ_PRECONDITION_FAILED: effect.execute transport lost after dispatch; outcome UNKNOWN, local replay refused${killTag}`,
          );
          refusal.outcome = killResult.outcome;
          refusal.killConfirmed = killResult.confirmed;
          throw refusal;
        }
        if (method === "log.append") {
          // The trusted Rust kernel may still be live or may have committed
          // this append before transport timed out/failed; falling back to the
          // unlocked TS LocalKernel would risk dual-writing the same JSONL log.
          const refusal = new KernelRefusal(
            `HZ_PRECONDITION_FAILED: log.append transport lost after dispatch (${errorMessage(err)}); outcome UNKNOWN, local fallback refused${killTag}`,
          );
          refusal.outcome = killResult.outcome;
          refusal.killConfirmed = killResult.confirmed;
          throw refusal;
        }
        if (authMethod) {
          const refusal = new KernelRefusal(
            `HZ_PRECONDITION_FAILED: trusted kernel authorization channel lost; local permission or receipt mint refused${killTag}`,
          );
          refusal.outcome = killResult.outcome;
          refusal.killConfirmed = killResult.confirmed;
          throw refusal;
        }
      }
    }
    if (method === "log.append" && this.lostTrustedKernel) {
      throw new KernelRefusal(
        "HZ_PRECONDITION_FAILED: trusted kernel log channel lost; outcome UNKNOWN, local unlocked log.append refused",
      );
    }
    if (authMethod) {
      if (this.lostTrustedKernel) {
        throw new KernelRefusal(
          "HZ_PRECONDITION_FAILED: trusted kernel authorization channel unavailable; local permission or receipt mint refused",
        );
      }
      if (
        this.modeValue !== "trusted" &&
        process.env.HZ_EFFECT_HOST_KERNEL?.trim().toLowerCase() === "require"
      ) {
        throw new KernelRefusal(
          "HZ_PRECONDITION_FAILED: HZ_EFFECT_HOST_KERNEL=require forbids local permission or receipt mint without trusted Rust kernel",
        );
      }
    }
    return this.callLocal(method, params);
  }

  /* --------------------------- Public kernel API --------------------------- */

  async ping(): Promise<KernelRequestMap["ping"]["result"]> {
    return this.rpc("ping", {});
  }

  /** Group G: bounded, content-free loopback diagnostic status (read-only). */
  async doctorStatusz(): Promise<KernelRequestMap["doctor.statusz"]["result"]> {
    return this.rpc("doctor.statusz", {});
  }

  /** Append one event; the log assigns seq, prevHash and hash. */
  async appendEvent(stream: string, seed: EventSeed): Promise<EventEnvelope> {
    if (stream.startsWith("owner:")) {
      throw new Error("HZ_PRECONDITION_FAILED: owner event streams are kernel-only");
    }
    return this.rpc("log.append", { stream, event: seed });
  }

  async readEvents(stream: string, fromSeq?: number, limit?: number): Promise<EventEnvelope[]> {
    const result = await this.rpc("log.read", { stream, fromSeq, limit });
    return result?.events ?? [];
  }

  async verifyEventChain(stream: string): Promise<{ ok: boolean; count: number; brokenAt?: number }> {
    return this.rpc("log.verify", { stream });
  }

  async issueReceipt(input: ReceiptInput): Promise<Receipt> {
    return this.rpc("receipt.issue", input);
  }

  async verifyReceipts(): Promise<{ ok: boolean; count: number; brokenAt?: number }> {
    return this.rpc("receipt.verify", {});
  }

  /**
   * Guard decision, optionally scoped to the session that is asking: an
   * owner-scoped lease only covers a check that carries the same sessionId.
   * The field is additive on the wire (undefined is dropped by JSON.stringify),
   * so a caller without a session keeps the legacy owner-less shape.
   */
  async checkGuard(action: GuardAction, scope?: PolicyScope, leases?: Lease[], sessionId?: string): Promise<GuardDecision> {
    // Sample policy.json digest on every check so mid-session edits surface as
    // hz.policy.revision.changed even when the trusted Rust path answers (447).
    this.local.samplePolicyRevision();
    // Structural, before any guard.check request: the trusted transport must
    // refuse a protected fs.write / shell.exec itself, and the Rust kernel
    // refuses it again on its side (defense in depth).
    const refusal = protectedPathRefusal(action, this.stateDir);
    if (refusal !== undefined) throw new Error(refusal);

    // A trusted Rust OwnerLog UNKNOWN is an authorization barrier for the
    // ambient Bun paths as well as for direct effect.execute. This is a
    // *preflight*, not an atomic Bun admit/execute transaction: no claim that
    // default Bun tools are kernel-owned. Refuse if the owner/receipt chain
    // cannot be verified (never interpret a read error as a clean ledger).
    if (["fs.write", "shell.exec", "net.fetch", "spawn", "mcp.invoke"].includes(action.kind)) {
      if (this.lostTrustedKernel) {
        return {
          decision: "deny",
          reason: "HZ_PRECONDITION_FAILED: OwnerLog unavailable after trusted kernel loss; mutation refused",
        };
      }
      if (this.modeValue === "trusted") {
        try {
          const due = Date.now() - this.lastOwnerVerifyAt >= this.ownerVerifyIntervalMs;
          const status = due ? await this.ownerVerify() : await this.ownerStatus();
          if (due) this.lastOwnerVerifyAt = Date.now();
          if (status.blocked) {
            return {
              decision: "deny",
              reason: `HZ_PRECONDITION_FAILED: OwnerLog UNKNOWN (${status.unresolved} unresolved effect(s)); mutation refused`,
            };
          }
        } catch (err) {
          return {
            decision: "deny",
            reason: `HZ_PRECONDITION_FAILED: OwnerLog verification unavailable; mutation refused: ${errorMessage(err)}`,
          };
        }
      }
    }
    const decision = await this.rpc(
      "guard.check",
      { action, scope, leases, sessionId } as unknown as KernelRequestMap["guard.check"]["params"],
    );
    return applyGuardG1Wire(decision as GuardDecision);
  }

  /**
   * Consume a pending policy digest change observed on the last checkGuard
   * sample (ruling 447). Callers emit `hz.policy.revision.changed` when set.
   */
  drainPolicyRevisionChange():
    | { previousRevision: string; newRevision: string; digest: string }
    | undefined {
    return this.local.drainPolicyRevisionChange();
  }

  /**
   * Mint a lease. With a sessionId the lease is owned by that session (a
   * subagent child's checks, carrying another id, will not see it); without
   * one it keeps the legacy owner-less shape. Both transports accept the
   * additive field.
   */
  async makeLease(
    kind: GuardKind,
    pattern: string,
    ttlMs: number,
    sessionId?: string,
    opts?: LeaseMintOpts,
  ): Promise<Lease> {
    assertHumanApprovalPathAttestationForMint(opts);
    assertHumanCryptoSigForMint(opts, { kind, target: pattern, sessionId, ttlMs });
    return this.rpc("guard.lease", {
      kind,
      pattern,
      ttlMs,
      sessionId,
      ...(opts?.principal === HUMAN_APPROVAL_PRINCIPAL ? { principal: HUMAN_APPROVAL_PRINCIPAL } : {}),
      ...(typeof opts?.humanSig === "string" ? { humanSig: opts.humanSig } : {}),
      ...(typeof opts?.humanPubKeyHex === "string" ? { humanPubKeyHex: opts.humanPubKeyHex } : {}),
      ...(typeof opts?.humanNonce === "string" ? { humanNonce: opts.humanNonce } : {}),
      ...(typeof opts?.humanIssuedAt === "number" ? { humanIssuedAt: opts.humanIssuedAt } : {}),
      ...(typeof opts?.intentDigest === "string" ? { intentDigest: opts.intentDigest } : {}),
    } as unknown as KernelRequestMap["guard.lease"]["params"]);
  }

  /**
   * Mint a session grant — the ruling-32 shape of "always". One-use leases are
   * the lease table's business; a grant only ever answers a check that would
   * otherwise `ask`, by minting a fresh bound lease for that exact effect. Both
   * transports accept the additive field.
   */
  async makeGrant(
    kind: GuardKind,
    pattern: string,
    ttlMs: number,
    sessionId?: string,
    opts?: LeaseMintOpts,
  ): Promise<Lease> {
    assertHumanApprovalPathAttestationForMint(opts);
    assertHumanCryptoSigForMint(opts, { kind, target: pattern, sessionId, ttlMs });
    const grant = await this.rpc("guard.grant", {
      kind,
      pattern,
      ttlMs,
      sessionId,
      ...(opts?.principal === HUMAN_APPROVAL_PRINCIPAL ? { principal: HUMAN_APPROVAL_PRINCIPAL } : {}),
      ...(typeof opts?.humanSig === "string" ? { humanSig: opts.humanSig } : {}),
      ...(typeof opts?.humanPubKeyHex === "string" ? { humanPubKeyHex: opts.humanPubKeyHex } : {}),
      ...(typeof opts?.humanNonce === "string" ? { humanNonce: opts.humanNonce } : {}),
      ...(typeof opts?.humanIssuedAt === "number" ? { humanIssuedAt: opts.humanIssuedAt } : {}),
      ...(typeof opts?.intentDigest === "string" ? { intentDigest: opts.intentDigest } : {}),
    } as unknown as KernelRequestMap["guard.grant"]["params"]);
    this.local.adoptGrantMirror(grant);
    return grant;
  }

  /**
   * Display-only grant TTL from the mirrored local table (not an RPC query).
   * Trusted-kernel-only grants unknown to the mirror return undefined — honest partial.
   */
  activeGrantExpiryForAction(action: GuardAction, sessionId?: string): string | undefined {
    return this.local.activeGrantExpiryForAction(action, sessionId);
  }

  /**
   * Grant covering an action: local mirror first, then `guard.grant.query` on the
   * trusted kernel when the mirror missed (e.g. grant minted only in the child).
   */
  async queryActiveGrantForAction(action: GuardAction, sessionId?: string): Promise<Lease | undefined> {
    const mirrored = this.local.activeGrantForAction(action, sessionId);
    if (mirrored) return mirrored;
    if (this.modeValue !== "trusted") return undefined;
    try {
      const res = await this.rpc("guard.grant.query", {
        action,
        sessionId,
      } as KernelRequestMap["guard.grant.query"]["params"]);
      const grant = res.grant;
      if (grant) {
        this.local.adoptGrantMirror(grant);
        return grant;
      }
    } catch {
      /* honest partial — approval still works without TTL tick */
    }
    return undefined;
  }

  async sandboxReport(
    mode: KernelRequestMap["sandbox.report"]["params"]["mode"],
    opts: { allowPartial?: boolean; sandboxPermissions?: KernelRequestMap["sandbox.report"]["params"]["sandboxPermissions"]; justification?: string } = {},
  ): Promise<KernelRequestMap["sandbox.report"]["result"]> {
    return this.rpc("sandbox.report", { mode, ...opts });
  }

  /** R170 precursor: kernel-owned, durable cross-process admission status; no local stand-in. */
  async ownerStatus(): Promise<KernelRequestMap["effect.owner.status"]["result"]> {
    return this.rpc("effect.owner.status", {});
  }

  /** Verify the independent owner EventLog and shared receipts chain. */
  async ownerVerify(): Promise<KernelRequestMap["effect.owner.verify"]["result"]> {
    return this.rpc("effect.owner.verify", {});
  }

  /** Independent read of latest settled file postimages, not historic state. */
  async ownerPostimageVerify(): Promise<KernelRequestMap["effect.owner.postimage.verify"]["result"]> {
    return this.rpc("effect.owner.postimage.verify", {});
  }

  /** Recover prepare-only crash, attested abandon, or observe-settle (**349** / **655** / **714**). */
  async ownerRecover(
    effectId: string,
    opts?: KernelRequestMap["effect.owner.recover"]["params"],
  ): Promise<KernelRequestMap["effect.owner.recover"]["result"]> {
    return this.rpc("effect.owner.recover", {
      effectId,
      ...opts,
    });
  }

  /** Kernel hermetic effect.execute, now with default-on Rust OwnerLog for supported mutations. */
  async executeEffect(
    params: KernelRequestMap["effect.execute"]["params"],
    opts?: { signal?: AbortSignal },
  ): Promise<KernelRequestMap["effect.execute"]["result"]> {
    const kind = params.dispatch?.kind?.trim().toLowerCase() ?? "";
    const mutating = !["pure", "echo", "test", "fs.read"].includes(kind);
    if (mutating && this.lostTrustedKernel) {
      throw new KernelRefusal(
        "HZ_PRECONDITION_FAILED: trusted kernel was lost; effect outcome UNKNOWN, local mutation refused",
      );
    }
    if (mutating && this.modeValue !== "trusted" &&
        process.env.HZ_EFFECT_HOST_KERNEL?.trim().toLowerCase() === "require") {
      throw new KernelRefusal(
        "HZ_PRECONDITION_FAILED: HZ_EFFECT_HOST_KERNEL=require needs a trusted Rust kernel; Bun mutation refused",
      );
    }
    // Give effect.execute enough RPC headroom for real disk fsyncs on Windows
    // and long-running shell.exec commands so the 5s default ping timeout never
    // falsely drops the trusted kernel channel mid-effect.
    const specTimeout = typeof params.dispatch?.spec?.timeoutMs === "number" && Number.isFinite(params.dispatch.spec.timeoutMs)
      ? Math.max(0, params.dispatch.spec.timeoutMs)
      : 0;
    const effectTimeoutMs =
      kind === "shell.exec"
        ? Math.max(this.timeoutMs, specTimeout > 0 ? specTimeout + 15_000 : 120_000)
        : Math.max(this.timeoutMs, 30_000);
    return this.rpc("effect.execute", params, effectTimeoutMs, opts?.signal);
  }

  /** EffectHost settle mirror (ruling **261**); TS verdict remains authoritative on failure. */
  async reconcileEffect(
    params: KernelRequestMap["effect.reconcile"]["params"],
  ): Promise<KernelRequestMap["effect.reconcile"]["result"]> {
    return this.rpc("effect.reconcile", params);
  }

  /**
   * R170 cross-process reconcile barrier query (`reconcile.gate` RPC).
   * Falls back gracefully to `{ blocked: false, unresolvedCount: 0, unresolvedIds: [] }`
   * when talking to an older kernel binary that does not implement `reconcile.gate`
   * or when running on `LocalKernel`.
   */
  /** Offload workspace glob to the Rust kernel when running in trusted mode. */
  async fastGlob(params: {
    root: string;
    pattern?: string;
    maxResults?: number;
  }): Promise<{ matches: string[]; count: number; truncated: boolean } | undefined> {
    if (this.mode !== "trusted") return undefined;
    try {
      return await this.rpc("fs.glob", params);
    } catch {
      return undefined;
    }
  }

  /** Offload workspace literal/case-insensitive grep to the Rust kernel when trusted. */
  async fastGrep(params: {
    root: string;
    query: string;
    glob?: string;
    caseSensitive?: boolean;
    maxResults?: number;
  }): Promise<{ matches: Array<{ path: string; line: number; text: string }>; count: number; truncated: boolean } | undefined> {
    if (this.mode !== "trusted") return undefined;
    try {
      return await this.rpc("fs.grep", params);
    } catch {
      return undefined;
    }
  }

  /** Offload fuzzy/relative-indent/unicode-fold edit repair to Rust kernel when trusted. */
  async editRepair(params: {
    content: string;
    oldString: string;
    newString?: string;
  }): Promise<{ matched: boolean; start?: number; end?: number; replacement?: string; reason?: string } | undefined> {
    if (this.mode !== "trusted") return undefined;
    try {
      return await this.rpc("fs.edit_ladder", params);
    } catch {
      return undefined;
    }
  }

  async checkReconcileBarrier(): Promise<ReconcileBarrierStatus> {
    const fallback: ReconcileBarrierStatus = {
      blocked: false,
      unresolvedCount: 0,
      unresolvedIds: [],
    };
    const strictBarrier = process.env.HZ_R170_SQLITE_BARRIER !== "0";
    if (this.modeValue !== "trusted" || (!this.child && !this.socket) || this.closed) {
      return this.local.checkReconcileBarrier();
    }
    try {
      const raw = (await this.callRemote(
        "reconcile.gate",
        {},
      )) as unknown as Partial<ReconcileBarrierStatus> | null | undefined;
      if (!raw || typeof raw !== "object") {
        if (strictBarrier) {
          return {
            blocked: true,
            unresolvedCount: 0,
            unresolvedIds: [],
            reason: "reconcile.gate RPC returned invalid response",
          };
        }
        return fallback;
      }
      const unresolvedIds = Array.isArray(raw.unresolvedIds)
        ? raw.unresolvedIds.filter((id): id is string => typeof id === "string")
        : [];
      const unresolvedCount =
        typeof raw.unresolvedCount === "number" && Number.isFinite(raw.unresolvedCount)
          ? raw.unresolvedCount
          : unresolvedIds.length;
      return {
        blocked: Boolean(raw.blocked),
        unresolvedCount,
        unresolvedIds,
        ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
      };
    } catch (err) {
      if (strictBarrier) {
        return {
          blocked: true,
          unresolvedCount: 0,
          unresolvedIds: [],
          reason: `reconcile.gate RPC error: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      return fallback;
    }
  }

  /**
   * Release this client. In detach mode (`HZ_KERNEL_DETACH` / `HZ_KERNEL_SOCKET`)
   * the kernel orphan is left listening for H-29 reattach; otherwise the child
   * is SIGTERM/SIGKILL'd.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const call of pending) {
      clearTimeout(call.timer);
      call.cleanup?.();
      call.reject(new Error("kernel client closed"));
    }
    await this.disconnectTransport({ killOrphan: !this.detachSurvive });
    this.closeWindowsControlServer();
    // A launch that never consumed its credential must not leave it behind.
    if (this.windowsLaunchControlFile !== undefined) {
      safeUnlink(this.windowsLaunchControlFile);
      this.windowsLaunchControlFile = undefined;
    }
    await this.local.close();
  }
}
