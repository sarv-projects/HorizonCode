/**
 * doctor.test.ts - T-10: `hzcode doctor` is diagnose-only and honest.
 *
 * Each check is driven through an injected environment (no real terminal,
 * kernel or network); a final block runs the real CLI end to end.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  checkCodeModeVm,
  checkRepoLicense,
  checkR172StrictMode,
  checkLocalHumanApprovalKey,
  doctorFixSuggestion,
  doctorExitCode,
  doctorPublication,
  runDoctor,
  renderDoctor,
  renderDoctorJson,
  type DoctorCheck,
  type DoctorEnv,
  type SpawnResult,
} from "../../src/core/doctor";
import { summarizeMemoryBanks } from "../../src/core/memory/store";
import { summarizeMemoryTopics } from "../../src/core/memory/manifest";
import { repoRoot } from "./helpers";
import { CONFIG_ERROR_DOC } from "../../src/core/config";
import { COMMITTED_CATALOG_SNAPSHOT } from "../../src/core/catalog/catalog";
import { kernelStateDir } from "../../src/core/paths";
import { writeOAuthToken } from "../../src/core/auth/store";

let home: string;
let workspace: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "hz-doctor-home-"));
  workspace = mkdtempSync(path.join(tmpdir(), "hz-doctor-ws-"));
});
afterEach(() => {
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {}
  try {
    rmSync(workspace, { recursive: true, force: true });
  } catch {}
});

test("repo.license is ok when root LICENSE is present", () => {
  const line = checkRepoLicense(repoRoot);
  expect(line.id).toBe("repo.license");
  expect(line.status).toBe("ok");
  expect(line.detail).toContain("LICENSE present at repo root");
  const checks = runDoctor(fakeEnv());
  expect(byId(checks, "repo.license").status).toBe("ok");
});

test("events.rc18 doctor line reports literal emission fraction", () => {
  const checks = runDoctor(fakeEnv());
  const line = byId(checks, "events.rc18");
  expect(line.status).toBe("ok");
  expect(line.detail).toMatch(/32\/44 literal/);
  expect(line.detail).toContain("unimplemented");
});

test("perm.saved_allows doctor line", () => {
  const checks = runDoctor(fakeEnv());
  const line = byId(checks, "perm.saved_allows");
  expect(line.status).toBe("ok");
  expect(line.detail).toMatch(/saved[- ]allows|hzcode\.db/i);
});

test("workspace.trust doctor line", () => {
  const checks = runDoctor(fakeEnv());
  const line = byId(checks, "workspace.trust");
  expect(["ok", "warn"]).toContain(line.status);
  expect(line.detail).toMatch(/folder trust|no trust-gated/i);
  if (line.status === "warn") expect(line.hint).toBeTruthy();
});

test("session.kernel doctor line reports tool.call ↔ receipt pairing", () => {
  const checks = runDoctor(fakeEnv());
  const line = byId(checks, "session.kernel");
  expect(["ok", "warn"]).toContain(line.status);
  expect(line.detail).toMatch(/session tool\.call|fresh or transcript-only/);
});

test("provider.cache.hit doctor line reports hermetic probe availability", () => {
  const checks = runDoctor(fakeEnv());
  const line = byId(checks, "provider.cache.hit");
  expect(["ok", "warn"]).toContain(line.status);
  expect(line.detail).toContain("hermetic parse/compare OK");
  expect(line.detail).toContain("live measure off");
});

test("provider.cache.hit warns when HZ_LIVE_CACHE=1 without keys", () => {
  const checks = runDoctor(
    fakeEnv({
      env: {
        LANG: "en_US.UTF-8",
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
        HZ_PROVIDER: "anthropic",
        HZ_KERNEL_PIN: "off",
        HZ_LIVE_CACHE: "1",
      },
    }),
  );
  const line = byId(checks, "provider.cache.hit");
  expect(line.status).toBe("warn");
  expect(line.detail).toContain("no provider key");
});

test("provider.responses.steer doctor line reports hermetic wire availability", () => {
  const checks = runDoctor(fakeEnv());
  const line = byId(checks, "provider.responses.steer");
  expect(["ok", "warn"]).toContain(line.status);
  expect(line.detail).toContain("hermetic wire protocol OK");
  expect(line.detail).toContain("product steer off");
});

test("provider.responses.steer warns when HZ_RESPONSES_STEER=1 without OPENAI_API_KEY", () => {
  const checks = runDoctor(
    fakeEnv({
      env: {
        LANG: "en_US.UTF-8",
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
        HZ_PROVIDER: "openai",
        HZ_KERNEL_PIN: "off",
        HZ_RESPONSES_STEER: "1",
      },
    }),
  );
  const line = byId(checks, "provider.responses.steer");
  expect(line.status).toBe("warn");
  expect(line.detail).toContain("OPENAI_API_KEY unset");
});

test("memory.banks doctor line reports FTS partitions", () => {
  const checks = runDoctor(fakeEnv());
  const line = byId(checks, "memory.banks");
  expect(line.status).toBe("ok");
  expect(line.detail).toContain("project:");
  expect(line.detail).toContain("user:");
  expect(line.detail).toContain("shared:");
  expect(line.detail).toContain("topics:");
});

test("doctorPublication contracts memory bank and topic counts (H-7)", () => {
  const humanBanks = summarizeMemoryBanks(workspace, home);
  const humanTopics = summarizeMemoryTopics(workspace);
  const published = doctorPublication([], workspace, home);
  expect(published.some((b) => b.includes("memory banks inspected"))).toBe(true);
  expect(published.some((b) => b.includes("memory topic files"))).toBe(true);
  expect(published.some((b) => b.includes("handoff store present"))).toBe(true);
  for (const block of published.filter((b) => b.includes("memory ") || b.includes("handoff "))) {
    expect(block).toContain("metric:");
    expect(block).toContain("anchor:");
    expect(block).toContain("population:");
    expect(block).toContain("excludes:");
    expect(block).toContain("value:");
  }
  expect(humanBanks).not.toContain("metric:");
  expect(humanTopics).not.toContain("metric:");
});

test("handoff.store doctor line reports Engram db or missing file", () => {
  const checks = runDoctor(fakeEnv());
  const line = byId(checks, "handoff.store");
  expect(line.status).toBe("ok");
  expect(line.detail).toMatch(/handoffs\.db|handoffs=/);
});

test("worktree.pool and workspace.mount doctor lines", () => {
  const checks = runDoctor(
    fakeEnv({
      run: (cmd, args) => {
        if (cmd === "findmnt") return { ok: true, status: 0, stdout: "ext4\n", stderr: "" };
        if (cmd === "git" && args[0] === "worktree") {
          return {
            ok: true,
            status: 0,
            stdout: `worktree ${workspace}\nHEAD abcdefabcdefabcdefabcdefabcdefabcdefab\nbranch refs/heads/main\n`,
            stderr: "",
          };
        }
        return OKRUN(cmd);
      },
    }),
  );
  expect(byId(checks, "worktree.pool").detail).toContain("hz worktree pool");
  expect(byId(checks, "workspace.mount").status).toBe("ok");
});

test("harness.best_of_n doctor reports opt-in posture", () => {
  const checks = runDoctor(
    fakeEnv({
      env: { ...fakeEnv().env, HZ_BEST_OF_N: "2", HZ_BEST_OF_N_PARALLEL: "1" },
      run: (cmd, args) => {
        if (cmd === "git" && args[0] === "worktree") {
          return {
            ok: true,
            status: 0,
            stdout: `worktree ${workspace}\nHEAD abcdefabcdefabcdefabcdefabcdefabcdefab\nbranch refs/heads/main\n`,
            stderr: "",
          };
        }
        return OKRUN(cmd);
      },
    }),
  );
  const line = byId(checks, "harness.best_of_n");
  expect(line.status).toBe("ok");
  expect(line.detail).toContain("HZ_BEST_OF_N=2");
  expect(line.detail).toContain("parallel");
});

test("workspace.mount warns on nfs", () => {
  const checks = runDoctor(
    fakeEnv({
      run: (cmd, args) => {
        if (cmd === "findmnt") return { ok: true, status: 0, stdout: "nfs4\n", stderr: "" };
        if (cmd === "git" && args[0] === "worktree") {
          return { ok: false, status: 128, stdout: "", stderr: "not a git repo" };
        }
        return OKRUN(cmd);
      },
    }),
  );
  expect(byId(checks, "workspace.mount").status).toBe("warn");
  expect(byId(checks, "workspace.mount").detail).toContain("nfs4");
});

test("provider.failure_codes doctor line for non-mock providers", () => {
  const checks = runDoctor(fakeEnv({ env: { ...fakeEnv().env, HZ_PROVIDER: "openai", HZ_MODEL: "gpt-4" } }));
  const line = byId(checks, "provider.failure_codes");
  expect(line.status).toBe("ok");
  expect(line.detail).toContain("13 closed codes");
});

test("state.durability documents JSONL fsync; HZ_JSONL_FSYNC=0 warns", () => {
  const checks = runDoctor(fakeEnv());
  expect(byId(checks, "state.durability").status).toBe("ok");
  expect(byId(checks, "state.durability").detail).toContain("fsync");
  expect(byId(checks, "state.durability").detail).toContain("jsonl-fsync-contract-probe");
  const off = runDoctor(fakeEnv({ env: { HZ_JSONL_FSYNC: "0", HZ_PROVIDER: "mock" } }));
  expect(byId(off, "state.durability").status).toBe("warn");
});

test("oauth token line when stored", async () => {
  await writeOAuthToken(
    { provider: "myllm", accessToken: "secret", obtainedAt: new Date().toISOString(), expiresAt: "2099-01-01T00:00:00.000Z" },
    home,
  );
  writeConfig(
    JSON.stringify({
      providers: [{ id: "myllm", baseUrl: "http://127.0.0.1:9999", protocol: "openai-chat" }],
      provider: "myllm",
      model: "m1",
    }),
  );
  const checks = runDoctor(fakeEnv({ env: { ...fakeEnv().env, HZ_PROVIDER: "myllm", HZ_MODEL: "m1", HOME: home } }));
  expect(byId(checks, "provider.oauth").status).toBe("ok");
  expect(byId(checks, "auth.credentials_db").status).toBe("ok");
  expect(byId(checks, "auth.credentials_db").detail).toContain("refresh.gen");
  expect(byId(checks, "auth.oauth_refresh_gen").detail).toContain("refresh.gen generation");
});

test("hz-sandbox-exec doctor line", () => {
  const missing = runDoctor(fakeEnv({ env: { ...fakeEnv().env, HZ_SANDBOX_EXEC_BIN: "/no/such/hz-sandbox-exec" } }));
  expect(missing.some((c) => c.id === "sandbox.exec" && c.status === "warn")).toBe(true);
  const off = runDoctor(fakeEnv({ env: { ...fakeEnv().env, HZ_SANDBOX_EXEC: "0" } }));
  expect(off.some((c) => c.id === "sandbox.exec" && c.status === "ok" && c.detail.includes("disabled"))).toBe(true);
});

test("landlock doctor line is honest (no FS enforcement claimed)", () => {
  const checks = runDoctor(fakeEnv());
  const line = byId(checks, "sandbox.landlock");
  expect(line.status === "ok" || line.status === "warn").toBe(true);
  expect(line.detail.toLowerCase()).not.toContain("enforced");
});

test("sandbox.platform warns macOS Seatbelt unavailable on Linux builds", () => {
  const line = byId(runDoctor(fakeEnv()), "sandbox.platform");
  expect(line.status).toBe("warn");
  expect(line.detail.toLowerCase()).toContain("seatbelt");
  expect(line.detail.toLowerCase()).not.toMatch(/\b(is|are) enforced\b/);
});

test("tui.screen reports reduced fullscreen chat", () => {
  const scroll = byId(runDoctor(fakeEnv()), "tui.screen");
  expect(scroll.status).toBe("ok");
  expect(scroll.detail).toContain("scrollback");
  expect(scroll.detail).toContain("cellbuffer+escape-writer CODE_PRESENT");
  const full = byId(runDoctor(fakeEnv({ env: { ...fakeEnv().env, HZ_TUI_MODE: "fullscreen" } })), "tui.screen");
  expect(full.status).toBe("ok");
  expect(full.detail).toContain("fullscreen");
  expect(full.detail).toContain("cellbuffer+escape-writer CODE_PRESENT");
  const exp = byId(
    runDoctor(fakeEnv({ env: { ...fakeEnv().env, HZ_TUI_MODE: "fullscreen-experimental" } })),
    "tui.screen",
  );
  expect(exp.status).toBe("ok");
  expect(exp.detail).toContain("fullscreen-experimental");
});

test("outer egress firewall marker", () => {
  const off = runDoctor(fakeEnv({ env: { ...fakeEnv().env, LANG: "en_US.UTF-8" } }));
  expect(off.some((c) => c.id === "egress.outer" && c.status === "warn")).toBe(true);
  const on = runDoctor(fakeEnv({ env: { ...fakeEnv().env, HZ_OUTER_EGRESS_FIREWALL: "1" } }));
  expect(on.some((c) => c.id === "egress.outer" && c.status === "ok")).toBe(true);
});

test("shell egress honesty never claims enforced", () => {
  const checks = runDoctor(fakeEnv());
  const line = byId(checks, "egress.shell");
  expect(line.status).toBe("warn");
  expect(line.detail.toLowerCase()).not.toContain("enforced");
});

test("egress.netns reports partial denial honesty", () => {
  const line = byId(runDoctor(fakeEnv()), "egress.netns");
  expect(line.status).toBe("warn");
  expect(line.detail.toLowerCase()).toContain("partial");
  expect(line.detail.toLowerCase()).toContain("never claim shell-net enforced");
});

test("egress.netns.route distinguishes proxy-routed partial", () => {
  const line = byId(
    runDoctor(
      fakeEnv({
        env: { ...fakeEnv().env, HZ_SANDBOX_NETNS: "1", HZ_EGRESS_PROXY: "http://127.0.0.1:9" },
      }),
    ),
    "egress.netns.route",
  );
  expect(line.status).toBe("warn");
  expect(line.detail.toLowerCase()).toContain("proxy-routed");
  expect(line.detail.toLowerCase()).toContain("never claim shell-net enforced");
});

test("egress.netns.proxy reports parent-loopback reach honesty", () => {
  const line = byId(
    runDoctor(
      fakeEnv({
        env: {
          ...fakeEnv().env,
          HZ_SANDBOX_NETNS: "1",
          HZ_EGRESS_PROXY: "http://127.0.0.1:9",
        },
      }),
    ),
    "egress.netns.proxy",
  );
  expect(line.status).toBe("warn");
  expect(line.detail.toLowerCase()).toMatch(/parent-loopback|not applicable|proxy reach/);
});

test("HZ_EGRESS_PROXY doctor line", () => {
  const unset = byId(runDoctor(fakeEnv()), "egress.proxy");
  expect(unset.status).toBe("ok");
  const set = byId(runDoctor(fakeEnv({ env: { ...fakeEnv().env, HZ_EGRESS_PROXY: "127.0.0.1:8888" } })), "egress.proxy");
  expect(set.detail).toContain("advisory routing only");
  expect(set.detail).not.toContain("enforced");
});

test("effect.reconcile probe doctor line is read-only", () => {
  const line = byId(runDoctor(fakeEnv()), "effect.reconcile");
  expect(line.status).toBe("ok");
  expect(line.detail).toContain("probe");
});

test("terminal.run capability doctor line (ruling 298)", () => {
  const line = byId(runDoctor(fakeEnv()), "terminal.run");
  expect(line.detail).toContain("terminal.run capability snapshot");
  expect(line.detail).not.toContain("enforced");
});

test("terminal.state probe uses allow-list (ruling 292)", () => {
  const line = byId(
    runDoctor(
      fakeEnv({
        run: (cmd, args) => {
          if (cmd === "true" || cmd === "pwd") return OKRUN(cmd);
          if (cmd === "git" && args[0] === "rev-parse") {
            return { ok: true, status: 0, stdout: "true\n", stderr: "" };
          }
          return OKRUN(cmd);
        },
      }),
    ),
    "terminal.state",
  );
  expect(line.detail).toContain("allow-list");
  expect(line.detail).not.toContain("enforced");
});

test("effect.postimage.replay doctor line (ruling 301)", () => {
  const off = byId(runDoctor(fakeEnv()), "effect.postimage.replay");
  expect(off.status).toBe("warn");
  expect(off.detail.toLowerCase()).toContain("off by default");
  expect(off.hint).toContain("HZ_VERIFY_POSTIMAGE_REPLAY=1");
  expect(off.hint).toContain("doctor --fix effect.postimage.replay");
  const req = byId(
    runDoctor(fakeEnv({ env: { ...fakeEnv().env, HZ_EFFECT_HOST_KERNEL: "require" } })),
    "effect.postimage.replay",
  );
  expect(req.detail.toLowerCase()).toContain("auto-on");
  const fix = doctorFixSuggestion("effect.postimage.replay", {});
  expect(fix?.some((l) => l.includes("HZ_VERIFY_POSTIMAGE_REPLAY=1"))).toBe(true);
});

test("effect.host doctor line documents kernel route coverage", () => {
  const off = byId(runDoctor(fakeEnv()), "effect.host");
  expect(off.status).toBe("warn");
  expect(off.detail.toLowerCase()).toContain("unset");
  expect(off.hint).toContain("HZ_EFFECT_HOST_KERNEL=default");
  const req = byId(
    runDoctor(fakeEnv({ env: { ...fakeEnv().env, HZ_EFFECT_HOST_KERNEL: "require" } })),
    "effect.host",
  );
  expect(req.status).toBe("warn");
  expect(req.detail.toLowerCase()).toContain("fail-closed");
  expect(req.hint).toContain("apply_patch");
  const def = byId(
    runDoctor(fakeEnv({ env: { ...fakeEnv().env, HZ_EFFECT_HOST_KERNEL: "default" } })),
    "effect.host",
  );
  expect(def.detail.toLowerCase()).toContain("ambient bun");
  expect(def.detail.toLowerCase()).toContain("compound");
  expect(def.hint.toLowerCase()).toContain("prototype trust spine");
  expect(def.hint).toContain("HZ_EFFECT_HOST_KERNEL=require");
  const defFix = doctorFixSuggestion("effect.host", { HZ_EFFECT_HOST_KERNEL: "default" });
  expect(defFix?.some((l) => l.includes("HZ_EFFECT_HOST_KERNEL=require"))).toBe(true);
  expect(req.hint.toLowerCase()).toContain("variadic");
});

test("effect.host doctor reports effective user config while respecting explicit env override", () => {
  writeConfig(JSON.stringify({ effectHostKernel: "require" }));
  const configMode = byId(runDoctor(fakeEnv()), "effect.host");
  expect(configMode.detail).toContain("HZ_EFFECT_HOST_KERNEL=require");
  expect(configMode.detail).toContain("effective mode from user config");

  const override = byId(
    runDoctor(fakeEnv({ env: { ...fakeEnv().env, HZ_EFFECT_HOST_KERNEL: "default" } })),
    "effect.host",
  );
  expect(override.detail).toContain("HZ_EFFECT_HOST_KERNEL=default");
  expect(override.detail).toContain("effective mode from environment/default");

  const disabled = byId(
    runDoctor(fakeEnv({ env: { ...fakeEnv().env, HZ_EFFECT_HOST_KERNEL: "0" } })),
    "effect.host",
  );
  expect(disabled.detail).toContain("HZ_EFFECT_HOST_KERNEL unset");
});

test("effect.host doctor distinguishes provisional sandbox-wrap projection", () => {
  const check = byId(
    runDoctor(fakeEnv({ env: { ...fakeEnv().env, HZ_SANDBOX_EXEC: "1" } })),
    "effect.host",
  );
  if (process.platform === "linux") {
    expect(check.detail).toContain("projected Linux sandbox-wrap default");
    expect(check.detail).toContain("HZ_EFFECT_HOST_KERNEL=default");
    expect(check.detail).toContain("prefers =require when trusted");
  } else {
    expect(check.detail).toContain("HZ_EFFECT_HOST_KERNEL unset");
  }
});

test("effect.host doctor honesty names trusted-require createRuntime spine (ruling 540)", () => {
  const off = byId(runDoctor(fakeEnv()), "effect.host");
  expect(off.detail).toContain("=require when the trusted Rust kernel is active");
  expect(off.detail).toContain("not probed");
  const fix = doctorFixSuggestion("effect.host", {});
  expect(fix?.some((l) => l.includes("prefers =require when trusted Rust kernel"))).toBe(true);
});

test("effect.postimage.replay doctor names ast_edit kernel route (ruling 320)", () => {
  const line = byId(runDoctor(fakeEnv()), "effect.postimage.replay");
  expect(line.detail.toLowerCase()).toContain("ast_edit");
});

test("egress.tls never claims enforced", () => {
  const line = byId(runDoctor(fakeEnv()), "egress.tls");
  expect(line.status).toBe("warn");
  expect(line.detail.toLowerCase()).toContain("never claim shell tls mitm enforced");
  const fwd = byId(runDoctor(fakeEnv({ env: { ...fakeEnv().env, HZ_EGRESS_FORWARD: "1" } })), "egress.tls");
  expect(fwd.detail.toLowerCase()).toContain("not terminated");
  const peek = byId(
    runDoctor(fakeEnv({ env: { ...fakeEnv().env, HZ_EGRESS_FORWARD: "1", HZ_EGRESS_TLS_PEEK: "1" } })),
    "egress.tls",
  );
  expect(peek.detail.toLowerCase()).toContain("peek");
  expect(peek.hint?.toLowerCase()).toContain("not decryption");
  expect(peek.detail).not.toContain("enforced");
});

const OKRUN = (cmd: string): SpawnResult =>
  cmd === "git"
    ? { ok: true, status: 0, stdout: "git version 2.40.0\n", stderr: "" }
    : { ok: true, status: 0, stdout: "SELFTEST OK (25 checks)\n", stderr: "" };

describe("local human key doctor posture (ruling 773)", () => {
  test("doctor reports absent key and never claims human attestation", () => {
    const isolatedHome = mkdtempSync(path.join(tmpdir(), "hz-doctor-human-"));
    try {
      const check = checkLocalHumanApprovalKey(fakeEnv({ home: isolatedHome }));
      expect(check.status).toBe("warn");
      expect(check.hint).toContain("not a cryptographic human");
    } finally {
      rmSync(isolatedHome, { recursive: true, force: true });
    }
  });
});

describe("R172 strict mode posture (ruling 754)", () => {
  test("doctor reports the opt-in strict flag without claiming it is default", () => {
    const off = checkR172StrictMode(fakeEnv());
    expect(off.status).toBe("warn");
    expect(off.hint).toContain("HZ_R172_REQUIRE_KEYED");

    const on = checkR172StrictMode(fakeEnv({ env: { ...fakeEnv().env, HZ_R172_REQUIRE_KEYED: "1" } }));
    expect(on.status).toBe("ok");
    expect(on.detail).toContain("HZ_R172_REQUIRE_KEYED");

    // Under EffectHost-on, unset still WARNs but names createRuntime default (**974**/**981**).
    for (const mode of ["require", "default", "1"] as const) {
      const under = checkR172StrictMode(
        fakeEnv({ env: { ...fakeEnv().env, HZ_EFFECT_HOST_KERNEL: mode } }),
      );
      expect(under.status).toBe("warn");
      expect(under.detail).toContain("createRuntime defaults");
      expect(under.detail).toContain("EffectHost-on");
    }
  });
});

function fakeEnv(over: Partial<DoctorEnv> = {}): DoctorEnv {
  return {
    // The injected fake kernel cannot match the repository's real pin manifest;
    // these tests exercise the doctor table, not digest verification (which has
    // its own kernel-pin suite).
    env: { LANG: "en_US.UTF-8", TERM: "xterm-256color", COLORTERM: "truecolor", HZ_PROVIDER: "mock", HZ_KERNEL_PIN: "off" },
    workspace,
    home,
    bunVersion: "1.2.14",
    stdinIsTTY: true,
    stdoutIsTTY: true,
    run: OKRUN,
    kernelBinary: "/fake/hz-kernel",
    ...over,
  };
}

const byId = (checks: DoctorCheck[], id: string): DoctorCheck => {
  const c = checks.find((x) => x.id === id);
  if (c === undefined) throw new Error(`no check ${id}; have ${checks.map((x) => x.id).join(",")}`);
  return c;
};

function writeConfig(content: string, mode = 0o600): string {
  const dir = path.join(home, ".config", "horizon");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "config.json");
  writeFileSync(file, content);
  chmodSync(file, mode);
  return file;
}

describe("a healthy environment", () => {
  test("has no FAIL, exits 0, and every non-OK line carries a fix hint", () => {
    const checks = runDoctor(fakeEnv());
    expect(doctorExitCode(checks)).toBe(0);
    expect(checks.filter((c) => c.status === "fail")).toEqual([]);
    for (const c of checks) if (c.status !== "ok") expect(c.hint).toBeTruthy();
    expect(byId(checks, "kernel.mode").detail).toContain("trusted");
    expect(byId(checks, "term.color").detail).toBe("truecolor");
  });
  test("the table has one line per check and a fix line under every WARN", () => {
    const checks = runDoctor(fakeEnv());
    const text = renderDoctor(checks);
    for (const c of checks) expect(text).toContain(c.label);
    const warns = checks.filter((c) => c.status !== "ok").length;
    expect(text.split("\n").filter((l) => l.includes("fix: ")).length).toBe(warns);
    expect(text).toMatch(/\d+ ok, \d+ warning\(s\), \d+ failure\(s\)/);
  });
});

describe("bun", () => {
  test("missing is a FAIL, too old is a WARN", () => {
    expect(byId(runDoctor(fakeEnv({ bunVersion: undefined })), "bun").status).toBe("fail");
    const old = byId(runDoctor(fakeEnv({ bunVersion: "1.0.9" })), "bun");
    expect(old.status).toBe("warn");
    expect(old.hint).toContain("bun upgrade");
  });
});

describe("kernel", () => {
  test("no binary: untrusted mode, with the build command as the fix", () => {
    const checks = runDoctor(fakeEnv({ kernelBinary: undefined }));
    expect(byId(checks, "kernel.binary").status).toBe("warn");
    expect(byId(checks, "kernel.binary").hint).toContain("cargo build --release --locked");
    expect(byId(checks, "kernel.mode").detail).toContain("untrusted");
    expect(doctorExitCode(checks)).toBe(0);
  });
  test("HZ_KERNEL_BIN pointing nowhere is named, not papered over", () => {
    const checks = runDoctor(fakeEnv({ kernelBinary: undefined, env: { HZ_KERNEL_BIN: "/nope/hz-kernel", LANG: "C.UTF-8" } }));
    expect(byId(checks, "kernel.binary").detail).toContain("/nope/hz-kernel");
    expect(byId(checks, "kernel.binary").hint).toContain("HZ_KERNEL_BIN");
  });
  test("a failing selftest is a FAIL and the run exits 1", () => {
    const checks = runDoctor(fakeEnv({ run: (cmd) => (cmd === "git" ? OKRUN(cmd) : { ok: false, status: 1, stdout: "SELFTEST FAILED\n", stderr: "" }) }));
    expect(byId(checks, "kernel.selftest").status).toBe("fail");
    expect(byId(checks, "kernel.selftest").hint).toContain("cargo build");
    expect(byId(checks, "kernel.mode").status).toBe("warn");
    expect(doctorExitCode(checks)).toBe(1);
  });
  test("a binary that cannot be spawned is a FAIL with the reason", () => {
    const checks = runDoctor(fakeEnv({ run: (cmd) => (cmd === "git" ? OKRUN(cmd) : { ok: false, status: null, stdout: "", stderr: "spawn EACCES" }) }));
    expect(byId(checks, "kernel.selftest").detail).toContain("EACCES");
  });
  test("the selftest runs against a throwaway state dir, never the workspace's", () => {
    const seen: string[][] = [];
    runDoctor(fakeEnv({ run: (cmd, args) => (seen.push([cmd, ...args]), OKRUN(cmd)) }));
    const st = seen.find((a) => a.includes("--selftest"));
    expect(st).toBeDefined();
    const dir = st?.[st.indexOf("--state-dir") + 1] ?? "";
    expect(dir.startsWith(tmpdir())).toBe(true);
    expect(dir.startsWith(workspace)).toBe(false);
    expect(existsSync(dir)).toBe(false); // cleaned up
  });
});

describe("config file", () => {
  test("malformed JSON is a FAIL that says the settings are not applied", () => {
    writeConfig("{ not json");
    const c = byId(runDoctor(fakeEnv()), "config.file");
    expect(c.status).toBe("fail");
    expect(c.hint).toContain("NOT applied");
  });
  test("a non-object is a FAIL", () => {
    writeConfig("[1,2]");
    expect(byId(runDoctor(fakeEnv()), "config.file").status).toBe("fail");
  });
  test("a valid file is OK; absent is OK", () => {
    expect(byId(runDoctor(fakeEnv()), "config.file").status).toBe("ok");
    writeConfig('{"provider":"mock"}');
    expect(byId(runDoctor(fakeEnv()), "config.file").detail).toContain("parses");
  });
  test("an inline apiKey in a world-readable file warns, and the key is never printed", () => {
    writeConfig('{"provider":"anthropic","apiKey":"sk-inline-SECRET"}', 0o644);
    const checks = runDoctor(fakeEnv({ env: { LANG: "C.UTF-8" } }));
    const c = byId(checks, "config.perms");
    if (process.platform === "win32") {
      expect(c.status).toBe("ok");
      expect(c.detail).toContain("NTFS");
    } else {
      expect(c.status).toBe("warn");
      expect(c.hint).toContain("chmod 600");
    }
    expect(renderDoctor(checks)).not.toContain("sk-inline-SECRET");
    expect(renderDoctorJson(checks)).not.toContain("sk-inline-SECRET");
  });
  test("a private file with a key raises no permission warning", () => {
    writeConfig('{"provider":"anthropic","apiKey":"sk-x"}', 0o600);
    expect(runDoctor(fakeEnv({ env: { LANG: "C.UTF-8" } })).some((c) => c.id === "config.perms" && c.status !== "ok")).toBe(false);
  });
});

describe("I-7 self-documenting config errors", () => {
  test("a malformed config file hint carries fix, doc link, escape hatch and keeps NOT applied", () => {
    writeConfig("{ not json");
    const c = byId(runDoctor(fakeEnv()), "config.file");
    expect(c.status).toBe("fail");
    expect(c.hint).toContain("fix: ");
    expect(c.hint).toContain(CONFIG_ERROR_DOC);
    expect(c.hint).toContain("escape hatch: ");
    expect(c.hint).toContain("NOT applied");
  });

  test("a non-object config file hint is self-documenting too", () => {
    writeConfig("[1,2]");
    const c = byId(runDoctor(fakeEnv()), "config.file");
    expect(c.hint).toContain("fix: ");
    expect(c.hint).toContain(CONFIG_ERROR_DOC);
    expect(c.hint).toContain("escape hatch: ");
  });

  test("rejected permissionMode carries fix, doc link and escape hatch", () => {
    writeConfig('{"provider":"openai","permissionMode":"not-a-mode"}');
    const c = byId(runDoctor(fakeEnv()), "config.permission_mode");
    expect(c.status).toBe("warn");
    expect(c.hint).toContain("fix: ");
    expect(c.hint).toContain(CONFIG_ERROR_DOC);
    expect(c.hint).toContain("escape hatch: ");
    expect(c.hint).toContain("permissionMode");
  });

  test("other rejected config keys get the same uniform diagnostic", () => {
    writeConfig('{"provider":"mock","autonomy":"warp-speed"}');
    const checks = runDoctor(fakeEnv());
    const a = byId(checks, "config.autonomy");
    expect(a.status).toBe("warn");
    expect(a.hint).toContain("fix: ");
    expect(a.hint).toContain(CONFIG_ERROR_DOC);
    expect(a.hint).toContain("escape hatch: ");
  });

  test("a rejected formatMessageClass is reported with the uniform diagnostic", () => {
    writeConfig('{"provider":"mock","formatMessageClass":"remote/plugin"}');
    const c = byId(runDoctor(fakeEnv()), "config.formatMessageClass");
    expect(c.status).toBe("warn");
    expect(c.hint).toContain("fix: ");
    expect(c.hint).toContain(CONFIG_ERROR_DOC);
    expect(c.hint).toContain("escape hatch: ");
    expect(c.hint).toContain("Unknown formatMessageClass");
  });

  test("an unknown model hint is self-documenting", () => {
    const env = { HZ_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "k", LANG: "C.UTF-8", HZ_MODEL: "claude-not-a-model-9" };
    const c = byId(runDoctor(fakeEnv({ env })), "model");
    expect(c.status).toBe("warn");
    expect(c.hint).toContain("fix: ");
    expect(c.hint).toContain(CONFIG_ERROR_DOC);
    expect(c.hint).toContain("escape hatch: ");
  });
});

describe("provider, key and model", () => {
  test("mock provider is a WARN that names how to use a real one", () => {
    const c = byId(runDoctor(fakeEnv()), "provider");
    expect(c.status).toBe("warn");
    expect(c.hint).toContain("ANTHROPIC_API_KEY");
  });
  test("a real provider with no key is a FAIL naming the variable", () => {
    const checks = runDoctor(fakeEnv({ env: { HZ_PROVIDER: "anthropic", LANG: "C.UTF-8" } }));
    const k = byId(checks, "provider.key");
    expect(k.status).toBe("fail");
    expect(k.hint).toContain("ANTHROPIC_API_KEY");
    expect(doctorExitCode(checks)).toBe(1);
  });
  test("with a key it is OK and the value never appears in either output form", () => {
    const secret = "sk-ant-THIS-MUST-NOT-LEAK-123";
    const checks = runDoctor(fakeEnv({ env: { HZ_PROVIDER: "anthropic", ANTHROPIC_API_KEY: secret, LANG: "C.UTF-8" } }));
    expect(byId(checks, "provider.key").status).toBe("ok");
    expect(byId(checks, "provider.key").detail).toContain("value not shown");
    expect(renderDoctor(checks)).not.toContain(secret);
    expect(renderDoctorJson(checks)).not.toContain(secret);
  });
  test("catalog.source names committed models-dev snapshot when bundled", () => {
    if (!existsSync(COMMITTED_CATALOG_SNAPSHOT)) return;
    const env = { ...fakeEnv().env, LANG: "C.UTF-8", HZ_NO_COMMITTED_SNAPSHOT: "0" };
    const line = byId(runDoctor(fakeEnv({ env, home })), "catalog.source");
    expect(line.status).toBe("ok");
    expect(line.detail).toContain("models-dev.snapshot");
  });

  test("catalog.poll and backlog.skip honesty lines", () => {
    const checks = runDoctor(fakeEnv({ env: { LANG: "C.UTF-8" } }));
    const poll = byId(checks, "catalog.poll");
    expect(poll.status).toBe("ok");
    expect(poll.detail).toContain("off by default");
    const skip = byId(checks, "backlog.skip");
    expect(skip.status).toBe("ok");
    expect(skip.detail).toMatch(/11 explicit SKIP/);
  });

  test("a known model resolves in the catalog; an unknown one is a WARN", () => {
    // Pin an explicit in-catalog id so catalog-default churn (haiku vs sonnet)
    // cannot flip this under parallel suite load.
    const env = {
      HZ_PROVIDER: "anthropic",
      ANTHROPIC_API_KEY: "k",
      LANG: "C.UTF-8",
      HZ_MODEL: "claude-haiku-5-5",
      HZ_KERNEL_PIN: "off",
    };
    const known = byId(runDoctor(fakeEnv({ env })), "model");
    expect(known.status).toBe("ok");
    expect(known.detail).toContain("catalog");
    const unknown = byId(runDoctor(fakeEnv({ env: { ...env, HZ_MODEL: "claude-not-a-model-9" } })), "model");
    expect(unknown.status).toBe("warn");
    expect(unknown.hint).toBeTruthy();
  });
});

describe("workspace and state directory", () => {
  test("a missing workspace is a FAIL", () => {
    const c = byId(runDoctor(fakeEnv({ workspace: path.join(workspace, "does-not-exist") })), "workspace");
    expect(c.status).toBe("fail");
    expect(c.hint).toContain("--workspace");
  });
  test("a state dir open to other users warns with the chmod fix; a private one is OK", () => {
    const kdir = kernelStateDir(workspace);
    mkdirSync(kdir, { recursive: true });
    chmodSync(kdir, 0o755);
    writeFileSync(path.join(kdir, "receipts.jsonl"), "");
    chmodSync(path.join(kdir, "receipts.jsonl"), 0o644);
    const bad = byId(runDoctor(fakeEnv()), "state.perms");
    if (process.platform === "win32") {
      expect(bad.status).toBe("ok");
      expect(bad.detail).toContain("NTFS");
    } else {
      expect(bad.status).toBe("warn");
      expect(bad.hint).toBe(`chmod -R go-rwx ${kdir}`);
    }
    chmodSync(kdir, 0o700);
    chmodSync(path.join(kdir, "receipts.jsonl"), 0o600);
    expect(byId(runDoctor(fakeEnv()), "state.perms").status).toBe("ok");
  });
});

describe("git and terminal", () => {
  test("missing git is a WARN", () => {
    const checks = runDoctor(fakeEnv({ run: (cmd) => (cmd === "git" ? { ok: false, status: null, stdout: "", stderr: "ENOENT" } : OKRUN(cmd)) }));
    expect(byId(checks, "git").status).toBe("warn");
  });
  test("not a TTY, NO_COLOR and a non-UTF-8 locale are each reported with a fix", () => {
    const checks = runDoctor(fakeEnv({ stdinIsTTY: false, stdoutIsTTY: false, env: { NO_COLOR: "1", LANG: "C", HZ_PROVIDER: "mock" } }));
    expect(byId(checks, "term.tty").status).toBe("warn");
    expect(byId(checks, "term.color").detail).toContain("NO_COLOR");
    expect(byId(checks, "term.utf8").status).toBe("warn");
    expect(byId(checks, "term.utf8").hint).toContain("UTF-8");
  });
  test("TERM=dumb warns", () => {
    const c = byId(runDoctor(fakeEnv({ env: { TERM: "dumb", LANG: "C.UTF-8", HZ_PROVIDER: "mock" } })), "term.color");
    expect(c.status).toBe("warn");
  });
  test("colour levels are named", () => {
    const lvl = (env: Record<string, string>) => byId(runDoctor(fakeEnv({ env: { LANG: "C.UTF-8", HZ_PROVIDER: "mock", ...env } })), "term.color").detail;
    expect(lvl({ TERM: "xterm-256color" })).toBe("256 colours");
    expect(lvl({ TERM: "xterm" })).toBe("16 colours");
  });
});

describe("diagnose only", () => {
  test("a full run changes nothing under the workspace or home", () => {
    const list = (root: string): string[] => {
      const out: string[] = [];
      const walk = (d: string): void => {
        for (const e of readdirSync(d, { withFileTypes: true })) {
          const full = path.join(d, e.name);
          out.push(full);
          if (e.isDirectory()) walk(full);
        }
      };
      walk(root);
      return out.sort();
    };
    writeConfig('{"provider":"mock"}');
    const before = [list(home), list(workspace)];
    runDoctor(fakeEnv());
    expect([list(home), list(workspace)]).toEqual(before);
  });
  test("a check that throws becomes a FAIL line instead of crashing the report", () => {
    const checks = runDoctor(fakeEnv({ run: () => { throw new Error("boom"); } }));
    expect(checks.some((c) => c.status === "fail" && c.detail.includes("boom"))).toBe(true);
  });
});

describe("the real CLI", () => {
  const main = path.resolve(import.meta.dir, "../../src/main.ts");
  const run = (args: string[], env: Record<string, string>) => {
    const baseEnv: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      USERPROFILE: home,
      LANG: "C.UTF-8",
    };
    for (const k of ["SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "USERNAME", "USERDOMAIN", "COMSPEC", "ComSpec"]) {
      const v = process.env[k];
      if (typeof v === "string" && v !== "") baseEnv[k] = v;
    }
    return Bun.spawnSync([process.execPath || "bun", "--no-env-file", main, ...args], {
      env: { ...baseEnv, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
  };

  test("--json is machine readable, exits 0, and the key is not in it", () => {
    // Pin provider: Bun may load a repo `.env` that sets HZ_PROVIDER=openai and
    // would otherwise fail closed on a missing OPENAI_API_KEY in this hermetic env.
    const r = run(["doctor", "--json", "--workspace", workspace], {
      ANTHROPIC_API_KEY: "sk-cli-SECRET-999",
      HZ_PROVIDER: "anthropic",
      // Hermetic: ignore repo kernel.sha256 drift vs local release binary.
      HZ_KERNEL_PIN: "off",
    });
    expect(r.exitCode).toBe(0);
    const text = r.stdout.toString();
    expect(text).not.toContain("sk-cli-SECRET-999");
    const parsed = JSON.parse(text) as { ok: boolean; checks: Array<{ id: string }>; published?: string[] };
    expect(parsed.ok).toBe(true);
    expect(parsed.checks.map((c) => c.id)).toContain("kernel.selftest");
    expect(parsed.published?.some((b) => b.includes("saved allows exact-target rows"))).toBe(true);
    // Hang bound under parallel /mnt/c load — doctor selftest is not a latency budget.
  }, 60_000);
  test("a broken config makes the command exit 1 and print FAIL", () => {
    writeConfig("{ nope");
    const r = run(["doctor", "--workspace", workspace], {});
    expect(r.exitCode).toBe(1);
    expect(r.stdout.toString()).toContain("[FAIL] config file");
  }, 60_000);
  test("code_mode.vm check runs real bytecode through the full VM stack", () => {
    const c = checkCodeModeVm();
    expect(c.id).toBe("code_mode.vm");
    expect(c.status).toBe("ok");
    expect(c.detail).toContain("42");
  });
  // Three real Bun starts (~1.2-1.8 s each on the /mnt/c workspace) exceed the
  // default 5 s under load; the assertion is about CLI semantics, not latency.
  test("an unknown argument is a usage error (2); --help documents the command", () => {
    expect(run(["doctor", "--bogus"], {}).exitCode).toBe(2);
    expect(run(["--help"], {}).stdout.toString()).toContain("hzcode doctor");
    expect(run(["doctor", "--help"], {}).exitCode).toBe(0);
  }, 90_000);
});
