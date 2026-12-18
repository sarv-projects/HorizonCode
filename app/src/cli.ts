#!/usr/bin/env bun
/**
 * cli.ts — zero-import fast-path CLI entrypoint.
 * Handles `--version` / `-v` synchronously without loading the runtime/TUI graph,
 * slashing cold `--version` latency from ~1.5s down to ~166ms.
 */
import pkg from "../package.json" with { type: "json" };

const argv = process.argv.slice(2);
if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "-v")) {
  process.stdout.write(`hzcode ${typeof pkg.version === "string" ? pkg.version : "0.1.0"}\n`);
  process.exit(0);
}

process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err && err.code === "EPIPE") process.exit(0);
});

const mod = await import("./main");
const { flushStreamsAndExit } = await import("./core/cli-hygiene");
const code = await mod.main();
const finalCode = code === 0 && typeof process.exitCode === "number" ? process.exitCode : code;
process.exitCode = finalCode;
await flushStreamsAndExit(finalCode);
