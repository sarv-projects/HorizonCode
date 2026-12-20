/**
 * os-keyring.ts — Cross-platform OS keyring backend for HorizonCode OAuth credentials.
 *
 * Uses native OS secret stores without native addon dependencies:
 * - Windows: Credential Manager (`CredWriteW` / `CredReadW` / `CredDeleteW` via PowerShell stdin)
 * - macOS:   Keychain (`/usr/bin/security`)
 * - Linux:   Secret Service (`secret-tool`)
 *
 * Falls back cleanly to SQLite (`credentials.db`, mode 0600) when unavailable,
 * disabled (`HZ_DISABLE_OS_KEYRING=1` or `HZ_OS_KEYRING=off`), or when operating
 * on a non-default temporary home directory (e.g. isolated unit tests).
 */

import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import * as path from "node:path";

export const KEYRING_SENTINEL = "__hz_os_keyring__";
const SERVICE_NAME = "HorizonCode";

export type KeyringProviderKind =
  | "windows-credman"
  | "macos-keychain"
  | "linux-secret-service"
  | "custom"
  | "unavailable";

export interface KeyringSecretPayload {
  accessToken: string;
  refreshToken?: string;
}

export interface OsKeyringBackend {
  readonly kind: KeyringProviderKind;
  isAvailable(): boolean;
  get(account: string): KeyringSecretPayload | undefined;
  set(account: string, payload: KeyringSecretPayload): boolean;
  delete(account: string): boolean;
}

function accountKey(provider: string): string {
  return `oauth:${provider.trim()}`;
}

function targetName(account: string): string {
  return `${SERVICE_NAME}:${account}`;
}

function parsePayload(raw: string): KeyringSecretPayload | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as { accessToken?: unknown; refreshToken?: unknown };
    if (typeof parsed.accessToken === "string" && parsed.accessToken !== "") {
      return {
        accessToken: parsed.accessToken,
        ...(typeof parsed.refreshToken === "string" && parsed.refreshToken !== ""
          ? { refreshToken: parsed.refreshToken }
          : {}),
      };
    }
  } catch {
    return { accessToken: trimmed };
  }
  return undefined;
}

const WIN_CRED_CSHARP = `
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class HzCredMan {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }
  [DllImport("advapi32.dll", EntryPoint="CredWriteW", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool CredWrite(ref CREDENTIAL cred, uint flags);
  [DllImport("advapi32.dll", EntryPoint="CredReadW", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool CredRead(string target, uint type, uint flags, out IntPtr credPtr);
  [DllImport("advapi32.dll", EntryPoint="CredDeleteW", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool CredDelete(string target, uint type, uint flags);
  [DllImport("advapi32.dll", SetLastError=true)]
  public static extern void CredFree(IntPtr cred);

  public static bool Write(string target, string user, string secret) {
    byte[] bytes = Encoding.UTF8.GetBytes(secret);
    IntPtr blob = Marshal.AllocCoTaskMem(bytes.Length);
    try {
      Marshal.Copy(bytes, 0, blob, bytes.Length);
      var cred = new CREDENTIAL {
        Type = 1,
        TargetName = target,
        UserName = user,
        CredentialBlobSize = (uint)bytes.Length,
        CredentialBlob = blob,
        Persist = 2
      };
      return CredWrite(ref cred, 0);
    } finally {
      Marshal.FreeCoTaskMem(blob);
    }
  }
  public static string Read(string target) {
    IntPtr ptr;
    if (!CredRead(target, 1, 0, out ptr)) return null;
    try {
      var cred = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
      if (cred.CredentialBlob == IntPtr.Zero || cred.CredentialBlobSize == 0) return null;
      byte[] bytes = new byte[cred.CredentialBlobSize];
      Marshal.Copy(cred.CredentialBlob, bytes, 0, bytes.Length);
      return Encoding.UTF8.GetString(bytes);
    } finally {
      CredFree(ptr);
    }
  }
  public static bool Delete(string target) {
    return CredDelete(target, 1, 0);
  }
}
`;

const WIN_POLICY_BLOCK_RE =
  /ConstrainedLanguage|ExecutionPolicy|AppLocker|Application Control|Add-Type.*not allowed|Access is denied/i;

function createWindowsBackend(): OsKeyringBackend {
  let availableCache: boolean | undefined;
  const secretCache = new Map<string, KeyringSecretPayload | null>();
  const runPs = (script: string, stdin?: string): { ok: boolean; stdout: string } => {
    if (availableCache === false) return { ok: false, stdout: "" };
    const res = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      {
        input: stdin,
        encoding: "utf8",
        timeout: 4000,
        windowsHide: true,
      },
    );
    if (res.error || (res.status !== 0 && WIN_POLICY_BLOCK_RE.test(String(res.stderr ?? "")))) {
      // EDR / Constrained Language Mode / AppLocker blocked PowerShell Add-Type;
      // degrade cleanly to SQLite fallback instead of repeatedly paying timeouts.
      availableCache = false;
      secretCache.clear();
      return { ok: false, stdout: "" };
    }
    return { ok: res.status === 0, stdout: String(res.stdout ?? "") };
  };
  const preamble = `Add-Type -TypeDefinition @'\n${WIN_CRED_CSHARP}\n'@ -ErrorAction Stop`;
  return {
    kind: "windows-credman",
    isAvailable() {
      if (availableCache !== undefined) return availableCache;
      availableCache = process.platform === "win32";
      return availableCache;
    },
    get(account) {
      if (!this.isAvailable()) return undefined;
      if (secretCache.has(account)) {
        const cached = secretCache.get(account);
        return cached ? { ...cached } : undefined;
      }
      const target = targetName(account).replace(/'/g, "''");
      const r = runPs(`${preamble}\n$v = [HzCredMan]::Read('${target}'); if ($null -ne $v) { [Console]::Out.Write($v) }`);
      if (!r.ok) return undefined;
      const parsed = parsePayload(r.stdout);
      secretCache.set(account, parsed ? { ...parsed } : null);
      return parsed;
    },
    set(account, payload) {
      if (!this.isAvailable()) return false;
      const target = targetName(account).replace(/'/g, "''");
      const user = account.replace(/'/g, "''");
      const json = JSON.stringify(payload);
      const r = runPs(
        `${preamble}\n$s = [Console]::In.ReadToEnd(); if (-not [HzCredMan]::Write('${target}', '${user}', $s)) { exit 1 }`,
        json,
      );
      if (r.ok) secretCache.set(account, { ...payload });
      else secretCache.delete(account);
      return r.ok;
    },
    delete(account) {
      if (!this.isAvailable()) return false;
      const target = targetName(account).replace(/'/g, "''");
      const r = runPs(`${preamble}\n[void][HzCredMan]::Delete('${target}')`);
      secretCache.delete(account);
      return r.ok;
    },
  };
}

function createMacOsBackend(): OsKeyringBackend {
  return {
    kind: "macos-keychain",
    isAvailable() {
      return process.platform === "darwin";
    },
    get(account) {
      const res = spawnSync(
        "/usr/bin/security",
        ["find-generic-password", "-s", SERVICE_NAME, "-a", account, "-w"],
        { encoding: "utf8", timeout: 3000 },
      );
      if (res.status !== 0) return undefined;
      return parsePayload(String(res.stdout ?? ""));
    },
    set(account, payload) {
      const asciiJson = JSON.stringify(payload).replace(
        /[^\x20-\x7e]/g,
        (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
      );
      const hex = Buffer.from(asciiJson, "utf8").toString("hex");
      const safeService = SERVICE_NAME.replace(/["\\]/g, "\\$&");
      const safeAccount = account.replace(/["\\]/g, "\\$&");
      const res = spawnSync("/usr/bin/security", ["-i"], {
        input: `add-generic-password -U -s "${safeService}" -a "${safeAccount}" -X ${hex}\n`,
        encoding: "utf8",
        timeout: 3000,
      });
      return res.status === 0;
    },
    delete(account) {
      const res = spawnSync(
        "/usr/bin/security",
        ["delete-generic-password", "-s", SERVICE_NAME, "-a", account],
        { encoding: "utf8", timeout: 3000 },
      );
      return res.status === 0;
    },
  };
}

function createLinuxBackend(): OsKeyringBackend {
  let availableCache: boolean | undefined;
  return {
    kind: "linux-secret-service",
    isAvailable() {
      if (availableCache !== undefined) return availableCache;
      if (process.platform !== "linux") {
        availableCache = false;
        return false;
      }
      const probe = spawnSync("which", ["secret-tool"], { encoding: "utf8", timeout: 1500 });
      availableCache = probe.status === 0 && Boolean(probe.stdout?.trim());
      return availableCache;
    },
    get(account) {
      if (!this.isAvailable()) return undefined;
      const res = spawnSync(
        "secret-tool",
        ["lookup", "service", SERVICE_NAME, "account", account],
        { encoding: "utf8", timeout: 3000 },
      );
      if (res.status !== 0) return undefined;
      return parsePayload(String(res.stdout ?? ""));
    },
    set(account, payload) {
      if (!this.isAvailable()) return false;
      const res = spawnSync(
        "secret-tool",
        ["store", `--label=${SERVICE_NAME} (${account})`, "service", SERVICE_NAME, "account", account],
        { input: JSON.stringify(payload), encoding: "utf8", timeout: 3000 },
      );
      return res.status === 0;
    },
    delete(account) {
      if (!this.isAvailable()) return false;
      const res = spawnSync(
        "secret-tool",
        ["clear", "service", SERVICE_NAME, "account", account],
        { encoding: "utf8", timeout: 3000 },
      );
      return res.status === 0;
    },
  };
}

const UNAVAILABLE_BACKEND: OsKeyringBackend = {
  kind: "unavailable",
  isAvailable: () => false,
  get: () => undefined,
  set: () => false,
  delete: () => false,
};

let overrideBackend: OsKeyringBackend | undefined;
let cachedDefaultBackend: OsKeyringBackend | undefined;

function getBackend(): OsKeyringBackend {
  if (overrideBackend) return overrideBackend;
  if (!cachedDefaultBackend) {
    if (process.platform === "win32") cachedDefaultBackend = createWindowsBackend();
    else if (process.platform === "darwin") cachedDefaultBackend = createMacOsBackend();
    else if (process.platform === "linux") cachedDefaultBackend = createLinuxBackend();
    else cachedDefaultBackend = UNAVAILABLE_BACKEND;
  }
  return cachedDefaultBackend;
}

/** Test-only hook for deterministic OS keyring verification. */
export function setOsKeyringBackendForTest(backend: OsKeyringBackend | undefined): void {
  overrideBackend = backend;
}

export function shouldUseOsKeyring(home: string = homedir(), env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.HZ_DISABLE_OS_KEYRING === "1" || env.HZ_OS_KEYRING === "off") return false;
  if (overrideBackend) return overrideBackend.isAvailable();
  if (env.HZ_OS_KEYRING === "on") return getBackend().isAvailable();
  // Default: only use OS keyring for the user's real home dir so isolated temp-home tests stay hermetic.
  if (path.resolve(home) !== path.resolve(homedir())) return false;
  return getBackend().isAvailable();
}

export function osKeyringStatus(
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): { active: boolean; backend: KeyringProviderKind } {
  const b = getBackend();
  const active = shouldUseOsKeyring(home, env);
  return { active, backend: active ? b.kind : "unavailable" };
}

export function readOAuthSecretFromKeyring(
  provider: string,
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): KeyringSecretPayload | undefined {
  if (!shouldUseOsKeyring(home, env)) return undefined;
  try {
    return getBackend().get(accountKey(provider));
  } catch {
    return undefined;
  }
}

export function writeOAuthSecretToKeyring(
  provider: string,
  payload: KeyringSecretPayload,
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!shouldUseOsKeyring(home, env)) return false;
  try {
    return getBackend().set(accountKey(provider), payload);
  } catch {
    return false;
  }
}

export function deleteOAuthSecretFromKeyring(
  provider: string,
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!shouldUseOsKeyring(home, env)) return false;
  try {
    return getBackend().delete(accountKey(provider));
  } catch {
    return false;
  }
}
