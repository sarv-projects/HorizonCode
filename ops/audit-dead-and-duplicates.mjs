#!/usr/bin/env node
/**
 * ops/audit-dead-and-duplicates.mjs
 *
 * Full-codebase reachability, dead-module, and overlapping-seam auditor for HorizonCode.
 * Scans app/src/**\/*.ts, app/tests/**\/*.ts, and kernel/src/**\/*.rs (excluding repo_take).
 * Zero runtime dependencies; works under Node.js or Bun.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const appSrc = path.join(repoRoot, "app", "src");
const appTests = path.join(repoRoot, "app", "tests");
const kernelSrc = path.join(repoRoot, "kernel", "src");

function walk(dir, ext, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, ext, out);
    else if (e.isFile() && full.endsWith(ext)) out.push(full);
  }
  return out;
}

const srcFiles = walk(appSrc, ".ts");
const testFiles = walk(appTests, ".ts");
const rel = (p) => path.relative(appSrc, p).replace(/\\/g, "/");

const importRe = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|import\(["']([^"']+)["']\)/g;
const srcSet = new Set(srcFiles.map(rel));
const edges = new Map();
const inboundSrc = new Map();
const inboundTest = new Map();
for (const f of srcSet) {
  edges.set(f, new Set());
  inboundSrc.set(f, new Set());
  inboundTest.set(f, new Set());
}

function resolveImp(fromFile, spec) {
  if (!spec.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  for (const cand of [base, base + ".ts", base + ".tsx", path.join(base, "index.ts")]) {
    const r = rel(cand);
    if (srcSet.has(r)) return r;
  }
  return null;
}

for (const f of srcFiles) {
  const from = rel(f);
  const txt = fs.readFileSync(f, "utf8");
  let m;
  while ((m = importRe.exec(txt))) {
    const target = resolveImp(f, m[1] || m[2]);
    if (target) {
      edges.get(from).add(target);
      inboundSrc.get(target).add(from);
    }
  }
}

for (const f of testFiles) {
  const txt = fs.readFileSync(f, "utf8");
  let m;
  while ((m = importRe.exec(txt))) {
    const target = resolveImp(f, m[1] || m[2]);
    if (target) inboundTest.get(target).add(path.relative(appTests, f).replace(/\\/g, "/"));
  }
}

const entrypoints = [...srcSet].filter((f) => !f.includes("/"));
const reachable = new Set();
const q = [...entrypoints];
while (q.length) {
  const cur = q.shift();
  if (reachable.has(cur)) continue;
  reachable.add(cur);
  for (const nxt of edges.get(cur) || []) {
    if (!reachable.has(nxt)) q.push(nxt);
  }
}

const unreachable = [...srcSet].filter((f) => !reachable.has(f)).sort();
const zeroSrcInbound = unreachable.filter((f) => inboundSrc.get(f).size === 0);
const deadEvenInTests = zeroSrcInbound.filter((f) => inboundTest.get(f).size === 0);
const testOnly = zeroSrcInbound.filter((f) => inboundTest.get(f).size > 0);
const islands = unreachable.filter((f) => inboundSrc.get(f).size > 0);

console.log(`=== APP/SRC REACHABILITY ===`);
console.log(`TOTAL=${srcFiles.length} REACHABLE=${reachable.size} UNREACHABLE=${unreachable.length}`);
console.log(`ENTRYPOINTS=${entrypoints.join(", ")}`);
console.log(`\nDEAD (0 src imports, 0 test imports): ${deadEvenInTests.length}`);
for (const f of deadEvenInTests) console.log(`  DEAD: ${f}`);

console.log(`\nTEST-ONLY UNWIRED SEAMS (0 src imports, >=1 test import): ${testOnly.length}`);
for (const f of testOnly) console.log(`  TEST_ONLY: ${f} (tests=${inboundTest.get(f).size})`);

console.log(`\nUNREACHABLE ISLANDS (imported only by other unreachable files): ${islands.length}`);
for (const f of islands) {
  console.log(`  ISLAND: ${f} (from=[${[...inboundSrc.get(f)].join(", ")}], tests=${inboundTest.get(f).size})`);
}

const exportRe = /^export\s+(?:async\s+)?(?:function|class|const|interface|type)\s+([A-Za-z0-9_]+)/gm;
const symMap = new Map();
for (const f of srcFiles) {
  const r = rel(f);
  if (!r.startsWith("core/")) continue;
  const txt = fs.readFileSync(f, "utf8");
  let m;
  while ((m = exportRe.exec(txt))) {
    const name = m[1];
    if (!symMap.has(name)) symMap.set(name, []);
    symMap.get(name).push(r);
  }
}
const dupSyms = [...symMap.entries()]
  .filter(([, files]) => files.length > 1)
  .sort((a, b) => b[1].length - a[1].length);
console.log(`\n=== DUPLICATE EXPORTED SYMBOLS IN app/src/core (${dupSyms.length}) ===`);
for (const [sym, files] of dupSyms.slice(0, 40)) {
  console.log(`  ${sym}: ${files.join(", ")}`);
}

const rsFiles = walk(kernelSrc, ".rs").map((p) => path.relative(kernelSrc, p).replace(/\\/g, "/")).sort();
console.log(`\n=== KERNEL/SRC RUST FILES (${rsFiles.length}) ===`);
const modDecls = new Set();
for (const f of walk(kernelSrc, ".rs")) {
  const txt = fs.readFileSync(f, "utf8");
  let m;
  const modRe = /^\s*(?:pub\s+)?mod\s+([a-zA-Z0-9_]+)\s*;/gm;
  while ((m = modRe.exec(txt))) modDecls.add(m[1]);
}
for (const r of rsFiles) {
  if (r.endsWith("main.rs") || r.endsWith("mod.rs") || r.endsWith("lib.rs")) continue;
  const stem = path.basename(r, ".rs");
  if (!modDecls.has(stem)) console.log(`  UNDECLARED_RS: ${r}`);
}
