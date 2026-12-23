/**
 * native-bridge.ts — Capability-detected bridge to the unprivileged Rust
 * `hz-natives` sidecar (`natives/`): native `grep-searcher` + `ignore` search
 * and native `tree-sitter` AST parsing (Rust, TS/TSX, JS, Python, Go).
 *
 * Keeps `hz-kernel` completely free of C/FFI parsers and `app/package.json` at
 * zero runtime dependencies. Every invocation runs through `spawnOwned` under
 * caller-checked `fs.read` guard.
 */

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { spawnOwned } from "./owned-spawn";

export type NativeGrepMatch = {
  file: string;
  line: number;
  text: string;
};

export type NativeGrepResult = {
  ok: true;
  engine: "hz-natives:grep-searcher";
  count: number;
  truncated: boolean;
  matches: NativeGrepMatch[];
};

export type NativeAstSymbol = {
  file: string;
  name: string;
  kind: string;
  line: number;
  end_line: number;
  signature: string;
};

export type NativeAstOutlineResult = {
  ok: true;
  engine: "hz-natives:tree-sitter";
  language: string;
  file: string;
  count: number;
  symbols: NativeAstSymbol[];
};

export type NativeAstSymbolsResult = {
  ok: true;
  engine: "hz-natives:tree-sitter";
  filesParsed: number;
  count: number;
  symbols: NativeAstSymbol[];
};

const DEFAULT_TIMEOUT_MS = 20_000;

/** Locate the compiled `hz-natives` binary (env override or repo `natives/target/release`). */
export function detectHzNatives(repoHint?: string): string | null {
  const envBin = process.env.HZ_NATIVES_BIN?.trim();
  if (envBin && existsSync(envBin)) return envBin;

  const exeName = process.platform === "win32" ? "hz-natives.exe" : "hz-natives";
  const candidates: string[] = [];
  if (repoHint) {
    candidates.push(path.join(repoHint, "natives", "target", "release", exeName));
    candidates.push(path.join(repoHint, "natives", "target", "debug", exeName));
  }
  const moduleRoot = path.resolve(((import.meta as { dir?: string }).dir ?? path.dirname(fileURLToPath(import.meta.url))), "..", "..", "..");
  candidates.push(path.join(moduleRoot, "natives", "target", "release", exeName));
  candidates.push(path.join(moduleRoot, "natives", "target", "debug", exeName));

  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  const onPath = Bun.which(exeName);
  return typeof onPath === "string" && onPath !== "" ? onPath : null;
}

async function execNativeJson<T>(
  exe: string,
  args: string[],
  stateDir: string,
  label: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<T | null> {
  let proc: Awaited<ReturnType<typeof spawnOwned>>["proc"];
  try {
    ({ proc } = await spawnOwned([exe, ...args], {
      stateDir,
      label,
      stdio: { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
      longLived: false,
    }));
  } catch {
    return null;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outPromise = new Response(proc.stdout).text();
    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          // ignore
        }
        resolve(null);
      }, timeoutMs);
    });
    const raw = await Promise.race([outPromise, timeoutPromise]);
    if (timer) clearTimeout(timer);
    if (raw === null || raw.trim() === "") return null;
    const parsed = JSON.parse(raw.trim()) as { ok?: boolean } & T;
    if (!parsed || parsed.ok !== true) return null;
    return parsed as T;
  } catch {
    if (timer) clearTimeout(timer);
    return null;
  }
}

export async function runNativeGrep(opts: {
  root: string;
  pattern: string;
  glob?: string;
  maxResults?: number;
  stateDir: string;
  exe?: string;
}): Promise<NativeGrepResult | null> {
  const exe = opts.exe ?? detectHzNatives(opts.root);
  if (!exe) return null;
  const args = ["grep", "--root", opts.root, "--pattern", opts.pattern];
  if (opts.glob) args.push("--glob", opts.glob);
  if (typeof opts.maxResults === "number") args.push("--max", String(opts.maxResults));
  return execNativeJson<NativeGrepResult>(exe, args, opts.stateDir, "natives:grep");
}

export async function runNativeAstOutline(opts: {
  file: string;
  stateDir: string;
  exe?: string;
}): Promise<NativeAstOutlineResult | null> {
  const exe = opts.exe ?? detectHzNatives();
  if (!exe) return null;
  return execNativeJson<NativeAstOutlineResult>(
    exe,
    ["ast-outline", "--file", opts.file],
    opts.stateDir,
    "natives:ast-outline",
  );
}

export async function runNativeAstSymbols(opts: {
  root: string;
  query?: string;
  maxResults?: number;
  stateDir: string;
  exe?: string;
}): Promise<NativeAstSymbolsResult | null> {
  const exe = opts.exe ?? detectHzNatives(opts.root);
  if (!exe) return null;
  const args = ["ast-symbols", "--root", opts.root];
  if (opts.query) args.push("--query", opts.query);
  if (typeof opts.maxResults === "number") args.push("--max", String(opts.maxResults));
  return execNativeJson<NativeAstSymbolsResult>(exe, args, opts.stateDir, "natives:ast-symbols");
}
