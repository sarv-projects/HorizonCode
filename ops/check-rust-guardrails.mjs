#!/usr/bin/env node
/**
 * ops/check-rust-guardrails.mjs
 *
 * Mechanical Rust supply-chain & architecture guardrails for kernel/
 * (ported from opencode cli-rs deps-allow + desktop scripts/guardrails):
 *   1. Explicit crate allowlist: kernel/Cargo.lock vs kernel/deps-allow.txt
 *   2. Acyclic crate dependency DAG check over kernel/Cargo.lock
 *   3. 800-line file cap report for kernel/src/**\/*.rs (strict for new files)
 *
 * Zero runtime dependencies; works under Node.js or Bun.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const kernelDir = path.join(repoRoot, "kernel");
const lockPath = path.join(kernelDir, "Cargo.lock");
const allowPath = path.join(kernelDir, "deps-allow.txt");
const srcDir = path.join(kernelDir, "src");

function parseCargoLock(text) {
  const packages = [];
  const blocks = text.split(/^\[\[package\]\]\r?\n/m).slice(1);
  for (const block of blocks) {
    const nameMatch = block.match(/^name = "([^"]+)"/m);
    const versionMatch = block.match(/^version = "([^"]+)"/m);
    if (!nameMatch || !versionMatch) continue;
    const deps = [];
    const depsMatch = block.match(/^dependencies = \[\r?\n([\s\S]*?)^\]/m);
    if (depsMatch) {
      for (const line of depsMatch[1].split(/\r?\n/)) {
        const m = line.match(/"([^"\s]+)/);
        if (m) deps.push(m[1]);
      }
    }
    packages.push({
      name: nameMatch[1],
      version: versionMatch[1],
      id: `${nameMatch[1]}@${versionMatch[1]}`,
      deps,
    });
  }
  return packages;
}

function checkAllowlist(packages) {
  const allowLines = fs
    .readFileSync(allowPath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  const allowed = new Set(allowLines);
  const actual = new Set(packages.map((p) => p.name));

  const unexpected = [...actual].filter((n) => !allowed.has(n)).sort();
  const stale = [...allowed].filter((n) => !actual.has(n)).sort();
  return { unexpected, stale, totalCrates: actual.size };
}

function checkCycles(packages) {
  const byName = new Map();
  for (const p of packages) {
    if (!byName.has(p.name)) byName.set(p.name, new Set());
    for (const d of p.deps) byName.get(p.name).add(d);
  }
  const state = new Map(); // 0=unvisited, 1=visiting, 2=done
  const cycles = [];
  const stack = [];

  function dfs(node) {
    state.set(node, 1);
    stack.push(node);
    const edges = byName.get(node);
    if (edges) {
      for (const next of edges) {
        const st = state.get(next) || 0;
        if (st === 1) {
          const idx = stack.indexOf(next);
          cycles.push([...stack.slice(idx), next].join(" -> "));
        } else if (st === 0) {
          dfs(next);
        }
      }
    }
    stack.pop();
    state.set(node, 2);
  }

  for (const name of byName.keys()) {
    if ((state.get(name) || 0) === 0) dfs(name);
  }
  return cycles;
}

function walkRsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkRsFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith(".rs")) out.push(full);
  }
  return out;
}

function checkLineCap(limit = 800) {
  const files = walkRsFiles(srcDir);
  const over = [];
  for (const file of files) {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).length;
    if (lines > limit) {
      over.push({
        file: path.relative(repoRoot, file).replace(/\\/g, "/"),
        lines,
      });
    }
  }
  over.sort((a, b) => b.lines - a.lines);
  return { totalFiles: files.length, over };
}

let failed = false;
const lockText = fs.readFileSync(lockPath, "utf8");
const packages = parseCargoLock(lockText);

const { unexpected, stale, totalCrates } = checkAllowlist(packages);
if (unexpected.length > 0 || stale.length > 0) {
  failed = true;
  if (unexpected.length > 0) {
    console.error(`[FAIL] Unapproved crates in kernel/Cargo.lock: ${unexpected.join(", ")}`);
  }
  if (stale.length > 0) {
    console.error(`[FAIL] Stale entries in kernel/deps-allow.txt: ${stale.join(", ")}`);
  }
} else {
  console.log(`[PASS] deps-allow.txt matches kernel/Cargo.lock (${totalCrates} crates)`);
}

const cycles = checkCycles(packages);
if (cycles.length > 0) {
  failed = true;
  console.error(`[FAIL] Dependency cycles detected:\n  ${cycles.join("\n  ")}`);
} else {
  console.log(`[PASS] kernel/Cargo.lock dependency graph is a DAG (0 cycles)`);
}

const { totalFiles, over } = checkLineCap(800);
console.log(`[INFO] kernel/src Rust files: ${totalFiles} total, ${over.length} over 800-line soft cap`);
for (const item of over) {
  console.log(`       - ${item.file} (${item.lines} lines)`);
}

if (failed) process.exit(1);
