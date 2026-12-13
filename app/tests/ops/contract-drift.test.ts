/**
 * contract-drift.test.ts — the kernel wire-method catalogue must agree across
 * its three hand-maintained copies (ruling **1273**):
 *
 *   1. Rust dispatch arms in `kernel/src/protocol.rs` (`fn dispatch` match),
 *   2. `KernelRequestMap` keys in `app/src/contracts.ts`,
 *   3. the `KERNEL_METHODS` catalogue array in `app/src/contracts.ts`.
 *
 * Drift here is silent until a trusted-mode call hits an untyped method (the
 * `repo.map` arm shipped with no TS contract at all). The gate compares the
 * three method SETS textually — shapes stay with the frozen types, but every
 * entry must at least declare both `params` and `result`.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as path from "node:path";

const repoRoot = path.resolve(import.meta.dir, "../../..");

function read(rel: string): string {
  return readFileSync(path.join(repoRoot, rel), "utf8");
}

/** Keys of `export interface KernelRequestMap { ... }` (2-space indented). */
function tsMapKeys(contracts: string): string[] {
  const start = contracts.indexOf("export interface KernelRequestMap {");
  expect(start, "KernelRequestMap interface not found in contracts.ts").toBeGreaterThan(-1);
  const rest = contracts.slice(start);
  const end = rest.indexOf("\n}\n");
  expect(end, "KernelRequestMap closing brace not found").toBeGreaterThan(-1);
  const body = rest.slice(0, end);
  const keys: string[] = [];
  for (const line of body.split("\n")) {
    const m = /^ {2}"?([A-Za-z][\w.-]*)"?: \{/.exec(line);
    if (m) keys.push(m[1] as string);
  }
  expect(keys.length, "KernelRequestMap keys parsed").toBeGreaterThan(10);
  return keys;
}

/** String entries of `export const KERNEL_METHODS: KernelMethod[] = [ ... ];` */
function tsCatalogueMethods(contracts: string): string[] {
  const start = contracts.indexOf("export const KERNEL_METHODS");
  expect(start, "KERNEL_METHODS not found in contracts.ts").toBeGreaterThan(-1);
  const open = contracts.indexOf("[", start);
  const close = contracts.indexOf("];", open);
  expect(close, "KERNEL_METHODS closing bracket not found").toBeGreaterThan(-1);
  const body = contracts.slice(open, close);
  return [...body.matchAll(/"([^"]+)"/g)].map((m) => m[1] as string);
}

/** Dispatch arms of `fn dispatch` in protocol.rs (exactly 12-space indented). */
function rustDispatchMethods(protocol: string): string[] {
  const start = protocol.indexOf("fn dispatch(&self");
  expect(start, "fn dispatch not found in protocol.rs").toBeGreaterThan(-1);
  const rest = protocol.slice(start);
  const end = rest.indexOf("\nfn string_param");
  expect(end, "dispatch end anchor (fn string_param) not found").toBeGreaterThan(-1);
  const body = rest.slice(0, end);
  const methods: string[] = [];
  for (const line of body.split("\n")) {
    const m = /^ {12}"([^"]+)" =>/.exec(line);
    if (m) methods.push(m[1] as string);
  }
  expect(methods.length, "Rust dispatch arms parsed").toBeGreaterThan(10);
  return methods;
}

describe("kernel contract drift gate (1273)", () => {
  const contracts = read("app/src/contracts.ts");
  const protocol = read("kernel/src/protocol.rs");
  const tsKeys = tsMapKeys(contracts);
  const catalogue = tsCatalogueMethods(contracts);
  const rustArms = rustDispatchMethods(protocol);

  test("every KernelRequestMap entry declares params and result", () => {
    const start = contracts.indexOf("export interface KernelRequestMap {");
    const rest = contracts.slice(start);
    const body = rest.slice(0, rest.indexOf("\n}\n"));
    const paramsCount = [...body.matchAll(/\bparams:/g)].length;
    const resultCount = [...body.matchAll(/\bresult:/g)].length;
    expect(paramsCount).toBe(tsKeys.length);
    expect(resultCount).toBe(tsKeys.length);
  });

  test("TS KernelRequestMap keys == Rust dispatch arms", () => {
    expect([...tsKeys].sort()).toEqual([...rustArms].sort());
  });

  test("KERNEL_METHODS catalogue == KernelRequestMap keys, no duplicates", () => {
    expect(new Set(catalogue).size).toBe(catalogue.length);
    expect([...catalogue].sort()).toEqual([...tsKeys].sort());
  });
});
