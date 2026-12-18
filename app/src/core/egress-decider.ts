/**
 * egress-decider.ts — TS mirror of kernel/src/egress.rs (admission only).
 *
 * Used by the loopback CONNECT proxy slice (docs/33 §5.2); does not intercept
 * shell children — MITM / netns enforcement remains open.
 */

import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import type { EgressBaseDecision, EgressOrigin, EgressOriginRule, EgressPolicyDoc } from "../contracts";

export type EgressDenySource = "deny_row" | "web_fetch_denylist" | "non_public_ip";

export type EgressDecision =
  | { kind: "allow" }
  | { kind: "deny"; source: EgressDenySource }
  | { kind: "ask" }
  | { kind: "allow_and_record"; would: "allowed" | "denied" | "asked" };

export type EgressPolicy = {
  rules: OriginRule[];
  disallowedWebFetchDomains: string[];
  observe: boolean;
  blockNonPublicIps: boolean;
};

type OriginRule = {
  host: string;
  scheme: string | null;
  port: number | null;
  decision: EgressBaseDecision;
};

function stripTrailingDots(host: string): string {
  return host.replace(/\.+$/, "");
}

function splitAuthorityHostPort(authority: string): { host: string; port?: number } | undefined {
  if (authority === "") return undefined;
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    if (close <= 1) return undefined;
    const host = authority.slice(1, close).toLowerCase();
    const rest = authority.slice(close + 1);
    if (rest === "") return { host };
    if (!rest.startsWith(":")) return undefined;
    const tail = rest.slice(1);
    if (!/^\d+$/.test(tail)) return undefined;
    const n = Number(tail);
    if (!Number.isInteger(n) || n < 0 || n > 65535) return undefined;
    return { host, port: n };
  }
  const colon = authority.lastIndexOf(":");
  if (colon >= 0) {
    // Unbracketed IPv6 literal (multiple colons) has no port suffix here.
    if (authority.indexOf(":") !== colon) {
      return { host: authority.toLowerCase() };
    }
    const tail = authority.slice(colon + 1);
    if (tail !== "" && /^\d+$/.test(tail)) {
      const n = Number(tail);
      if (!Number.isInteger(n) || n < 0 || n > 65535) return undefined;
      return { host: authority.slice(0, colon).toLowerCase(), port: n };
    }
  }
  return { host: authority.toLowerCase() };
}

export function normalizeNetworkRuleHost(input: string): string | undefined {
  let s = input.trim();
  const schemeIdx = s.indexOf("://");
  if (schemeIdx >= 0) s = s.slice(schemeIdx + 3);
  for (const sep of ["/", "?", "#"]) {
    const idx = s.indexOf(sep);
    if (idx >= 0) s = s.slice(0, idx);
  }
  const at = s.lastIndexOf("@");
  if (at >= 0) s = s.slice(at + 1);
  if (s === "" || s.includes("*") || /\s/.test(s)) return undefined;
  const parsed = splitAuthorityHostPort(s);
  if (!parsed) return undefined;
  const host = stripTrailingDots(parsed.host);
  if (host === "" || host.includes("*") || /\s/.test(host)) return undefined;
  return host;
}

function defaultPort(scheme: string): number | undefined {
  if (scheme === "https") return 443;
  if (scheme === "http") return 80;
  return undefined;
}

export function parseOrigin(url: string): EgressOrigin | undefined {
  const s = url.trim();
  if (s === "" || /\s/.test(s)) return undefined;
  const schemeSplit = s.split("://");
  if (schemeSplit.length !== 2) return undefined;
  const scheme = schemeSplit[0]!.toLowerCase();
  if (scheme === "") return undefined;
  let rest = schemeSplit[1]!;
  for (const sep of ["/", "?", "#"]) {
    const idx = rest.indexOf(sep);
    if (idx >= 0) rest = rest.slice(0, idx);
  }
  if (rest === "") return undefined;
  const authority = (() => {
    const at = rest.lastIndexOf("@");
    return at >= 0 ? rest.slice(at + 1) : rest;
  })();
  const split = splitAuthorityHostPort(authority);
  if (!split) return undefined;
  const port = split.port ?? defaultPort(scheme);
  if (port === undefined) return undefined;
  const host = stripTrailingDots(split.host);
  if (host === "" || host.includes("*")) return undefined;
  return { scheme, host, port };
}

/** CONNECT authority `host:port` → `https://host:port` origin. */
export function originFromConnectAuthority(authority: string): EgressOrigin | undefined {
  const trimmed = authority.trim();
  if (trimmed === "" || /\s/.test(trimmed)) return undefined;
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    if (close <= 1) return undefined;
    const rest = trimmed.slice(close + 1);
    if (rest === "") return parseOrigin(`https://${trimmed}:443`);
    if (!/^:\d+$/.test(rest)) return undefined;
    return parseOrigin(`https://${trimmed}`);
  }
  const colon = trimmed.lastIndexOf(":");
  if (colon < 0) return parseOrigin(`https://${trimmed}:443`);
  const hostPart = trimmed.slice(0, colon);
  const portPart = trimmed.slice(colon + 1);
  if (!/^\d+$/.test(portPart)) return undefined;
  return parseOrigin(`https://${hostPart}:${portPart}`);
}

function parseRule(index: number, raw: EgressOriginRule): OriginRule | undefined {
  const host = normalizeNetworkRuleHost(raw.host);
  if (!host) return undefined;
  const decision = raw.decision;
  if (decision !== "allow" && decision !== "deny" && decision !== "ask") return undefined;
  let scheme: string | null = null;
  if (raw.scheme != null) {
    const s = String(raw.scheme).trim().toLowerCase();
    if (s === "") return undefined;
    scheme = s;
  }
  let port: number | null = null;
  if (raw.port != null) {
    const n = raw.port;
    if (!Number.isInteger(n) || n < 0 || n > 65535) return undefined;
    port = n;
  }
  void index;
  return { host, scheme, port, decision };
}

function parseNonCanonicalIpv4(host: string): [number, number, number, number] | undefined {
  if (host === "") return undefined;
  const parsePart = (s: string): number | undefined => {
    if (s === "") return undefined;
    if (/^0[xX][0-9a-fA-F]+$/.test(s)) {
      const n = Number.parseInt(s.slice(2), 16);
      return Number.isFinite(n) && n >= 0 && n <= 0xffffffff ? n : undefined;
    }
    if (s.length > 1 && s.startsWith("0") && /^[0-7]+$/.test(s)) {
      const n = Number.parseInt(s, 8);
      return Number.isFinite(n) && n >= 0 && n <= 0xffffffff ? n : undefined;
    }
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      return Number.isInteger(n) && n >= 0 && n <= 0xffffffff ? n : undefined;
    }
    return undefined;
  };
  const parts = host.split(".");
  if (parts.length === 1) {
    const n = parsePart(parts[0]!);
    if (n === undefined) return undefined;
    return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  }
  if (parts.length === 2) {
    const a = parsePart(parts[0]!);
    const b = parsePart(parts[1]!);
    if (a === undefined || b === undefined || a > 0xff || b > 0x00ffffff) return undefined;
    const n = ((a << 24) | b) >>> 0;
    return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  }
  if (parts.length === 3) {
    const a = parsePart(parts[0]!);
    const b = parsePart(parts[1]!);
    const c = parsePart(parts[2]!);
    if (a === undefined || b === undefined || c === undefined || a > 0xff || b > 0xff || c > 0xffff) return undefined;
    const n = ((a << 24) | (b << 16) | c) >>> 0;
    return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  }
  if (parts.length === 4) {
    const nums = parts.map(parsePart);
    if (nums.some((n) => n === undefined || n > 0xff)) return undefined;
    return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
  }
  return undefined;
}

function isNonPublicIpv4Octets(o: [number, number, number, number]): boolean {
  const [a, b, c] = o;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && (b & 0xc0) === 64) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // Multicast + Class E + broadcast
  return false;
}

function parseIpv6Segments(raw: string): number[] | undefined {
  if (!raw.includes(":")) return undefined;
  let s = raw.toLowerCase();
  const zoneIdx = s.indexOf("%");
  if (zoneIdx >= 0) s = s.slice(0, zoneIdx);
  const lastColon = s.lastIndexOf(":");
  const tail = s.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseNonCanonicalIpv4(tail);
    if (!v4) return undefined;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return undefined;
  const parseGroup = (part: string): number[] | undefined => {
    if (part === "") return [];
    const items = part.split(":");
    const out: number[] = [];
    for (const item of items) {
      if (!/^[0-9a-f]{1,4}$/.test(item)) return undefined;
      out.push(Number.parseInt(item, 16));
    }
    return out;
  };
  const left = parseGroup(halves[0]!);
  if (!left) return undefined;
  if (halves.length === 1) {
    return left.length === 8 ? left : undefined;
  }
  const right = parseGroup(halves[1]!);
  if (!right) return undefined;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return undefined;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

export function isNonPublicHost(host: string): boolean {
  const trimmed = stripTrailingDots(host.trim().toLowerCase());
  if (trimmed === "") return true;
  const bare = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  if (
    bare === "localhost" ||
    bare.endsWith(".localhost") ||
    bare === "ip6-localhost" ||
    bare === "ip6-loopback" ||
    bare === "metadata.google.internal" ||
    bare === "metadata.goog"
  ) {
    return true;
  }
  const v4 = parseNonCanonicalIpv4(bare);
  if (v4) return isNonPublicIpv4Octets(v4);
  const v6 = parseIpv6Segments(bare);
  if (v6) {
    const isAllZero = v6.every((x) => x === 0);
    const isLoopback = v6.slice(0, 7).every((x) => x === 0) && v6[7] === 1;
    if (isAllZero || isLoopback) return true;
    // IPv4-mapped ::ffff:0:0/96
    if (v6.slice(0, 5).every((x) => x === 0) && v6[5] === 0xffff) {
      return isNonPublicIpv4Octets([(v6[6]! >> 8) & 0xff, v6[6]! & 0xff, (v6[7]! >> 8) & 0xff, v6[7]! & 0xff]);
    }
    // NAT64 64:ff9b::/96 or 64:ff9b:1::/48
    if (v6[0] === 0x0064 && v6[1] === 0xff9b) {
      if (v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0) {
        return isNonPublicIpv4Octets([(v6[6]! >> 8) & 0xff, v6[6]! & 0xff, (v6[7]! >> 8) & 0xff, v6[7]! & 0xff]);
      }
      if (v6[2] === 1) return true;
    }
    if ((v6[0]! & 0xff00) === 0xff00) return true; // Multicast
    if ((v6[0]! & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
    if ((v6[0]! & 0xffc0) === 0xfe80) return true; // Link-local fe80::/10
    if (v6[0] === 0x2001 && v6[1] === 0x0db8) return true; // Documentation
    return false;
  }
  return false;
}

export function parseEgressPolicyDoc(doc: EgressPolicyDoc | EgressOriginRule[]): EgressPolicy | undefined {
  const rulesRaw = Array.isArray(doc) ? doc : doc.rules;
  const denylist = Array.isArray(doc)
    ? []
    : (doc.disallowedWebFetchDomains ?? [])
        .map((h) => normalizeNetworkRuleHost(h))
        .filter((h): h is string => h !== undefined);
  const observe = Array.isArray(doc) ? false : doc.observe === true;
  const blockNonPublicIps = Array.isArray(doc) ? false : doc.blockNonPublicIps === true;
  const rules: OriginRule[] = [];
  for (let i = 0; i < rulesRaw.length; i += 1) {
    const parsed = parseRule(i, rulesRaw[i]!);
    if (!parsed) return undefined;
    rules.push(parsed);
  }
  return { rules, disallowedWebFetchDomains: denylist, observe, blockNonPublicIps };
}

const FAIL_CLOSED_EGRESS_POLICY: EgressPolicy = {
  rules: [],
  disallowedWebFetchDomains: [],
  observe: false,
  blockNonPublicIps: false,
};

export function loadEgressPolicy(stateDir: string): EgressPolicy | undefined {
  const file = path.join(stateDir, "egress.json");
  if (!existsSync(file)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch {
    return { ...FAIL_CLOSED_EGRESS_POLICY, rules: [], disallowedWebFetchDomains: [] };
  }
  if (Array.isArray(parsed)) {
    return parseEgressPolicyDoc(parsed) ?? { ...FAIL_CLOSED_EGRESS_POLICY, rules: [], disallowedWebFetchDomains: [] };
  }
  if (parsed && typeof parsed === "object" && "rules" in parsed) {
    return (
      parseEgressPolicyDoc(parsed as EgressPolicyDoc) ?? {
        ...FAIL_CLOSED_EGRESS_POLICY,
        rules: [],
        disallowedWebFetchDomains: [],
      }
    );
  }
  return { ...FAIL_CLOSED_EGRESS_POLICY, rules: [], disallowedWebFetchDomains: [] };
}

function ruleMatches(rule: OriginRule, origin: EgressOrigin): boolean {
  if (rule.host !== origin.host) return false;
  if (rule.scheme !== null && rule.scheme !== origin.scheme) return false;
  if (rule.port !== null && rule.port !== origin.port) return false;
  return true;
}

function hostMatchesDomain(host: string, domain: string): boolean {
  const h = stripTrailingDots(host.toLowerCase());
  const d = stripTrailingDots(domain.toLowerCase());
  return h === d || h.endsWith(`.${d}`);
}

function decideEnforce(policy: EgressPolicy, origin: EgressOrigin): EgressDecision {
  const normalizedHost = stripTrailingDots(origin.host.toLowerCase());
  const normalizedOrigin = normalizedHost === origin.host ? origin : { ...origin, host: normalizedHost };
  if (policy.blockNonPublicIps && isNonPublicHost(normalizedOrigin.host)) {
    return { kind: "deny", source: "non_public_ip" };
  }
  if (policy.disallowedWebFetchDomains.some((d) => hostMatchesDomain(normalizedOrigin.host, d))) {
    return { kind: "deny", source: "web_fetch_denylist" };
  }
  let sawAllow = false;
  let sawAsk = false;
  for (const rule of policy.rules) {
    if (!ruleMatches(rule, normalizedOrigin)) continue;
    if (rule.decision === "deny") return { kind: "deny", source: "deny_row" };
    if (rule.decision === "allow") sawAllow = true;
    if (rule.decision === "ask") sawAsk = true;
  }
  if (sawAsk) return { kind: "ask" };
  if (sawAllow) return { kind: "allow" };
  return { kind: "deny", source: "deny_row" };
}

export function decideOrigin(policy: EgressPolicy, origin: EgressOrigin): EgressDecision {
  const base = decideEnforce(policy, origin);
  if (!policy.observe) return base;
  const would =
    base.kind === "allow"
      ? "allowed"
      : base.kind === "ask"
        ? "asked"
        : "denied";
  return { kind: "allow_and_record", would };
}

export function decideConnectAuthority(policy: EgressPolicy, authority: string): EgressDecision | "unparseable" {
  const origin = originFromConnectAuthority(authority);
  if (!origin) return "unparseable";
  return decideOrigin(policy, origin);
}

export function connectAdmits(decision: EgressDecision): boolean {
  if (decision.kind === "allow") return true;
  if (decision.kind === "allow_and_record") return true;
  return false;
}
