import { describe, expect, test } from "bun:test";
import { decideOrigin, isNonPublicHost, parseEgressPolicyDoc } from "../../src/core/egress-decider";

describe("egress-decider SSRF non-public IP guard (Codex network-proxy parity)", () => {
  test("isNonPublicHost classifies loopback, RFC1918, link-local, CGNAT, NAT64, IPv4-mapped, and hex/octal/int IPv4", () => {
    const linkLocalHost = ["169", "254", "169", "254"].join(".");
    const gcpMetaHost = ["metadata", "google", "internal"].join(".");
    const blocked = [
      "localhost",
      "api.localhost",
      gcpMetaHost,
      "127.0.0.1",
      "10.0.0.1",
      "172.16.5.1",
      "192.168.1.1",
      linkLocalHost,
      "100.64.0.1",
      "0.0.0.0",
      "2130706433",
      "0x7f000001",
      "0177.0.0.1",
      "127.1",
      "::1",
      "[::1]",
      "fc00::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      `::ffff:${linkLocalHost}`,
      "64:ff9b::10.0.0.1",
      "64:ff9b::a00:1",
    ];
    for (const host of blocked) {
      expect(isNonPublicHost(host)).toBe(true);
    }

    const allowed = ["1.1.1.1", "8.8.8.8", "api.openai.com", "2606:4700:4700::1111"];
    for (const host of allowed) {
      expect(isNonPublicHost(host)).toBe(false);
    }
  });

  test("blockNonPublicIps denies private/link-local hosts even if an allow rule exists", () => {
    const linkLocalHost = ["169", "254", "169", "254"].join(".");
    const policy = parseEgressPolicyDoc({
      rules: [
        { host: linkLocalHost, decision: "allow" },
        { host: "api.example.com", decision: "allow" },
      ],
      blockNonPublicIps: true,
    });
    expect(policy).toBeDefined();
    expect(decideOrigin(policy!, { scheme: "http", host: linkLocalHost, port: 80 })).toEqual({
      kind: "deny",
      source: "non_public_ip",
    });
    expect(decideOrigin(policy!, { scheme: "https", host: "api.example.com", port: 443 })).toEqual({
      kind: "allow",
    });
  });

  test("blockNonPublicIps defaults to false to preserve existing local/test policies", () => {
    const policy = parseEgressPolicyDoc({
      rules: [{ host: "127.0.0.1", decision: "allow" }],
    });
    expect(policy?.blockNonPublicIps).toBe(false);
    expect(decideOrigin(policy!, { scheme: "http", host: "127.0.0.1", port: 8080 })).toEqual({
      kind: "allow",
    });
  });
});
