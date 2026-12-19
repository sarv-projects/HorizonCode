#!/usr/bin/env node
/**
 * ops/audit-repo-truth.mjs
 *
 * Exhaustive repo-wide code-vs-docs/website cross-analysis for HorizonCode.
 * Scans 100% of tracked repo files (excluding repo_take, .git, node_modules, target, .env*).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

const SKIP_DIRS = new Set([".git", "node_modules", "target", "repo_take", ".astro", "dist", ".hz", ".hzcode"]);

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    if (e.name.startsWith(".env")) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.isFile()) out.push(full);
  }
  return out;
}

const allFiles = walk(root);
const rel = (p) => path.relative(root, p).replace(/\\/g, "/");

// 1. Inventory by top-level directory
const byTop = new Map();
for (const f of allFiles) {
  const r = rel(f);
  const top = r.includes("/") ? r.split("/")[0] : "(root)";
  byTop.set(top, (byTop.get(top) || 0) + 1);
}
console.log("=== 1. REPO INVENTORY (excl. repo_take/target/node_modules/.git) ===");
console.log(`TOTAL_FILES=${allFiles.length}`);
for (const [k, v] of [...byTop.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k}: ${v}`);
}

// 2. Ground-truth code metrics
const contracts = fs.readFileSync(path.join(root, "app/src/contracts.ts"), "utf8");
const eventTypesBlock = contracts.match(/export const EventTypes = \{([\s\S]*?)\} as const;/)?.[1] || "";
const eventTypeKeys = [...eventTypesBlock.matchAll(/^\s+([a-zA-Z0-9_]+):\s*"([^"]+)"/gm)].map((m) => ({
  key: m[1],
  wire: m[2],
}));

const eventCat = fs.readFileSync(path.join(root, "app/src/core/event-catalogue.ts"), "utf8");
const shippedCount = (eventCat.match(/EventTypes\.[a-zA-Z0-9_]+/g) || []).length;

// Kernel RPC methods in kernel/src/protocol.rs
const protoRs = fs.readFileSync(path.join(root, "kernel/src/protocol.rs"), "utf8");
const rpcMethods = [...new Set([...protoRs.matchAll(/"([a-z0-9_]+\.[a-z0-9_.]+)"\s*=>/g)].map((m) => m[1]))].sort();

// Tool schemas fixture / tools count
const toolFixturePath = path.join(root, "app/tests/fixtures/tool-schemas.json");
let fixtureTools = [];
if (fs.existsSync(toolFixturePath)) {
  const parsed = JSON.parse(fs.readFileSync(toolFixturePath, "utf8"));
  fixtureTools = Array.isArray(parsed) ? parsed.map((t) => t.name) : Object.keys(parsed);
}

// Provider presets count
const presetsPath = path.join(root, "app/src/core/provider-presets.ts");
let presetCount = 0;
if (fs.existsSync(presetsPath)) {
  const txt = fs.readFileSync(presetsPath, "utf8");
  presetCount = (txt.match(/^\s+id:\s*"[^"]+"/gm) || []).length;
}

// Themes count
const themesPath = path.join(root, "app/src/tui/themes.ts");
let themeCount = 0;
if (fs.existsSync(themesPath)) {
  const txt = fs.readFileSync(themesPath, "utf8");
  themeCount = (txt.match(/^\s+name:\s*"[^"]+"/gm) || []).length;
}

console.log("\n=== 2. VERIFIED CODE GROUND TRUTH ===");
console.log(`EventTypes in contracts.ts: ${eventTypeKeys.length}`);
console.log(`SHIPPED_EVENT_CATALOGUE refs: ${shippedCount}`);
console.log(`Kernel RPC methods in protocol.rs: ${rpcMethods.length} -> ${rpcMethods.join(", ")}`);
console.log(`Tool schemas fixture count: ${fixtureTools.length}`);
console.log(`Provider presets (id: "...") count: ${presetCount}`);
console.log(`TUI themes (name: "...") count: ${themeCount}`);

// 3. Scan ALL .md, .astro, .txt, .json docs/site files for stale claims & broken links
const docFiles = allFiles.filter((f) => {
  const r = rel(f);
  return (
    r.endsWith(".md") ||
    r.endsWith(".astro") ||
    r.endsWith(".mdx") ||
    r === "NOTICE" ||
    r === "LICENSE"
  );
});

const patterns = [
  { name: "STALE_NO_LICENSE", re: /(?:root\s+`?LICENSE`?\s+(?:remains\s+)?(?:absent|deferred)|no\s+root\s+`?LICENSE`?|LICENSE\s+deferred|distribution\s+terms\s+(?:are\s+)?unset)/gi },
  { name: "STALE_LOOP_BUDGET_REF", re: /loop-budget\.ts/gi },
  { name: "STALE_HORIZONCODE_MODELS_URL", re: /models\.HorizonCode\.ai/gi },
  { name: "FORBIDDEN_SHELL_NET_ENFORCED", re: /shell-net\s+`?enforced`?|egress:enforce/gi },
  { name: "STALE_11_METHOD_KERNEL", re: /\b11\s+(?:kernel\s+)?RPCs?\b|\b11-method\b/gi },
  { name: "LOCAL_MACHINE_PATH_LEAK", re: /C:\\Users\\[A-Za-z0-9_.-]+|\/Users\/[A-Za-z0-9_.-]+|DESKTOP-[A-Z0-9]+/g },
  { name: "TOOL_COUNT_CLAIM", re: /\b(\d{2})\s+(?:built-in\s+|native\s+)?tools\b/gi },
];

console.log(`\n=== 3. DOC / WEBSITE DRIFT SCAN (${docFiles.length} doc/site files) ===`);
const hitsByPattern = new Map();
for (const p of patterns) hitsByPattern.set(p.name, []);

const brokenLinks = [];
const mdLinkRe = /\[([^\]]+)\]\(([^)]+)\)/g;

for (const f of docFiles) {
  const r = rel(f);
  const txt = fs.readFileSync(f, "utf8");
  const lines = txt.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const p of patterns) {
      p.re.lastIndex = 0;
      if (p.re.test(line)) {
        hitsByPattern.get(p.name).push(`${r}:${i + 1}: ${line.trim().slice(0, 140)}`);
      }
    }
    // Check relative markdown links (skip http, mailto, #, site routes starting with /)
    if (r.endsWith(".md")) {
      let m;
      mdLinkRe.lastIndex = 0;
      while ((m = mdLinkRe.exec(line))) {
        const href = m[2].split("#")[0].split("?")[0].trim();
        if (!href || href.startsWith("http") || href.startsWith("mailto:") || href.startsWith("/")) continue;
        if (href.startsWith("repo_take/")) continue;
        const resolved = path.resolve(path.dirname(f), href);
        if (!fs.existsSync(resolved)) {
          brokenLinks.push(`${r}:${i + 1}: [${m[1]}](${m[2]})`);
        }
      }
    }
  }
}

for (const [name, hits] of hitsByPattern.entries()) {
  console.log(`\n[${name}] (${hits.length} hits)`);
  for (const h of hits.slice(0, 25)) console.log(`  ${h}`);
  if (hits.length > 25) console.log(`  ... +${hits.length - 25} more`);
}

console.log(`\n[BROKEN_RELATIVE_MD_LINKS] (${brokenLinks.length} hits)`);
for (const b of brokenLinks.slice(0, 40)) console.log(`  ${b}`);
if (brokenLinks.length > 40) console.log(`  ... +${brokenLinks.length - 40} more`);
