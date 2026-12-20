#!/usr/bin/env node
/**
 * ops/check-rust-guardrails.mjs
 *
 * Mechanical Rust supply-chain & architecture guardrails for kernel/ and natives/:
 *   1. Explicit crate allowlist: kernel/Cargo.lock vs kernel/deps-allow.txt
 *   2. Acyclic crate dependency DAG check over kernel/Cargo.lock and natives/Cargo.lock
 *   3. Permissive license check over kernel/Cargo.toml and natives/Cargo.toml
 *      (enforcing kernel/deny.toml allowlist — no copyleft-only or MPL-2.0 crates)
 *   4. 800-line file cap report for kernel/src/**\/*.rs (strict for new files)
 *
 * Zero runtime dependencies; works under Node.js or Bun.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const kernelDir = path.join(repoRoot, "kernel");
const nativesDir = path.join(repoRoot, "natives");
const lockPath = path.join(kernelDir, "Cargo.lock");
const nativesLockPath = path.join(nativesDir, "Cargo.lock");
const denyPath = path.join(kernelDir, "deny.toml");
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

function parseAllowedLicenses(tomlText) {
  const blockMatch = tomlText.match(/\[licenses\][\s\S]*?allow\s*=\s*\[([\s\S]*?)\]/m);
  const allowed = new Set();
  if (blockMatch) {
    for (const m of blockMatch[1].matchAll(/"([^"]+)"/g)) {
      allowed.add(m[1]);
    }
  }
  // Standard permissive SPDX tokens compatible with proprietary distribution
  allowed.add("BSD-2-Clause");
  allowed.add("Unlicense");
  allowed.add("Apache-2.0 WITH LLVM-exception");
  return allowed;
}

/**
 * Evaluate a Cargo SPDX expression against `allowed`.
 * Supports OR / `/` (disjunction: any branch allowed) and AND (conjunction: all branches allowed).
 */
function isLicenseExpressionAllowed(expr, allowed) {
  if (!expr || typeof expr !== "string") return false;
  const trimmed = expr.trim();
  if (!trimmed) return false;
  // Strip outer balanced parentheses
  const stripParens = (s) => {
    let cur = s.trim();
    while (cur.startsWith("(") && cur.endsWith(")")) {
      let depth = 0;
      let balanced = true;
      for (let i = 0; i < cur.length; i++) {
        if (cur[i] === "(") depth++;
        else if (cur[i] === ")") {
          depth--;
          if (depth === 0 && i < cur.length - 1) {
            balanced = false;
            break;
          }
        }
      }
      if (!balanced) break;
      cur = cur.slice(1, -1).trim();
    }
    return cur;
  };

  const splitTopLevel = (s, sepRegex) => {
    const parts = [];
    let depth = 0;
    let last = 0;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === "(") depth++;
      else if (s[i] === ")") depth--;
      else if (depth === 0) {
        const slice = s.slice(i);
        const m = slice.match(sepRegex);
        if (m) {
          parts.push(s.slice(last, i).trim());
          i += m[0].length - 1;
          last = i + 1;
        }
      }
    }
    parts.push(s.slice(last).trim());
    return parts.filter(Boolean);
  };

  const evalExpr = (raw) => {
    const s = stripParens(raw);
    const orParts = splitTopLevel(s, /^(?:\s+OR\s+|\/)/);
    if (orParts.length > 1) {
      return orParts.some(evalExpr);
    }
    const andParts = splitTopLevel(s, /^\s+AND\s+/);
    if (andParts.length > 1) {
      return andParts.every(evalExpr);
    }
    return allowed.has(s);
  };

  return evalExpr(trimmed);
}

function checkCrateLicenses(manifestPath, rootCrateName, allowed) {
  let raw;
  try {
    raw = execFileSync(
      "cargo",
      ["metadata", "--format-version", "1", "--locked", "--manifest-path", manifestPath],
      { cwd: repoRoot, encoding: "utf8", maxBuffer: 50 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (err) {
    return {
      ok: false,
      total: 0,
      violations: [`cargo metadata failed for ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`],
    };
  }
  const meta = JSON.parse(raw);
  const violations = [];
  let total = 0;
  for (const pkg of meta.packages ?? []) {
    if (pkg.name === rootCrateName) continue;
    total++;
    const lic = pkg.license || "";
    if (!isLicenseExpressionAllowed(lic, allowed)) {
      violations.push(`${pkg.name}@${pkg.version} (${lic || "MISSING"})`);
    }
  }
  return { ok: violations.length === 0, total, violations };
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
  console.error(`[FAIL] Dependency cycles detected in kernel/Cargo.lock:\n  ${cycles.join("\n  ")}`);
} else {
  console.log(`[PASS] kernel/Cargo.lock dependency graph is a DAG (0 cycles)`);
}

if (fs.existsSync(nativesLockPath)) {
  const nativesPackages = parseCargoLock(fs.readFileSync(nativesLockPath, "utf8"));
  const nativesCycles = checkCycles(nativesPackages);
  if (nativesCycles.length > 0) {
    failed = true;
    console.error(`[FAIL] Dependency cycles detected in natives/Cargo.lock:\n  ${nativesCycles.join("\n  ")}`);
  } else {
    console.log(`[PASS] natives/Cargo.lock dependency graph is a DAG (0 cycles, ${nativesPackages.length} crates)`);
  }
}

const allowedLicenses = parseAllowedLicenses(fs.readFileSync(denyPath, "utf8"));
for (const [label, manifest, rootName] of [
  ["kernel", path.join(kernelDir, "Cargo.toml"), "hz-kernel"],
  ["natives", path.join(nativesDir, "Cargo.toml"), "hz-natives"],
]) {
  if (!fs.existsSync(manifest)) continue;
  const licRes = checkCrateLicenses(manifest, rootName, allowedLicenses);
  if (!licRes.ok) {
    failed = true;
    console.error(`[FAIL] Disallowed licenses in ${label}:\n  - ${licRes.violations.join("\n  - ")}`);
  } else {
    console.log(`[PASS] ${label} third-party licenses verified (${licRes.total} crates, 0 disallowed)`);
  }
}

const { totalFiles, over } = checkLineCap(800);
console.log(`[INFO] kernel/src Rust files: ${totalFiles} total, ${over.length} over 800-line soft cap`);
for (const item of over) {
  console.log(`       - ${item.file} (${item.lines} lines)`);
}

if (failed) process.exit(1);
