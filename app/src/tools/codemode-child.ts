/**
 * codemode-child.ts — the program runner behind the `code_mode` tool.
 *
 * Protocol (NDJSON over stdio, deliberately tiny; `<key>` is a frame key — see
 * the boundary note below):
 *   child  -> parent  <bootstrap> {"hello":{"frameKey":"<64 hex>"}}      once, at load
 *   parent -> child   {"init":{"code":"..."}}                           once, after the handshake
 *   child  -> parent  <run key> {"rpc":"tool.call","rpcId":N,"name":..,"args":{..}}
 *   parent -> child   {"rpcId":N,"result":{"ok":..,"output":..,"error":..}}
 *   child  -> parent  <run key> {"log":"..."}                             console output
 *   child  -> parent  <run key> {"done":true,"result":<json>}             exactly once, last
 *   child  -> parent  <run key> {"done":false,"error":"..."}              on a program error
 *
 * Control-frame boundary. Every frame this shim sends is one line of
 * `<key> <json>`: a per-run key, a single space, then JSON. The parent treats
 * only key-prefixed lines as control frames; every other line — whoever wrote
 * it, and whatever it contains — is ordinary program output. A program that
 * logs a frame-shaped object, calls process.stdout.write('{"done":true}'), or
 * writes to fd 1 itself therefore cannot end the run early or invent a result:
 * without the key those bytes are output, not a frame. Frames go through the
 * stdout writer captured at load time, so replacing process.stdout.write later
 * cannot silence or redirect the control channel either — and through the
 * serializer and object primitives captured at load time too, so replacing
 * JSON.stringify (or adding an `Object.prototype.toJSON`) cannot rewrite what a
 * frame *says* either.
 *
 * Two keys, and why:
 *   - The BOOTSTRAP nonce arrives in the environment (HZ_CODEMODE_FRAME_KEY),
 *     is read and deleted here BEFORE any model code exists, and frames exactly
 *     one line: the handshake that presents the run key. The parent stops
 *     accepting it the moment that line lands. The bootstrap nonce is
 *     deliberately short-lived because the environment is not a secret store:
 *     the OS keeps the initial environment block readable (on Linux,
 *     /proc/self/environ) for the life of the process.
 *   - The RUN key is generated in this process and lives in closure scope. It
 *     is written only inside the handshake line and never to the environment,
 *     argv or any file, and the parent does not hand the program over until it
 *     has accepted it — so no model code runs, and no byte a program writes is
 *     sent, before the run key is in force.
 *
 * What this does NOT defend against, named rather than implied. The parent
 * starts this process only through a canary-verified `hz-sandbox-exec`
 * (workspace-write Landlock FS fence, seccomp deny-list, rlimits, and
 * network-off where the host permits `unshare`). code_mode refuses to start the
 * runner at all when that canary fails, so this file is never reached by the
 * product path unsandboxed. Inside that OS boundary the program still shares
 * THIS process. The facts below were verified in this runtime rather than
 * assumed; re-check them if the spawn configuration changes.
 *   - Ambient process/Bun access: the program shares this process. It can write
 *     to fd 1 directly (`fs.writeSync(1, ...)`) — those bytes are output, never
 *     frames — and it can read its own stdin, which is how it sees the parent's
 *     plain-JSON replies (they carry no key) or starves them: a denial that
 *     leaves the run to fail closed rather than complete with a forged result.
 *     It cannot read its own stdout back: a `pipe` stdio is a socketpair in this
 *     runtime, so a direct read fails (EAGAIN/EBADF), a `net.Socket` wrapper
 *     over fd 1 receives nothing, and /proc/self/fd/1 refuses to re-open (ENXIO).
 *     The run key travels on that channel and resists that route; a runtime that
 *     used real pipes would let a program race the parent for its own frame
 *     bytes, which is why tests/core/codemode-frames.test.ts pins "a program
 *     cannot read back what it wrote to fd 1".
 *   - The environment: the bootstrap nonce is delivered in the environment, and
 *     Linux keeps the initial environment block readable (during the whole
 *     process life at /proc/self/environ) even after `delete process.env[...]`
 *     — verified in this runtime, and docs/28 ruling 25 records the same fact.
 *     The nonce is therefore treated as *readable*, not secret: it
 *     authenticates exactly one line (the handshake) and is retired the moment
 *     the parent accepts it, so a replay with the recovered nonce is ignored by
 *     the parent (tests/core/codemode-frames.test.ts pins the replay). The run
 *     key never enters the environment, argv or any file.
 *   - In-process reflection: the run key lives in this process's memory, so a
 *     runtime facility that can inspect live frames or module scope could
 *     recover it. Only process isolation closes that (NF-016).
 *   - Inside the sandbox: the program may still touch the workspace filesystem
 *     and consume CPU directly, and the in-process reflection above still sees
 *     the run key. The bridge polices tool use; the OS sandbox bounds ambient
 *     filesystem/process access, and network is off where the host permits
 *     network namespaces. Neither mechanism makes the frame key a memory secret.
 *
 * The user program is one async function body: `tools.call(name, args)` is the
 * bridge back to the parent (which enforces the guard, approvals and receipts),
 * `console` output streams to the parent as log frames, and the function's
 * return value becomes the result. The child never knows which tools exist: the
 * parent answers every call, including "unknown tool".
 */

import { randomBytes } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, writeSync } from "node:fs";

interface RpcResult {
  ok: boolean;
  output: string;
  error?: string;
  value?: unknown;
}

const LOG_CAP = 20000;

/* ------------------------------ frame key ------------------------------ */

/**
 * Kept in step with codemode.ts. The two processes share no module on purpose:
 * this file runs at import time (it reads the environment and writes the
 * handshake), so codemode.ts must never import it.
 */
const FRAME_KEY_ENV = "HZ_CODEMODE_FRAME_KEY";
const FRAME_KEY_BYTES = 32;
const FRAME_KEY_RE = /^[0-9a-f]{64}$/;

/** 32 random bytes as lowercase hex: 64 characters, no space, no newline. */
function newFrameKey(): string {
  return randomBytes(FRAME_KEY_BYTES).toString("hex");
}

/** The stdout writer, captured before model code (or anything else) can replace it. */
type StdoutWrite = (text: string, callback?: () => void) => unknown;
const writeStdout = process.stdout.write.bind(process.stdout) as unknown as StdoutWrite;

/**
 * The frame path's primitives, captured at load, before any model code exists.
 *
 * The program runs in this process, so every global here is writable by it: a
 * program that replaces `JSON.stringify` before the shim emits its done frame
 * could otherwise turn a thrown error into a validly keyed forged `done:true`
 * (the wave-13 audit repro). The frame path uses these captured references
 * exclusively. The envelope is additionally built on a NULL prototype so an
 * `Object.prototype.toJSON` added by the program cannot rewrite the frame's own
 * fields (`done`, `error`, `log`, …) — it can only shape the payload it carries,
 * which is the program's own data either way.
 */
const stringify = JSON.stringify;
const parseJson = JSON.parse;
const createObject = Object.create;
const objectKeys = Object.keys;

/**
 * The JSON body of one control frame, serialized with the captured primitives.
 *
 * A serialization failure (even the captured `stringify` can throw on a hostile
 * payload) falls back to a minimal hand-built body that reports the run as
 * FAILED: the one outcome a program must never be able to produce by corrupting
 * the serializer is a success. The fallback interpolates no program-controlled
 * text, so it needs no escaping.
 */
function frameJson(message: Record<string, unknown>): string {
  try {
    const envelope = createObject(null) as Record<string, unknown>;
    for (const key of objectKeys(message)) envelope[key] = message[key];
    const text = stringify(envelope);
    if (typeof text === "string" && text.startsWith("{") && text.endsWith("}")) return text;
  } catch {
    /* fall through to the minimal body */
  }
  return '{"done":false,"error":"frame serialization failed"}';
}

/**
 * The last byte the program wrote to stdout (undefined: nothing written yet).
 * The tracking wrapper below keeps it current; a control frame after a write
 * that did not end with a newline is then prefixed with one, so the parent can
 * never see the program's bytes and the frame glue into one line. (A program
 * that replaces process.stdout.write, or writes to fd 1 directly, stops the
 * tracking — the parent's key-anchored frame detection still finds the frame.)
 */
let lastStdoutByte: string | undefined;

try {
  const trackingWrite = (chunk: unknown, ...rest: unknown[]): boolean => {
    if (typeof chunk === "string") {
      if (chunk.length > 0) lastStdoutByte = chunk[chunk.length - 1] as string;
    } else if (ArrayBuffer.isView(chunk)) {
      const bytes = chunk as unknown as Uint8Array;
      if (bytes.length > 0) lastStdoutByte = String.fromCharCode(bytes[bytes.length - 1] as number);
    }
    return (writeStdout as unknown as (...args: unknown[]) => boolean)(chunk, ...rest);
  };
  process.stdout.write = trackingWrite as unknown as typeof process.stdout.write;
} catch {
  /* an unwritable process.stdout: frames still go through the captured writer */
}

// Read the bootstrap nonce, then scrub it: both happen before any model code.
const bootstrapKey = process.env[FRAME_KEY_ENV] ?? "";
delete process.env[FRAME_KEY_ENV];

if (!FRAME_KEY_RE.test(bootstrapKey)) {
  // Started without the key its parent passes: refuse rather than run a program
  // whose frames the parent could never authenticate. writeSync so the message
  // is in the pipe before the exit, and a plain stderr line: stderr carries no
  // control frames in either direction.
  try {
    writeSync(
      2,
      `codemode-child: ${FRAME_KEY_ENV} is missing or malformed; refusing to run ` +
        "(this runner is only started by the code_mode tool)\n",
    );
  } catch {
    /* stderr gone: the exit status still refuses the run */
  }
  process.exit(3);
}

/** This run's frame key: in-process only (see the boundary note above). */
const runKey = newFrameKey();

/** One control frame: `<key> <json>`, through the captured writer and serializer. */
function writeFrame(message: Record<string, unknown>, key: string = runKey): void {
  try {
    const prefix = lastStdoutByte !== undefined && lastStdoutByte !== "\n" ? "\n" : "";
    writeStdout(`${prefix}${key} ${frameJson(message)}\n`);
    lastStdoutByte = "\n";
  } catch {
    /* parent gone; the exit below will finish the job */
  }
}

// Present the run key before anything else can write. The parent answers with
// init — and only then runs the program — so this handshake is always the first
// line this process writes, and the bootstrap nonce has done its whole job.
writeFrame({ hello: { frameKey: runKey } }, bootstrapKey);

/* ------------------------------ stdio ------------------------------ */

let stdinBuffer = "";
let initSeen = false;
const pending = new Map<number, (result: RpcResult) => void>();

function flushAndExit(code: number): void {
  // One last write (through the captured writer), then leave only once the
  // stream has actually drained. `process.stdout.write("", cb)` is NOT a
  // drain barrier under Bun: the callback can run while megabytes queued by a
  // program are still in user space, cutting the final `done` frame in half
  // (a false "exited before finishing" under load). Ending the stream is the
  // real barrier; the timer is only a last-resort escape hatch and deliberately
  // outlasts a 20 MB flood. The parent's timeout/kill and the owner-death
  // supervisor remain the primary bounds.
  const done = (): void => process.exit(code);
  setTimeout(done, 30_000);
  try {
    const end = (process.stdout as unknown as { end?: (cb?: () => void) => void }).end;
    if (typeof end === "function") {
      end.call(process.stdout, done);
      return;
    }
    writeStdout("", done);
  } catch {
    done();
  }
}

let rpcCounter = 0;

/** Parent RPC round trip (tool.call, kv.get, kv.set). */
function parentRpc(frame: Record<string, unknown>): Promise<RpcResult> {
  const rpcId = rpcCounter + 1;
  rpcCounter = rpcId;
  const promise = new Promise<RpcResult>((resolve) => {
    pending.set(rpcId, resolve);
  });
  writeFrame({ ...frame, rpcId });
  return promise;
}

/** tools.call(name, args) — one request/response round trip with the parent. */
function callTool(name: unknown, args: unknown): Promise<RpcResult> {
  return parentRpc({
    rpc: "tool.call",
    name: typeof name === "string" ? name : String(name ?? ""),
    args: args !== null && typeof args === "object" && !Array.isArray(args) ? args : {},
  });
}

/* ------------------------------ logging ------------------------------ */

let logBytes = 0;
let logTruncated = false;

function fmt(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message;
  try {
    const json = stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}

/** A console line is a tagged control frame to the parent; capped in total. */
function logLine(parts: unknown[]): void {
  if (logBytes >= LOG_CAP) {
    // Name the cap once instead of dropping console output silently.
    if (!logTruncated) {
      logTruncated = true;
      writeFrame({ log: "[truncated]" });
    }
    return;
  }
  const text = parts.map(fmt).join(" ");
  const slice = text.slice(0, LOG_CAP - logBytes);
  logBytes += slice.length + 1;
  writeFrame({ log: slice });
}

const captureConsole = {
  log: (...args: unknown[]) => logLine(args),
  info: (...args: unknown[]) => logLine(args),
  warn: (...args: unknown[]) => logLine(args),
  error: (...args: unknown[]) => logLine(args),
  debug: (...args: unknown[]) => logLine(args),
};

/* ------------------------------ the program ------------------------------ */

function handleLine(line: string): void {
  let message: { init?: { code?: unknown }; rpcId?: unknown; result?: unknown };
  try {
    message = parseJson(line) as typeof message;
  } catch {
    return; // not ours; stay quiet
  }
  if (message === null || typeof message !== "object") return;
  if (message.init && !initSeen) {
    initSeen = true;
    void runProgram(typeof message.init.code === "string" ? message.init.code : "");
    return;
  }
  if (typeof message.rpcId === "number" && message.result !== undefined) {
    const resolve = pending.get(message.rpcId);
    if (resolve) {
      pending.delete(message.rpcId);
      resolve(message.result as RpcResult);
    }
  }
}

type AsyncFnCtor = new (...args: string[]) => (...args: unknown[]) => Promise<unknown>;

/**
 * Session KV bridged to the parent (persists across code_mode runs in a session).
 */
function makeRunKv(): {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
} {
  return {
    async get(key: string): Promise<unknown> {
      const result = await parentRpc({ rpc: "kv.get", key: String(key) });
      if (!result.ok) throw new Error(result.error ?? result.output ?? "kv.get failed");
      return result.value;
    },
    async set(key: string, value: unknown): Promise<void> {
      const result = await parentRpc({ rpc: "kv.set", key: String(key), value });
      if (!result.ok) throw new Error(result.error ?? result.output ?? "kv.set failed");
    },
  };
}

async function runProgram(code: string): Promise<void> {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as AsyncFnCtor;
  let result: unknown;
  try {
    const program = new AsyncFunction("tools", "console", code);
    result = await program({ call: callTool, kv: makeRunKv() }, captureConsole);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    writeFrame({ done: false, error: message });
    flushAndExit(1);
    return;
  }
  let safe: unknown = result === undefined ? null : result;
  try {
    // Captured serializer: the probe must mean what it says even after a
    // program has replaced JSON.stringify (see the frame-path note above).
    stringify(safe);
  } catch {
    safe = "(unserializable result)";
  }
  writeFrame({ done: true, result: safe });
  flushAndExit(0);
}

/* ------------------------------ wiring ------------------------------ */

/**
 * Ruling **1229**: under hz-sandbox-exec Landlock, Node `process.stdin.on("data")`
 * and `Bun.stdin.stream()` / async `fs.read` abort Bun after the handshake.
 * `readSync(0)` survives when stdin is O_NONBLOCK (sandbox sets that before
 * exec — Bun.spawn socketpairs reject `/proc/self/fd/0` reopen with ENXIO;
 * bun:ffi is refused under the sandbox). Poll via setTimeout + a top-level
 * never-settling await (without an active stdin handle, Bun aborts under
 * Landlock when a sync module ends with only timers pending). Outside real
 * Landlock, keep `process.stdin.on` so programs can observe parent replies.
 */
function ingestStdinChunk(chunk: string): void {
  stdinBuffer += chunk;
  let index = stdinBuffer.indexOf("\n");
  while (index >= 0) {
    const line = stdinBuffer.slice(0, index);
    stdinBuffer = stdinBuffer.slice(index + 1);
    if (line.trim() !== "") handleLine(line);
    index = stdinBuffer.indexOf("\n");
  }
}

function onStdinClosed(): void {
  for (const resolve of pending.values()) {
    resolve({ ok: false, output: "tool channel closed", error: "tool channel closed" });
  }
  pending.clear();
  if (!initSeen) flushAndExit(1);
}

/**
 * Real home directory from `/etc/passwd` (readable under Landlock system RO).
 * Do not use `os.homedir()` / `$HOME`: OwnerLog detach scrub sets `HOME` to the
 * workspace cwd, so `$HOME/.bashrc` is inside the fence and never EACCES.
 */
function passwdHome(): string | undefined {
  try {
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (uid === undefined) return undefined;
    const text = readFileSync("/etc/passwd", "utf8");
    for (const line of text.split("\n")) {
      const parts = line.split(":");
      if (parts.length >= 6 && Number(parts[2]) === uid && parts[5]) return parts[5];
    }
  } catch {
    /* passwd unreadable */
  }
  return undefined;
}

/**
 * Real Landlock (not a passthrough shim): `open("<passwd-home>/.bashrc")` is
 * typically EACCES while `/etc/hosts` stays openable via the system RO prefix.
 * Note: `access(2)` can succeed when `open(2)` still EACCES. Fake shims leave
 * the real home openable — keep Node stdin listeners there so programs can
 * still observe parent replies (frame residual).
 */
function realLandlockActive(): boolean {
  if ((process.env.HZ_SANDBOX_FS_ROOT ?? "").trim() === "") return false;
  try {
    closeSync(openSync("/etc/hosts", "r"));
  } catch {
    return false;
  }
  const home = passwdHome();
  if (home === undefined || home === "" || home === "/") return false;
  const homeDot = `${home}/.bashrc`;
  try {
    closeSync(openSync(homeDot, "r"));
    return false;
  } catch (err) {
    const code =
      err !== null && typeof err === "object" && "code" in err
        ? String((err as { code?: unknown }).code ?? "")
        : "";
    return code === "EACCES";
  }
}

if (!realLandlockActive()) {
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    ingestStdinChunk(chunk);
  });
  process.stdin.on("end", onStdinClosed);
} else {
  // setTimeout pump + sync readSync. Under Landlock, a sync module that ends
  // with only timers pending aborts Bun (stdin.on keeps a handle; this path
  // does not) — so park on a never-settling promise until flushAndExit/process.exit.
  const tmp = Buffer.alloc(4096);
  const pump = (): void => {
    try {
      for (;;) {
        let n = 0;
        try {
          n = readSync(0, tmp, 0, tmp.length, null);
        } catch (err) {
          const code =
            err !== null && typeof err === "object" && "code" in err
              ? String((err as { code?: unknown }).code ?? "")
              : "";
          if (code === "EAGAIN" || code === "EWOULDBLOCK") {
            setTimeout(pump, 10);
            return;
          }
          onStdinClosed();
          return;
        }
        if (n === 0) {
          onStdinClosed();
          return;
        }
        ingestStdinChunk(tmp.toString("utf8", 0, n));
      }
    } catch {
      onStdinClosed();
    }
  };
  setTimeout(pump, 0);
  await new Promise<void>(() => {
    /* event-loop keep-alive for Landlock stdin poll */
  });
}
