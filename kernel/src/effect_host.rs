//! Direct kernel EffectHost execute primitives. The cross-process OwnerLog and
//! independent kernel-issued receipt transaction now live in effect_owner.rs
//! (ruling 348). This module retains the pure reconcile helper and per-class
//! effects. Only direct Rust callers participating in effect_owner have that
//! OS-level admission fence; Bun and extensions do not.
//!
//! Pure reconcile of allow → execute → observe. The Bun loop owns the in-run
//! ledger, emits `hz.effect.settled` / `hz.effect.unknown`, and executes real
//! tools; this module is the kernel-side mirror (`effect.reconcile`) plus a
//! fail-closed `effect.execute` stub (ruling **243**): mutating dispatch kinds
//! are refused; hermetic `pure`/`echo`, sandboxed `fs.read` (**267**), and
//! sandboxed `fs.write` (**275**), sandboxed `fs.edit` (**277**), sandboxed
//! `fs.delete` (**296**), sandboxed `fs.rename` (**297**), sandboxed `shell.exec` (**278**, **314** digest observe), postimage double-read on write/edit (**279**), and
//! sandbox atomic temp+rename writes (**283**) run in-kernel; Bun still owns
//! unrestricted workspace writes, edits, and
//! ambient shell (not netns/Landlock-enforced).

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

/// In-process allow → execute → observe rows for hermetic `effect.execute` only.
#[derive(Debug, Default)]
pub struct HermeticEffectLedger {
    phases: HashMap<String, Vec<EffectPhase>>,
}

impl HermeticEffectLedger {
    pub fn record_hermetic(&mut self, effect_id: &str) -> Vec<EffectPhase> {
        let row = vec![
            EffectPhase::Allow,
            EffectPhase::Execute,
            EffectPhase::Observe,
        ];
        self.phases.insert(effect_id.to_string(), row.clone());
        row
    }
}

/// Hermetic ledger shared across kernel NDJSON requests (selftest / integration).
pub type SharedHermeticLedger = Mutex<HermeticEffectLedger>;

const HERMETIC_OBSERVE_RECEIPT_ID: &str = "hermetic-observe";
const HERMETIC_OBSERVE_RECEIPT_SEQ: u64 = 1;

/// Dispatch kinds the kernel refuses — Bun owns real mutation and process effects.
const MUTATING_EXECUTE_KINDS: &[&str] = &[
    "fs.patch",
    "process.exec",
    "process.spawn",
    "files.write",
    "files.patch",
    "terminal.run",
    "net.fetch",
    "web.fetch",
    "artifact.write",
];

fn is_hermetic_execute_kind(kind: &str) -> bool {
    matches!(
        kind.trim().to_ascii_lowercase().as_str(),
        "pure"
            | "echo"
            | "test"
            | "fs.read"
            | "fs.write"
            | "fs.edit"
            | "fs.delete"
            | "fs.rename"
            | "fs.batch"
            | "shell.exec"
            | "git.commit"
            | "sqlite.exec"
    )
}

const EMPTY_SHA256_HEX: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

fn file_missing_stable(path: &Path) -> bool {
    !path.exists()
}

const SHELL_STDOUT_CAP: usize = 256 * 1024;
const SHELL_STDERR_CAP: usize = 64 * 1024;
/// Hard wall for kernel-routed `shell.exec` so a hung child cannot deadlock the
/// OwnerLog flock + handle_gate forever (ruling 660). Overridable via
/// `HZ_SHELL_EXEC_TIMEOUT_MS` (minimum 1_000).
const SHELL_EXEC_TIMEOUT_DEFAULT_MS: u64 = 120_000;
/// Maximum time to keep draining stdout/stderr pipes after the direct child
/// process exits, so an orphaned grandchild still holding open inherited FDs
/// cannot hang `effect_host.rs`.
const DRAIN_AFTER_EXIT: Duration = Duration::from_secs(1);

/// Process-global lock serializing `pipe()`/`spawn()` on Unix so CLOEXEC/FD
/// inheritance races cannot leak pipes across concurrent spawns.
#[cfg(unix)]
static SPAWN_LOCK: Mutex<()> = Mutex::new(());

fn shell_exec_timeout() -> Duration {
    let ms = std::env::var("HZ_SHELL_EXEC_TIMEOUT_MS")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(SHELL_EXEC_TIMEOUT_DEFAULT_MS)
        .max(1_000);
    Duration::from_millis(ms)
}

/// Per-call OwnerLog deadline from `dispatch.spec.timeoutMs` (ruling 997).
/// Falls back to `HZ_SHELL_EXEC_TIMEOUT_MS` / default when unset.
fn shell_exec_timeout_for_call(params: &Value) -> Duration {
    if let Ok(spec) = dispatch_spec(params) {
        if let Some(ms) = spec.get("timeoutMs").and_then(Value::as_u64) {
            let clamped = ms.clamp(1_000, 600_000);
            return Duration::from_millis(clamped);
        }
    }
    shell_exec_timeout()
}

/// PATH for hermetic shell.exec: keep a scrubbed env (`env_clear`) but include
/// common toolchain prefixes so `bun`/`cargo`/`node`/`uv` remain reachable
/// without inheriting the full parent environment (ruling 660).
fn merge_shell_exec_path(home: Option<&str>, parent_path: Option<&std::ffi::OsStr>) -> String {
    let mut parts: Vec<PathBuf> = Vec::new();
    if let Some(home) = home.filter(|s| !s.trim().is_empty()) {
        let home_path = Path::new(home);
        for sub in [".bun/bin", ".cargo/bin", ".local/bin"] {
            parts.push(home_path.join(sub));
        }
    }
    #[cfg(target_os = "macos")]
    parts.push(PathBuf::from("/opt/homebrew/bin"));
    #[cfg(not(windows))]
    for p in ["/usr/local/bin", "/usr/bin", "/bin"] {
        parts.push(PathBuf::from(p));
    }
    if let Some(parent) = parent_path {
        for p in std::env::split_paths(parent) {
            if p.as_os_str().is_empty() {
                continue;
            }
            if !parts.iter().any(|x| x == &p) {
                parts.push(p);
            }
        }
    }
    match std::env::join_paths(&parts) {
        Ok(joined) => joined.to_string_lossy().into_owned(),
        Err(_) => {
            let sep = if cfg!(windows) { ";" } else { ":" };
            parts
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join(sep)
        }
    }
}

fn shell_exec_path() -> String {
    let home = std::env::var("HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            if cfg!(windows) {
                std::env::var("USERPROFILE")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
            } else {
                None
            }
        });
    let parent = std::env::var_os("PATH");
    merge_shell_exec_path(home.as_deref(), parent.as_deref())
}

/// Resolve `name` on the merged shell PATH (**1118** `script` probe). Refuse
/// path separators so this stays a basename lookup only.
fn which_in_path(name: &str) -> Option<PathBuf> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.contains('/') || trimmed.contains('\\') {
        return None;
    }
    let path = shell_exec_path();
    let sep = if cfg!(windows) { ';' } else { ':' };
    for dir in path.split(sep) {
        if dir.is_empty() {
            continue;
        }
        let candidate = Path::new(dir).join(trimmed);
        if candidate.is_file() {
            return Some(candidate);
        }
        #[cfg(windows)]
        {
            let with_exe = Path::new(dir).join(format!("{trimmed}.exe"));
            if with_exe.is_file() {
                return Some(with_exe);
            }
        }
    }
    None
}

/// Independent re-read of captured stream bytes through a temp file (D-5/P0-2).
/// `None` means the round trip was unavailable; the caller then reports a single
/// observation rather than pretending to have compared two.
fn reread_captured_stream(bytes: &[u8]) -> Option<Vec<u8>> {
    let path = std::env::temp_dir().join(format!(
        "hz-stream-{}-{}.bin",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    std::fs::write(&path, bytes).ok()?;
    let read = std::fs::read(&path).ok();
    let _ = std::fs::remove_file(&path);
    read
}

#[cfg(test)]
pub(crate) static EXTENDED_ENV_LOCK: Mutex<()> = Mutex::new(());

#[cfg(test)]
mod stream_reread_tests {
    use super::*;

    #[test]
    fn hook_exec_is_refused_by_name_not_as_an_unknown_kind() {
        let _guard = EXTENDED_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let prev = std::env::var("HZ_EFFECT_HOST_KERNEL_EXTENDED").ok();
        std::env::set_var("HZ_EFFECT_HOST_KERNEL_EXTENDED", "0");
        let mut ledger = HermeticEffectLedger::default();
        let err = execute_params(
            &json!({
                "effectId": "eff-hook",
                "dispatch": { "kind": "hook.exec", "spec": { "point": "preTool", "index": 0 } }
            }),
            &mut ledger,
        )
        .expect_err("hook.exec must be refused");
        match prev {
            Some(v) => std::env::set_var("HZ_EFFECT_HOST_KERNEL_EXTENDED", v),
            None => std::env::remove_var("HZ_EFFECT_HOST_KERNEL_EXTENDED"),
        }
        assert!(err.contains("hook.exec"), "{err}");
        assert!(err.contains("909"), "{err}");
        assert!(!err.contains("is unknown"), "{err}");
    }

    #[test]
    fn mcp_invoke_is_refused_by_name_not_as_an_unknown_kind() {
        let _guard = EXTENDED_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let prev = std::env::var("HZ_EFFECT_HOST_KERNEL_EXTENDED").ok();
        std::env::set_var("HZ_EFFECT_HOST_KERNEL_EXTENDED", "0");
        let mut ledger = HermeticEffectLedger::default();
        let err = execute_params(
            &json!({
                "effectId": "eff-mcp",
                "dispatch": { "kind": "mcp.invoke", "spec": { "serverId": "s", "toolName": "t" } }
            }),
            &mut ledger,
        )
        .expect_err("mcp.invoke must be refused");
        match prev {
            Some(v) => std::env::set_var("HZ_EFFECT_HOST_KERNEL_EXTENDED", v),
            None => std::env::remove_var("HZ_EFFECT_HOST_KERNEL_EXTENDED"),
        }
        assert!(err.contains("mcp.invoke"), "{err}");
        assert!(err.contains("OwnerLog"), "{err}");
        assert!(!err.contains("is unknown"), "{err}");
    }

    #[test]
    fn kernel_extended_defaults_off_when_env_unset() {
        let _guard = EXTENDED_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let prev = std::env::var("HZ_EFFECT_HOST_KERNEL_EXTENDED").ok();
        std::env::remove_var("HZ_EFFECT_HOST_KERNEL_EXTENDED");
        assert!(!kernel_extended_enabled(), "EXTENDED must refuse-by-default");
        let mut ledger = HermeticEffectLedger::default();
        let err = execute_params(
            &json!({
                "effectId": "eff-mcp-default",
                "dispatch": { "kind": "mcp.invoke", "spec": { "serverId": "s", "toolName": "t" } }
            }),
            &mut ledger,
        )
        .expect_err("mcp.invoke must refuse when EXTENDED unset");
        match prev {
            Some(v) => std::env::set_var("HZ_EFFECT_HOST_KERNEL_EXTENDED", v),
            None => std::env::remove_var("HZ_EFFECT_HOST_KERNEL_EXTENDED"),
        }
        assert!(err.contains("mcp.invoke"), "{err}");
    }

    #[test]
    fn reread_returns_the_same_bytes() {
        let bytes = b"hello stream\n";
        let again = reread_captured_stream(bytes).expect("temp round trip");
        assert_eq!(again, bytes);
    }
}

/// True when `hook.exec` can wrap through `hz-sandbox-exec` (**984**).
/// OwnerLog skips the unconfined SAFE-program refuse when this is true.
pub fn hook_exec_sandbox_wrap_available() -> bool {
    !shell_exec_wrap_disabled() && crate::sandbox::resolve_sandbox_exec_binary().is_some()
}

fn shell_exec_wrap_disabled() -> bool {
    std::env::var("HZ_SANDBOX_EXEC")
        .map(|value| value.trim() == "0")
        .unwrap_or(false)
}

/// Fail-closed when product posture requires hz-sandbox-exec wrap (ruling **732**).
fn shell_exec_require_wrap() -> bool {
    std::env::var("HZ_SANDBOX_REQUIRE")
        .map(|value| value.trim() == "1")
        .unwrap_or(false)
        || std::env::var("HZ_SHELL_EXEC_REQUIRE_WRAP")
            .map(|value| value.trim() == "1")
            .unwrap_or(false)
}

fn shell_exec_wrap_unavailable_reason() -> &'static str {
    if shell_exec_wrap_disabled() {
        "HZ_SANDBOX_EXEC=0 disables hz-sandbox-exec wrap"
    } else {
        "hz-sandbox-exec not found"
    }
}

struct SpawnSpec {
    program: String,
    args: Vec<String>,
    cwd: PathBuf,
    env: Vec<(String, String)>,
    /// Optional stdin bytes (hook.exec JSON-line protocol; **984**). Absent ⇒ null stdin.
    stdin: Option<Vec<u8>>,
}

struct HardenedProcessOutput {
    stdout: Vec<u8>,
    stdout_truncated: bool,
    stderr: Vec<u8>,
    stderr_truncated: bool,
    exit_code: i32,
}

/// Windows capability-SID opt-in (ruling **1340**, design Phase 1): when
/// `HZ_WIN_CAPABILITY_SID=1`, kernel-routed shell.exec passes a persisted
/// per-workspace domain-shaped capability SID to hz-sandbox-exec, whose
/// token carries it via the HorizonCode restrict-array shape (ruling 1338).
/// Default off until Phase-1b DACL ACEs keyed by the SID land.
#[cfg(windows)]
fn win_capability_sid_enabled() -> bool {
    std::env::var("HZ_WIN_CAPABILITY_SID")
        .map(|v| v.trim() == "1")
        .unwrap_or(false)
}

#[cfg(windows)]
fn win_capability_sid_shape_valid(sid: &str) -> bool {
    sid.strip_prefix("S-1-5-21-")
        .map(|rest| {
            let parts: Vec<&str> = rest.split('-').collect();
            parts.len() == 4
                && parts.iter().all(|part| {
                    !part.is_empty()
                        && part.bytes().all(|b| b.is_ascii_digit())
                        && part.parse::<u32>().is_ok()
                })
        })
        .unwrap_or(false)
}

#[cfg(windows)]
fn win_capability_sid_for_root(sandbox_root: &Path) -> Result<String, String> {
    let state_dir = shell_session_stamp_dir(sandbox_root)
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| "HZ_PRECONDITION_FAILED: cannot resolve kernel state dir for capability SID".to_string())?;
    let path = state_dir.join("win-capability.sid");
    if let Ok(existing) = std::fs::read_to_string(&path) {
        let trimmed = existing.trim().to_string();
        if win_capability_sid_shape_valid(&trimmed) {
            return Ok(trimmed);
        }
        return Err(format!(
            "HZ_PRECONDITION_FAILED: persisted capability SID malformed at {} (refusing to re-mint over it)",
            path.display()
        ));
    }
    let bytes = uuid::Uuid::new_v4().into_bytes();
    let component = |index: usize| {
        u32::from_le_bytes(bytes[index * 4..index * 4 + 4].try_into().unwrap())
    };
    let sid = format!(
        "S-1-5-21-{}-{}-{}-{}",
        component(0), component(1), component(2), component(3)
    );
    std::fs::create_dir_all(&state_dir).map_err(|e| {
        format!("HZ_PRECONDITION_FAILED: cannot create capability SID dir {}: {e}", state_dir.display())
    })?;
    std::fs::write(&path, format!("{sid}\n")).map_err(|e| {
        format!("HZ_PRECONDITION_FAILED: cannot persist capability SID {}: {e}", path.display())
    })?;
    Ok(sid)
}

#[cfg(windows)]
fn win_capability_args(sandbox_root: &Path, enabled: bool) -> Result<Vec<String>, String> {
    if !enabled {
        return Ok(Vec::new());
    }
    let mut args = vec![
        "--capability-sid".to_string(),
        win_capability_sid_for_root(sandbox_root)?,
    ];
    // Phase-1b (ruling 1341): WRITE_RESTRICTED writes need an allow ACE
    // for a restricting SID on the workspace root; deny ACEs (write-
    // authoritative only) cover sensitive files when present.
    args.push("--allow-acl-path".to_string());
    args.push(sandbox_root.to_string_lossy().into_owned());
    for path in win_deny_acl_paths() {
        args.push("--deny-acl-path".to_string());
        args.push(path);
    }
    Ok(args)
}

#[cfg(windows)]
fn win_deny_acl_paths() -> Vec<String> {
    win_deny_acl_paths_from(
        std::env::var("HZ_WIN_DENY_ACL_PATHS").ok().as_deref(),
        std::env::var_os("USERPROFILE").map(PathBuf::from).as_deref(),
    )
}

#[cfg(windows)]
fn win_deny_acl_paths_from(list: Option<&str>, profile: Option<&Path>) -> Vec<String> {
    let mut paths: Vec<String> = Vec::new();
    if let Some(raw) = list {
        for part in raw.split(';') {
            let trimmed = part.trim();
            if !trimmed.is_empty() && Path::new(trimmed).is_file() {
                paths.push(trimmed.to_string());
            }
        }
    }
    if let Some(profile) = profile {
        for name in ["id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"] {
            let candidate = profile.join(".ssh").join(name);
            if candidate.is_file() {
                paths.push(candidate.to_string_lossy().into_owned());
            }
        }
    }
    paths
}
/// Spawn plan for kernel-routed `shell.exec` (ruling **660**/**675**): wrap argv
/// through `hz-sandbox-exec` when the helper resolves; otherwise run bare argv
/// and report honestly unless require-wrap refuses (never shell-net `enforced`).
fn shell_exec_spawn(
    argv: &[String],
    sandbox_root: &Path,
    cwd: &Path,
    stdin: Option<Vec<u8>>,
) -> Result<(SpawnSpec, bool, String, Option<String>), String> {
    let (child_net, wsl_default) = crate::sandbox::resolve_child_net(
        std::env::var("HZ_SANDBOX_CHILD_NET").ok().as_deref(),
        crate::sandbox::host_is_wsl(),
    );
    let path_value = shell_exec_path();
    let helper_bin = if shell_exec_wrap_disabled() {
        None
    } else {
        crate::sandbox::resolve_sandbox_exec_binary()
    };
    let probe_failed_reason: Option<String> = if helper_bin.is_some() {
        let probe = crate::sandbox::probe_sandbox_exec();
        if probe.ok {
            None
        } else {
            Some(
                probe
                    .reason
                    .clone()
                    .unwrap_or_else(|| "hz-sandbox-exec live canary failed".to_string()),
            )
        }
    } else {
        None
    };
    let wrap_reason = |wrapped: bool| -> String {
        if !wrapped {
            if shell_exec_wrap_disabled() {
                return "HZ_SANDBOX_EXEC=0 — bare argv exec (no OS sandbox confinement; never shell-net enforced)"
                    .to_string();
            }
            if let Some(ref reason) = probe_failed_reason {
                return format!(
                    "hz-sandbox-exec unavailable ({reason}) — bare argv exec (no OS sandbox confinement; never shell-net enforced)"
                );
            }
            return "hz-sandbox-exec not found — bare argv exec (no OS sandbox confinement; never shell-net enforced)"
                .to_string();
        }
        if wsl_default {
            "wrapped via hz-sandbox-exec (WSL child_net defaults to on — network egress NOT confined; never shell-net enforced)".to_string()
        } else if child_net == "on" {
            "wrapped via hz-sandbox-exec (HZ_SANDBOX_CHILD_NET=on — network egress NOT confined; never shell-net enforced)".to_string()
        } else {
            "wrapped via hz-sandbox-exec (process/FS confinement applied; child_net=off does not imply product egress enforced)".to_string()
        }
    };
    if helper_bin.is_none() || probe_failed_reason.is_some() {
        if shell_exec_require_wrap() {
            let detail = probe_failed_reason
                .as_deref()
                .unwrap_or_else(|| shell_exec_wrap_unavailable_reason());
            return Err(format!(
                "HZ_PRECONDITION_FAILED: HZ_SANDBOX_REQUIRE=1 (or HZ_SHELL_EXEC_REQUIRE_WRAP=1) but {} — kernel shell.exec refuses bare argv (never shell-net enforced)",
                detail
            ));
        }
        let spec = SpawnSpec {
            program: argv[0].clone(),
            args: argv[1..].to_vec(),
            cwd: cwd.to_path_buf(),
            env: vec![
                ("PATH".to_string(), path_value),
                ("HOME".to_string(), cwd.to_string_lossy().into_owned()),
                ("LANG".to_string(), "C.UTF-8".to_string()),
            ],
            stdin,
        };
        return Ok((spec, false, wrap_reason(false), None));
    }
    let binary = crate::sandbox::resolve_sandbox_exec_binary().unwrap();
    let exec_display = binary.display().to_string();
    #[cfg(windows)]
    let cap_args = win_capability_args(sandbox_root, win_capability_sid_enabled())?;
    #[cfg(not(windows))]
    let cap_args: Vec<String> = Vec::new();
    let mut args = Vec::with_capacity(argv.len() + 1 + cap_args.len());
    args.extend(cap_args);
    args.push("--".to_string());
    args.extend(argv.iter().cloned());
    let spec = SpawnSpec {
        program: binary.to_string_lossy().into_owned(),
        args,
        cwd: cwd.to_path_buf(),
        env: vec![
            ("PATH".to_string(), path_value),
            ("HOME".to_string(), cwd.to_string_lossy().into_owned()),
            ("LANG".to_string(), "C.UTF-8".to_string()),
            (
                "HZ_SANDBOX_FS_ROOT".to_string(),
                sandbox_root.to_string_lossy().into_owned(),
            ),
            (
                "HZ_SANDBOX_FS_MODE".to_string(),
                "workspace-write".to_string(),
            ),
            ("HZ_SANDBOX_CHILD_NET".to_string(), child_net.clone()),
        ],
        stdin,
    };
    Ok((spec, true, wrap_reason(true), Some(exec_display)))
}

fn is_mutating_execute_kind(kind: &str) -> bool {
    MUTATING_EXECUTE_KINDS
        .iter()
        .any(|k| kind.eq_ignore_ascii_case(k))
}

fn dispatch_kind(params: &Value) -> Result<&str, String> {
    let dispatch = params
        .get("dispatch")
        .and_then(|v| v.as_object())
        .ok_or_else(|| "effect.execute.dispatch must be an object".to_string())?;
    dispatch
        .get("kind")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "effect.execute.dispatch.kind must be a non-empty string".to_string())
}

fn string_param(params: &Value, key: &str) -> Result<String, String> {
    params
        .get(key)
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .ok_or_else(|| format!("effect.execute.{key} must be a non-empty string"))
}

fn optional_string_param(params: &Value, key: &str) -> Result<Option<String>, String> {
    match params.get(key) {
        None => Ok(None),
        Some(v) => v
            .as_str()
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .ok_or_else(|| format!("effect.execute.{key} must be a non-empty string when present"))
            .map(Some),
    }
}

fn dispatch_spec(params: &Value) -> Result<&serde_json::Map<String, Value>, String> {
    let dispatch = params
        .get("dispatch")
        .and_then(|v| v.as_object())
        .ok_or_else(|| "effect.execute.dispatch must be an object".to_string())?;
    dispatch
        .get("spec")
        .and_then(|v| v.as_object())
        .ok_or_else(|| "effect.execute dispatch requires dispatch.spec".to_string())
}

fn verify_one_write_preimage(
    root: &Path,
    raw_path: &str,
    expected: &Value,
    allow_null_missing: bool,
) -> Result<(), String> {
    let candidate = candidate_read_path(root, raw_path);
    if !crate::guard::path_contained_in(root, &candidate) {
        return Err("HZ_PRECONDITION_FAILED: preimage target outside sandboxRoot".into());
    }
    let resolved = crate::guard::lexical_resolve(&candidate)
        .ok_or_else(|| "HZ_PRECONDITION_FAILED: cannot resolve preimage target".to_string())?;
    match expected {
        Value::Null if allow_null_missing => {
            // Catch even a dangling symlink at the candidate spelling.
            if fs::symlink_metadata(&candidate).is_ok() {
                return Err(
                    "HZ_PRECONDITION_FAILED: preimage missing-file assertion failed".into(),
                );
            }
        }
        Value::String(s)
            if s.len() == 64
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) =>
        {
            let obs = crate::receipt_postimage::observe_file_postimage(&resolved);
            if !obs.observation_stable {
                return Err(
                    "HZ_PRECONDITION_FAILED: independent preimage observation unstable".into(),
                );
            }
            if obs.digest.as_deref() != Some(s.as_str()) {
                return Err("HZ_PRECONDITION_FAILED: preimage digest mismatch".into());
            }
        }
        _ => {
            return Err(
                "HZ_PRECONDITION_FAILED: expectedPreimageDigest must be lowercase sha256 hex (or null for new fs.write)"
                    .into(),
            );
        }
    }
    Ok(())
}

/// Additive preimage compare-and-observe contract. Caller-pinned bytes are
/// independently double-read by Rust under OwnerLog before durable prepare
/// and rechecked just before file effects. External filesystem TOCTOU remains.
/// Reduced `fs.batch` verifies *every* exact write op before any mutation.
pub fn verify_expected_preimage(params: &Value, kind: &str) -> Result<(), String> {
    let Some(spec) = params
        .get("dispatch")
        .and_then(|v| v.get("spec"))
        .and_then(Value::as_object)
    else {
        return Ok(());
    };
    if kind == "fs.batch" {
        let ops = parse_fs_batch_write_ops(params)?;
        let root = PathBuf::from(string_param(params, "sandboxRoot")?);
        for op in ops {
            let kind = op.get("kind").and_then(Value::as_str).unwrap_or("");
            let is_rename = kind.eq_ignore_ascii_case("fs.rename");
            let is_write = kind.eq_ignore_ascii_case("fs.write");
            let Some(expected) = op.get("expectedPreimageDigest") else {
                continue;
            };
            let raw_path = if is_rename {
                op.get("from")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        "HZ_PRECONDITION_FAILED: fs.batch rename preimage pin requires from"
                            .to_string()
                    })?
            } else {
                op.get("path")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        "HZ_PRECONDITION_FAILED: fs.batch write op requires path".to_string()
                    })?
            };
            // Only fs.write may pin null (= assert missing). Edit/rename/delete pin bytes.
            verify_one_write_preimage(&root, raw_path, expected, is_write)?;
        }
        return Ok(());
    }
    let Some(expected) = spec.get("expectedPreimageDigest") else {
        return Ok(());
    };
    let raw_path = spec
        .get(if kind == "fs.rename" { "from" } else { "path" })
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "HZ_PRECONDITION_FAILED: preimage pin requires a path".to_string())?;
    let root = PathBuf::from(string_param(params, "sandboxRoot")?);
    verify_one_write_preimage(&root, raw_path, expected, kind == "fs.write" || kind == "sqlite.exec")
}

/// Reduced multi-file exact ownership: list of exact `fs.write`, `fs.edit`,
/// `fs.rename`, and/or `fs.delete` ops (optional expectedPreimageDigest).
/// Fuzzy/ambiguous plans still refuse at the TS projector.
pub fn parse_fs_batch_write_ops(
    params: &Value,
) -> Result<Vec<&serde_json::Map<String, Value>>, String> {
    let spec = dispatch_spec(params)?;
    let ops = spec.get("ops").and_then(Value::as_array).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: effect.execute fs.batch requires dispatch.spec.ops array"
            .to_string()
    })?;
    if ops.is_empty() {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute fs.batch requires a non-empty ops list"
                .to_string(),
        );
    }
    let mut out = Vec::with_capacity(ops.len());
    for (i, op) in ops.iter().enumerate() {
        let obj = op.as_object().ok_or_else(|| {
            format!("HZ_PRECONDITION_FAILED: fs.batch ops[{i}] must be an object")
        })?;
        let kind = obj.get("kind").and_then(Value::as_str).unwrap_or("");
        let is_write = kind.eq_ignore_ascii_case("fs.write");
        let is_edit = kind.eq_ignore_ascii_case("fs.edit");
        let is_rename = kind.eq_ignore_ascii_case("fs.rename");
        let is_delete = kind.eq_ignore_ascii_case("fs.delete");
        if !is_write && !is_edit && !is_rename && !is_delete {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: fs.batch accepts only exact fs.write/fs.edit/fs.rename/fs.delete ops; refused mixed/non-write kind {kind:?} at ops[{i}]"
            ));
        }
        if is_rename {
            let from = obj
                .get("from")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty());
            let to = obj
                .get("to")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty());
            if from.is_none() || to.is_none() {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: fs.batch ops[{i}] fs.rename requires from and to"
                ));
            }
            out.push(obj);
            continue;
        }
        if is_delete {
            let path = obj
                .get("path")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty());
            if path.is_none() {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: fs.batch ops[{i}] fs.delete requires path"
                ));
            }
            out.push(obj);
            continue;
        }
        let path = obj
            .get("path")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        if path.is_none() {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: fs.batch ops[{i}] {} requires path",
                if is_edit { "fs.edit" } else { "fs.write" }
            ));
        }
        if is_write
            && obj.get("text").and_then(Value::as_str).is_none()
            && obj.get("bytes").is_none()
        {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: fs.batch ops[{i}] fs.write requires text or bytes"
            ));
        }
        if is_edit {
            if obj.get("oldString").and_then(Value::as_str).is_none() {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: fs.batch ops[{i}] fs.edit requires oldString"
                ));
            }
            if obj.get("newString").and_then(Value::as_str).is_none() {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: fs.batch ops[{i}] fs.edit requires newString"
                ));
            }
        }
        out.push(obj);
    }
    Ok(out)
}

fn batch_edit_payload_on_content(
    content: &str,
    op: &serde_json::Map<String, Value>,
) -> Result<Vec<u8>, String> {
    let old = op.get("oldString").and_then(Value::as_str).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: effect.execute fs.batch fs.edit requires oldString".to_string()
    })?;
    let new = op.get("newString").and_then(Value::as_str).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: effect.execute fs.batch fs.edit requires newString".to_string()
    })?;
    let edit_span = crate::effect_host_edit_repair::resolve_kernel_fs_edit_old_string(content, old)
        .map_err(|reason| match reason {
            crate::effect_host_edit_repair::EditResolveFail::Ambiguous => {
                "HZ_PRECONDITION_FAILED: effect.execute fs.batch fs.edit oldString must match exactly once"
                    .to_string()
            }
            crate::effect_host_edit_repair::EditResolveFail::NotFound => {
                "HZ_PRECONDITION_FAILED: effect.execute fs.batch fs.edit oldString not found in file"
                    .to_string()
            }
        })?;
    let replacement =
        crate::effect_host_edit_repair::render_fs_edit_replacement(new, &edit_span, content);
    let updated = format!(
        "{}{}{}",
        &content[..edit_span.start],
        replacement,
        &content[edit_span.end..]
    );
    Ok(updated.into_bytes())
}

fn write_payload_from_op(op: &serde_json::Map<String, Value>) -> Result<Vec<u8>, String> {
    if let Some(text) = op.get("text").and_then(|v| v.as_str()) {
        return Ok(text.as_bytes().to_vec());
    }
    if let Some(bytes) = op.get("bytes") {
        if let Some(arr) = bytes.as_array() {
            let mut out = Vec::with_capacity(arr.len());
            for (i, item) in arr.iter().enumerate() {
                let n = item.as_u64().ok_or_else(|| {
                    format!("effect.execute fs.batch write spec.bytes[{i}] must be a byte 0–255")
                })?;
                let b = u8::try_from(n).map_err(|_| {
                    format!("effect.execute fs.batch write spec.bytes[{i}] must be a byte 0–255")
                })?;
                out.push(b);
            }
            return Ok(out);
        }
        if let Some(s) = bytes.as_str() {
            return Ok(s.as_bytes().to_vec());
        }
    }
    Err("HZ_PRECONDITION_FAILED: effect.execute fs.batch write requires text or bytes".to_string())
}

fn read_path_from_spec(params: &Value) -> Result<String, String> {
    let spec = dispatch_spec(params)?;
    spec.get("path")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .ok_or_else(|| "effect.execute fs.read requires dispatch.spec.path".to_string())
}

fn write_path_from_spec(params: &Value) -> Result<String, String> {
    let spec = dispatch_spec(params)?;
    spec.get("path")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .ok_or_else(|| "effect.execute fs.write requires dispatch.spec.path".to_string())
}

fn edit_path_from_spec(params: &Value) -> Result<String, String> {
    let spec = dispatch_spec(params)?;
    spec.get("path")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .ok_or_else(|| "effect.execute fs.edit requires dispatch.spec.path".to_string())
}

fn rename_paths_from_spec(params: &Value) -> Result<(String, String), String> {
    let spec = dispatch_spec(params)?;
    let from = spec
        .get("from")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .ok_or_else(|| "effect.execute fs.rename requires dispatch.spec.from".to_string())?;
    let to = spec
        .get("to")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .ok_or_else(|| "effect.execute fs.rename requires dispatch.spec.to".to_string())?;
    Ok((from, to))
}

fn edit_old_new_from_spec(
    spec: &serde_json::Map<String, Value>,
) -> Result<(String, String), String> {
    let old = spec
        .get("oldString")
        .or_else(|| spec.get("old_string"))
        .and_then(|v| v.as_str())
        .ok_or_else(|| "effect.execute fs.edit requires dispatch.spec.oldString".to_string())?
        .to_string();
    let new = spec
        .get("newString")
        .or_else(|| spec.get("new_string"))
        .and_then(|v| v.as_str())
        .ok_or_else(|| "effect.execute fs.edit requires dispatch.spec.newString".to_string())?
        .to_string();
    Ok((old, new))
}

fn write_payload_from_spec(params: &Value) -> Result<Vec<u8>, String> {
    let spec = dispatch_spec(params)?;
    if let Some(text) = spec.get("text").and_then(|v| v.as_str()) {
        return Ok(text.as_bytes().to_vec());
    }
    if let Some(bytes) = spec.get("bytes") {
        if let Some(arr) = bytes.as_array() {
            let mut out = Vec::with_capacity(arr.len());
            for (i, item) in arr.iter().enumerate() {
                let n = item.as_u64().ok_or_else(|| {
                    format!("effect.execute fs.write spec.bytes[{i}] must be a byte 0–255")
                })?;
                let b = u8::try_from(n).map_err(|_| {
                    format!("effect.execute fs.write spec.bytes[{i}] must be a byte 0–255")
                })?;
                out.push(b);
            }
            return Ok(out);
        }
        if let Some(s) = bytes.as_str() {
            return Ok(s.as_bytes().to_vec());
        }
    }
    Err(
        "HZ_PRECONDITION_FAILED: effect.execute fs.write requires dispatch.spec.text or dispatch.spec.bytes"
            .to_string(),
    )
}

fn candidate_read_path(sandbox_root: &Path, raw_path: &str) -> PathBuf {
    let path = Path::new(raw_path);
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        sandbox_root.join(path)
    }
}

fn execute_fs_read(
    params: &Value,
    ledger: &mut HermeticEffectLedger,
    effect_id: &str,
) -> Result<Value, String> {
    let sandbox_root = string_param(params, "sandboxRoot")?;
    let raw_path = read_path_from_spec(params)?;
    let root = Path::new(&sandbox_root);
    let candidate = candidate_read_path(root, &raw_path);
    if !crate::guard::path_contained_in(root, &candidate) {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute fs.read path must resolve inside sandboxRoot"
                .to_string(),
        );
    }
    let resolved = crate::guard::lexical_resolve(&candidate).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: effect.execute fs.read path could not be resolved".to_string()
    })?;
    if !resolved.is_file() {
        let phases = ledger.record_hermetic(effect_id);
        let verdict = reconcile(
            &phases,
            Some(HERMETIC_OBSERVE_RECEIPT_ID),
            Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
            None,
            Some(true),
            None,
        );
        return Ok(json!({
            "verdict": verdict.as_str(),
            "effectId": effect_id,
            "phases": ["allow", "execute", "observe"],
            "readPath": resolved.to_string_lossy(),
            "postimageMissing": true,
        }));
    }
    let obs = crate::receipt_postimage::observe_file_postimage(&resolved);
    let phases = ledger.record_hermetic(effect_id);
    let verdict = reconcile(
        &phases,
        Some(HERMETIC_OBSERVE_RECEIPT_ID),
        Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
        None,
        None,
        Some(obs.observation_stable),
    );
    let mut out = json!({
        "verdict": verdict.as_str(),
        "effectId": effect_id,
        "phases": ["allow", "execute", "observe"],
        "postimageObservationStable": obs.observation_stable,
        "readPath": resolved.to_string_lossy(),
    });
    if obs.observation_stable {
        if let Some(d) = obs.digest {
            out["contentDigest"] = json!(d);
        }
    } else if let Some(c) = obs.confirm_digest {
        out["postimageConfirmDigest"] = json!(c);
    }
    Ok(out)
}

fn refuse_symlink_leaf_candidate(candidate: &Path, what: &str) -> Result<(), String> {
    // P0-3/1033: refuse before lexical_resolve follows a symlink leaf.
    match std::fs::symlink_metadata(candidate) {
        Ok(meta) if meta.file_type().is_symlink() => Err(format!(
            "HZ_PRECONDITION_FAILED: effect.execute {what} refuses symlink leaf (O_NOFOLLOW)"
        )),
        _ => Ok(()),
    }
}

fn execute_fs_edit(
    params: &Value,
    ledger: &mut HermeticEffectLedger,
    effect_id: &str,
) -> Result<Value, String> {
    let sandbox_root = string_param(params, "sandboxRoot")?;
    let raw_path = edit_path_from_spec(params)?;
    let spec = dispatch_spec(params)?;
    let (old, new) = edit_old_new_from_spec(spec)?;
    verify_expected_preimage(params, "fs.edit")?;
    let root = Path::new(&sandbox_root);
    let candidate = candidate_read_path(root, &raw_path);
    if !crate::guard::path_contained_in(root, &candidate) {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute fs.edit path must resolve inside sandboxRoot"
                .to_string(),
        );
    }
    refuse_symlink_leaf_candidate(&candidate, "fs.edit")?;
    let resolved = crate::guard::lexical_resolve(&candidate).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: effect.execute fs.edit path could not be resolved".to_string()
    })?;
    let resolved =
        crate::sandbox_path_verify::recheck_path_in_sandbox(root, &candidate, Some(&resolved))?;
    // P0-3/1029: pin parent across read→commit (complements atomic-write **1024**).
    let parent = resolved
        .parent()
        .ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: effect.execute fs.edit path has no parent directory"
                .to_string()
        })?
        .to_path_buf();
    let parent_identity = crate::sandbox_path_verify::dir_identity_nofollow(&parent)?;
    // P0-3/999: refuse leaf-symlink alias; pin (dev,ino) across read→commit.
    let (content, identity) =
        crate::sandbox_path_verify::read_utf8_file_nofollow_in_sandbox(root, &resolved)?;
    let edit_span = crate::effect_host_edit_repair::resolve_kernel_fs_edit_old_string(
        &content, &old,
    )
    .map_err(|reason| match reason {
        crate::effect_host_edit_repair::EditResolveFail::Ambiguous => {
            "HZ_PRECONDITION_FAILED: effect.execute fs.edit oldString must match exactly once"
                .to_string()
        }
        crate::effect_host_edit_repair::EditResolveFail::NotFound => {
            "HZ_PRECONDITION_FAILED: effect.execute fs.edit oldString not found in file".to_string()
        }
    })?;
    let replacement =
        crate::effect_host_edit_repair::render_fs_edit_replacement(&new, &edit_span, &content);
    let updated = format!(
        "{}{}{}",
        &content[..edit_span.start],
        replacement,
        &content[edit_span.end..]
    );
    let resolved =
        crate::sandbox_path_verify::recheck_path_in_sandbox(root, &candidate, Some(&resolved))?;
    crate::sandbox_path_verify::assert_path_identity_unchanged(&resolved, identity)?;
    crate::sandbox_path_verify::assert_dir_identity_unchanged(&parent, parent_identity)?;
    // P0-3/1065: pass read-time leaf/parent pins into the atomic writer.
    crate::sandbox_atomic_write::write_bytes_atomic_in_sandbox_with_pins(
        root,
        &resolved,
        updated.as_bytes(),
        Some(identity),
        Some(parent_identity),
    )?;
    finish_fs_postimage_mutation_json(
        ledger,
        effect_id,
        "editPath",
        &raw_path,
        Some(crate::effect_evidence::FsMutationResultKind::Edit),
        None,
        &resolved,
    )
}

fn shell_argv_from_spec(params: &Value) -> Result<Vec<String>, String> {
    let spec = dispatch_spec(params)?;
    let argv_val = spec.get("argv").and_then(|v| v.as_array()).ok_or_else(|| {
        "effect.execute shell.exec requires dispatch.spec.argv (array)".to_string()
    })?;
    if argv_val.is_empty() {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute shell.exec argv must be non-empty".to_string(),
        );
    }
    let mut argv = Vec::with_capacity(argv_val.len());
    for (i, item) in argv_val.iter().enumerate() {
        let s = item
            .as_str()
            .ok_or_else(|| format!("effect.execute shell.exec spec.argv[{i}] must be a string"))?;
        if s.is_empty() {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute shell.exec spec.argv[{i}] must be non-empty"
            ));
        }
        if s.bytes().any(|b| b == b'\0' || b == b'\n' || b == b'\r') {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute shell.exec spec.argv[{i}] must not contain control characters"
            ));
        }
        argv.push(s.to_string());
    }
    Ok(argv)
}

fn shell_cwd_from_spec(params: &Value) -> Result<Option<String>, String> {
    let spec = dispatch_spec(params)?;
    match spec.get("cwd") {
        None => Ok(None),
        Some(v) => v
            .as_str()
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .ok_or_else(|| {
                "effect.execute shell.exec spec.cwd must be a non-empty string when present"
                    .to_string()
            })
            .map(Some),
    }
}

/// Read at most `cap` bytes from a child pipe into memory, draining any
/// remaining output into a fixed stack buffer so a noisy child cannot OOM
/// `hz-kernel` or stall on a full pipe before exiting.
#[cfg(windows)]
fn read_pipe_capped<R: std::io::Read>(mut pipe: R, cap: usize) -> (Vec<u8>, bool) {
    let mut out = Vec::new();
    let mut truncated = false;
    let mut chunk = [0u8; 8192];
    loop {
        match pipe.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if out.len() < cap {
                    let take = (cap - out.len()).min(n);
                    out.extend_from_slice(&chunk[..take]);
                    if take < n {
                        truncated = true;
                    }
                } else {
                    truncated = true;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    (out, truncated)
}

#[cfg(unix)]
mod unix_proc {
    use super::*;
    use std::io::{self, Read, Write};
    use std::os::unix::io::{AsRawFd, FromRawFd};
    use std::os::unix::process::CommandExt;

    /// Create a pipe with `FD_CLOEXEC` set on both ends. Caller must hold
    /// `SPAWN_LOCK` so no concurrent `fork`/`exec` can inherit the descriptors.
    pub(super) fn create_cloexec_pipe() -> io::Result<(std::fs::File, std::fs::File)> {
        let mut fds = [0 as libc::c_int; 2];
        if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
            return Err(io::Error::last_os_error());
        }
        for fd in fds {
            if unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } != 0 {
                let err = io::Error::last_os_error();
                unsafe {
                    libc::close(fds[0]);
                    libc::close(fds[1]);
                }
                return Err(err);
            }
        }
        Ok(unsafe {
            (
                std::fs::File::from_raw_fd(fds[0]),
                std::fs::File::from_raw_fd(fds[1]),
            )
        })
    }

    fn set_nonblocking(fd: libc::c_int) {
        unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFL);
            if flags >= 0 {
                let _ = libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK);
            }
        }
    }

    /// Observe child exit via `waitid(P_PID, pid, &mut siginfo, WEXITED | WNOWAIT | WNOHANG)`
    /// without reaping the zombie, keeping PID/PGID reserved until `reap_pid`.
    pub(super) fn wait_child_zombie_nonblocking(
        pid: libc::pid_t,
    ) -> io::Result<Option<(libc::c_int, libc::c_int)>> {
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let rc = unsafe {
            libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                &mut info,
                libc::WEXITED | libc::WNOWAIT | libc::WNOHANG,
            )
        };
        if rc == -1 {
            return Err(io::Error::last_os_error());
        }
        #[cfg(target_os = "linux")]
        let si_pid = unsafe { info.si_pid() };
        #[cfg(not(target_os = "linux"))]
        let si_pid = info.si_pid;
        if si_pid == 0 {
            return Ok(None);
        }
        #[cfg(target_os = "linux")]
        let si_status = unsafe { info.si_status() };
        #[cfg(not(target_os = "linux"))]
        let si_status = info.si_status;
        Ok(Some((info.si_code, si_status)))
    }

    /// Block until `pid` enters zombie state without reaping it.
    pub(super) fn wait_child_zombie_blocking(pid: libc::pid_t) {
        loop {
            let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
            let rc = unsafe {
                libc::waitid(
                    libc::P_PID,
                    pid as libc::id_t,
                    &mut info,
                    libc::WEXITED | libc::WNOWAIT,
                )
            };
            if rc == 0 {
                break;
            }
            if io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
                break;
            }
        }
    }

    /// Kill the child's entire process group while its zombie still reserves
    /// the PID/PGID so the OS cannot recycle it onto an unrelated process.
    pub(super) fn kill_process_group_while_zombie(pid: libc::pid_t) {
        if pid > 0 {
            unsafe {
                libc::killpg(pid, libc::SIGKILL);
                libc::kill(pid, libc::SIGKILL);
            }
        }
    }

    /// Reap the retained zombie cleanly via `waitpid`.
    pub(super) fn reap_pid(pid: libc::pid_t) {
        if pid <= 0 {
            return;
        }
        loop {
            let rc = unsafe { libc::waitpid(pid, std::ptr::null_mut(), 0) };
            if rc != -1 || io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
                break;
            }
        }
    }

    /// Drain stdout and stderr pipes using `poll()`, enforcing `drain_after_exit`
    /// once `exited_rx` signals child exit so an orphaned grandchild holding
    /// inherited stdout/stderr FDs cannot hang `effect_host.rs`.
    fn drain_pipes(
        mut stdout_pipe: std::process::ChildStdout,
        mut stderr_pipe: std::process::ChildStderr,
        exited_rx: std::fs::File,
        stdout_cap: usize,
        stderr_cap: usize,
        drain_after_exit: Duration,
    ) -> (Vec<u8>, bool, Vec<u8>, bool) {
        set_nonblocking(stdout_pipe.as_raw_fd());
        set_nonblocking(stderr_pipe.as_raw_fd());

        let mut stdout = Vec::new();
        let mut stdout_truncated = false;
        let mut stderr = Vec::new();
        let mut stderr_truncated = false;

        let mut stdout_open = true;
        let mut stderr_open = true;
        let mut stdout_hup = false;
        let mut stderr_hup = false;
        let mut drain_deadline: Option<Instant> = None;
        let mut chunk = [0u8; 8192];

        while stdout_open || stderr_open {
            let writers_all_closed =
                (!stdout_open || stdout_hup) && (!stderr_open || stderr_hup);
            let timeout_ms: libc::c_int = match drain_deadline {
                Some(dl) if !writers_all_closed => {
                    let left = dl.saturating_duration_since(Instant::now());
                    if left.is_zero() {
                        // Drain deadline elapsed while a writer still holds the pipe open.
                        break;
                    }
                    left.as_nanos()
                        .div_ceil(1_000_000)
                        .min(libc::c_int::MAX as u128) as libc::c_int
                }
                _ => -1,
            };

            let mut pfds: [libc::pollfd; 3] = [
                libc::pollfd {
                    fd: -1,
                    events: 0,
                    revents: 0,
                };
                3
            ];
            let mut idx_stdout: Option<usize> = None;
            let mut idx_stderr: Option<usize> = None;
            let mut idx_exited: Option<usize> = None;
            let mut nfds = 0usize;

            if stdout_open {
                idx_stdout = Some(nfds);
                pfds[nfds] = libc::pollfd {
                    fd: stdout_pipe.as_raw_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                };
                nfds += 1;
            }
            if stderr_open {
                idx_stderr = Some(nfds);
                pfds[nfds] = libc::pollfd {
                    fd: stderr_pipe.as_raw_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                };
                nfds += 1;
            }
            if drain_deadline.is_none() {
                idx_exited = Some(nfds);
                pfds[nfds] = libc::pollfd {
                    fd: exited_rx.as_raw_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                };
                nfds += 1;
            }

            let rc = unsafe { libc::poll(pfds.as_mut_ptr(), nfds as libc::nfds_t, timeout_ms) };
            if rc < 0 {
                if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                break;
            }
            if rc == 0 {
                // Poll timed out; top of loop checks deadline.
                continue;
            }

            if let Some(i) = idx_exited {
                if pfds[i].revents != 0 {
                    drain_deadline = Some(Instant::now() + drain_after_exit);
                }
            }

            if let Some(i) = idx_stdout {
                let revents = pfds[i].revents;
                if (revents & libc::POLLHUP) != 0 {
                    stdout_hup = true;
                }
                if revents != 0 {
                    loop {
                        match stdout_pipe.read(&mut chunk) {
                            Ok(0) => {
                                stdout_open = false;
                                break;
                            }
                            Ok(n) => {
                                if stdout.len() < stdout_cap {
                                    let take = (stdout_cap - stdout.len()).min(n);
                                    stdout.extend_from_slice(&chunk[..take]);
                                    if take < n {
                                        stdout_truncated = true;
                                    }
                                } else {
                                    stdout_truncated = true;
                                }
                            }
                            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                            Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                            Err(_) => {
                                stdout_open = false;
                                break;
                            }
                        }
                    }
                }
            }

            if let Some(i) = idx_stderr {
                let revents = pfds[i].revents;
                if (revents & libc::POLLHUP) != 0 {
                    stderr_hup = true;
                }
                if revents != 0 {
                    loop {
                        match stderr_pipe.read(&mut chunk) {
                            Ok(0) => {
                                stderr_open = false;
                                break;
                            }
                            Ok(n) => {
                                if stderr.len() < stderr_cap {
                                    let take = (stderr_cap - stderr.len()).min(n);
                                    stderr.extend_from_slice(&chunk[..take]);
                                    if take < n {
                                        stderr_truncated = true;
                                    }
                                } else {
                                    stderr_truncated = true;
                                }
                            }
                            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                            Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                            Err(_) => {
                                stderr_open = false;
                                break;
                            }
                        }
                    }
                }
            }
        }

        (stdout, stdout_truncated, stderr, stderr_truncated)
    }

    pub(super) fn run_hardened_process(
        spec: &SpawnSpec,
        timeout: Duration,
        drain_after_exit: Duration,
        label: &str,
    ) -> Result<HardenedProcessOutput, String> {
        let (mut child, exited_rx, exited_tx) = {
            // Serialize pipe creation and fork/exec so CLOEXEC/FD races cannot
            // leak pipes across concurrent spawns.
            let _spawn_guard = SPAWN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let (exited_rx, exited_tx) = create_cloexec_pipe().map_err(|e| {
                format!("HZ_PRECONDITION_FAILED: {label} exit pipe failed: {e}")
            })?;
            let mut cmd = Command::new(&spec.program);
            cmd.args(&spec.args);
            cmd.current_dir(&spec.cwd);
            cmd.env_clear();
            for (k, v) in &spec.env {
                cmd.env(k, v);
            }
            if spec.stdin.is_some() {
                cmd.stdin(Stdio::piped());
            } else {
                cmd.stdin(Stdio::null());
            }
            cmd.stdout(Stdio::piped());
            cmd.stderr(Stdio::piped());
            unsafe {
                cmd.pre_exec(|| {
                    if libc::setpgid(0, 0) != 0 {
                        return Err(io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
            let child = cmd
                .spawn()
                .map_err(|e| format!("HZ_PRECONDITION_FAILED: {label} failed: {e}"))?;
            (child, exited_rx, exited_tx)
        };

        let pid = child.id() as libc::pid_t;
        if let Some(ref bytes) = spec.stdin {
            match child.stdin.take() {
                Some(mut stdin) => {
                    // Hooks may ignore stdin (e.g. `bash -c 'printf …'`). If the
                    // child exits before consuming the pipe, write_all returns
                    // BrokenPipe — treat that as non-fatal and continue observe.
                    if let Err(e) = stdin.write_all(bytes) {
                        if e.kind() != std::io::ErrorKind::BrokenPipe {
                            kill_process_group_while_zombie(pid);
                            reap_pid(pid);
                            return Err(format!(
                                "HZ_PRECONDITION_FAILED: {label} stdin write failed: {e}"
                            ));
                        }
                    }
                    // Drop closes the pipe so a still-running child sees EOF.
                    drop(stdin);
                }
                None => {
                    kill_process_group_while_zombie(pid);
                    reap_pid(pid);
                    return Err(format!("HZ_PRECONDITION_FAILED: {label} missing stdin pipe"));
                }
            }
        }
        let stdout_pipe = child.stdout.take().ok_or_else(|| {
            kill_process_group_while_zombie(pid);
            reap_pid(pid);
            format!("HZ_PRECONDITION_FAILED: {label} missing stdout pipe")
        })?;
        let stderr_pipe = child.stderr.take().ok_or_else(|| {
            kill_process_group_while_zombie(pid);
            reap_pid(pid);
            format!("HZ_PRECONDITION_FAILED: {label} missing stderr pipe")
        })?;
        // Dropping `Child` neither waits nor kills; we manage zombie retention
        // via `waitid(WNOWAIT)` and reap explicitly via `waitpid`.
        drop(child);

        let reader = thread::spawn(move || {
            drain_pipes(
                stdout_pipe,
                stderr_pipe,
                exited_rx,
                SHELL_STDOUT_CAP,
                SHELL_STDERR_CAP,
                drain_after_exit,
            )
        });

        let deadline = Instant::now() + timeout;
        let (si_code, si_status) = loop {
            match wait_child_zombie_nonblocking(pid) {
                Ok(Some((code, status))) => break (code, status),
                Ok(None) => {
                    if Instant::now() >= deadline {
                        kill_process_group_while_zombie(pid);
                        wait_child_zombie_blocking(pid);
                        reap_pid(pid);
                        drop(exited_tx);
                        drop(reader);
                        return Err(format!(
                            "HZ_PRECONDITION_FAILED: {label} timed out after {}ms",
                            timeout.as_millis()
                        ));
                    }
                    thread::sleep(Duration::from_millis(20));
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) => {
                    kill_process_group_while_zombie(pid);
                    reap_pid(pid);
                    drop(exited_tx);
                    drop(reader);
                    return Err(format!("HZ_PRECONDITION_FAILED: {label} wait failed: {e}"));
                }
            }
        };

        // Zombie is still retained here: PID/PGID cannot be recycled by the OS
        // while we tear down any surviving process-group members.
        kill_process_group_while_zombie(pid);
        reap_pid(pid);
        // Signal reader thread that the child has exited; starts DRAIN_AFTER_EXIT.
        drop(exited_tx);

        let (stdout, stdout_truncated, stderr, stderr_truncated) =
            reader.join().unwrap_or_default();
        if si_code != libc::CLD_EXITED {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: {label} process terminated by signal"
            ));
        }
        Ok(HardenedProcessOutput {
            stdout,
            stdout_truncated,
            stderr,
            stderr_truncated,
            exit_code: si_status,
        })
    }
}

#[cfg(windows)]
mod win_proc {
    use super::*;
    use std::ffi::{c_void, OsStr};
    use std::io;
    use std::marker::PhantomData;
    use std::mem::{size_of, size_of_val};
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::ptr::{null, null_mut};
    use std::sync::mpsc;

    use windows_sys::Win32::Foundation::{
        ERROR_ACCESS_DENIED, GENERIC_READ, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0,
        WAIT_TIMEOUT,
    };
    use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };

    pub(super) const PROC_THREAD_ATTRIBUTE_HANDLE_LIST: usize = 0x0002_0002;
    pub(super) const PROC_THREAD_ATTRIBUTE_JOB_LIST: usize = 0x0002_000D;
    const EXTENDED_STARTUPINFO_PRESENT: u32 = 0x0008_0000;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const CREATE_UNICODE_ENVIRONMENT: u32 = 0x0000_0400;
    const STARTF_USESTDHANDLES: u32 = 0x0000_0100;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: i32 = 9;
    const HANDLE_FLAG_INHERIT: u32 = 0x0000_0001;
    const INFINITE: u32 = 0xFFFF_FFFF;

    #[repr(C)]
    #[derive(Default)]
    struct StartupInfoW {
        cb: u32,
        lp_reserved: *mut u16,
        lp_desktop: *mut u16,
        lp_title: *mut u16,
        dw_x: u32,
        dw_y: u32,
        dw_x_size: u32,
        dw_y_size: u32,
        dw_x_count_chars: u32,
        dw_y_count_chars: u32,
        dw_fill_attribute: u32,
        dw_flags: u32,
        w_show_window: u16,
        cb_reserved2: u16,
        lp_reserved2: *mut u8,
        h_std_input: HANDLE,
        h_std_output: HANDLE,
        h_std_error: HANDLE,
    }

    #[repr(C)]
    struct StartupInfoExW {
        startup_info: StartupInfoW,
        lp_attribute_list: *mut c_void,
    }

    #[repr(C)]
    #[derive(Default)]
    struct ProcessInformation {
        h_process: HANDLE,
        h_thread: HANDLE,
        dw_process_id: u32,
        dw_thread_id: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(
            lp_job_attributes: *const SECURITY_ATTRIBUTES,
            lp_name: *const u16,
        ) -> HANDLE;
        fn SetInformationJobObject(
            h_job: HANDLE,
            job_object_information_class: i32,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: u32,
        ) -> i32;
        fn TerminateJobObject(h_job: HANDLE, u_exit_code: u32) -> i32;
        #[cfg(test)]
        pub(super) fn IsProcessInJob(
            process_handle: HANDLE,
            job_handle: HANDLE,
            result: *mut i32,
        ) -> i32;
        fn InitializeProcThreadAttributeList(
            lp_attribute_list: *mut c_void,
            dw_attribute_count: u32,
            dw_flags: u32,
            lp_size: *mut usize,
        ) -> i32;
        fn UpdateProcThreadAttribute(
            lp_attribute_list: *mut c_void,
            dw_flags: u32,
            attribute: usize,
            lp_value: *const c_void,
            cb_size: usize,
            lp_previous_value: *mut c_void,
            lp_return_size: *const usize,
        ) -> i32;
        fn DeleteProcThreadAttributeList(lp_attribute_list: *mut c_void);
        fn CreateProcessW(
            lp_application_name: *const u16,
            lp_command_line: *mut u16,
            lp_process_attributes: *const SECURITY_ATTRIBUTES,
            lp_thread_attributes: *const SECURITY_ATTRIBUTES,
            b_inherit_handles: i32,
            dw_creation_flags: u32,
            lp_environment: *const c_void,
            lp_current_directory: *const u16,
            lp_startup_info: *const StartupInfoW,
            lp_process_information: *mut ProcessInformation,
        ) -> i32;
        pub(super) fn WaitForSingleObject(h_handle: HANDLE, dw_milliseconds: u32) -> u32;
        pub(super) fn GetExitCodeProcess(h_process: HANDLE, lp_exit_code: *mut u32) -> i32;
        fn TerminateProcess(h_process: HANDLE, u_exit_code: u32) -> i32;
        fn CreatePipe(
            h_read_pipe: *mut HANDLE,
            h_write_pipe: *mut HANDLE,
            lp_pipe_attributes: *const SECURITY_ATTRIBUTES,
            n_size: u32,
        ) -> i32;
        fn SetHandleInformation(h_object: HANDLE, dw_mask: u32, dw_flags: u32) -> i32;
    }

    fn owned_handle(handle: HANDLE) -> io::Result<OwnedHandle> {
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
    }

    fn inheritable_sa() -> SECURITY_ATTRIBUTES {
        SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: null_mut(),
            bInheritHandle: 1,
        }
    }

    fn create_pipe_pair() -> io::Result<(OwnedHandle, OwnedHandle)> {
        let sa = inheritable_sa();
        let mut read_h: HANDLE = null_mut();
        let mut write_h: HANDLE = null_mut();
        if unsafe { CreatePipe(&mut read_h, &mut write_h, &sa, 64 * 1024) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let read = owned_handle(read_h)?;
        let write = owned_handle(write_h)?;
        // Parent read end must never be inherited by child processes.
        if unsafe { SetHandleInformation(read.as_raw_handle(), HANDLE_FLAG_INHERIT, 0) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok((read, write))
    }

    fn null_stdin_handle() -> io::Result<OwnedHandle> {
        let name: Vec<u16> = "NUL\0".encode_utf16().collect();
        let sa = inheritable_sa();
        owned_handle(unsafe {
            CreateFileW(
                name.as_ptr(),
                GENERIC_READ,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                &sa,
                OPEN_EXISTING,
                0,
                null_mut(),
            )
        })
    }

    /// Child inherits the read end; parent keeps a non-inheritable write end (**984**).
    fn create_stdin_pipe_pair() -> io::Result<(OwnedHandle, OwnedHandle)> {
        let sa = inheritable_sa();
        let mut read_h: HANDLE = null_mut();
        let mut write_h: HANDLE = null_mut();
        if unsafe { CreatePipe(&mut read_h, &mut write_h, &sa, 64 * 1024) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let read = owned_handle(read_h)?;
        let write = owned_handle(write_h)?;
        if unsafe { SetHandleInformation(write.as_raw_handle(), HANDLE_FLAG_INHERIT, 0) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok((read, write))
    }

    fn wide_os(value: &OsStr) -> io::Result<Vec<u16>> {
        let mut w: Vec<u16> = value.encode_wide().collect();
        if w.contains(&0) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "path contains NUL",
            ));
        }
        w.push(0);
        Ok(w)
    }

    fn append_arg(line: &mut Vec<u16>, arg: &str) {
        let quote = arg.is_empty() || arg.contains([' ', '\t']);
        if quote {
            line.push('"' as u16);
        }
        let mut backslashes = 0usize;
        for unit in arg.encode_utf16() {
            if unit == '\\' as u16 {
                backslashes += 1;
            } else {
                if unit == '"' as u16 {
                    line.extend((0..=backslashes).map(|_| '\\' as u16));
                }
                backslashes = 0;
            }
            line.push(unit);
        }
        if quote {
            line.extend((0..backslashes).map(|_| '\\' as u16));
            line.push('"' as u16);
        }
    }

    fn command_line(program: &str, args: &[String]) -> io::Result<Vec<u16>> {
        if program.contains(['\0', '"']) || args.iter().any(|a| a.contains('\0')) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "command cannot be passed to child process",
            ));
        }
        let mut line = Vec::new();
        line.push('"' as u16);
        line.extend(program.encode_utf16());
        line.push('"' as u16);
        for arg in args {
            line.push(' ' as u16);
            append_arg(&mut line, arg);
        }
        line.push(0);
        Ok(line)
    }

    fn environment_block(env: &[(String, String)]) -> io::Result<Vec<u16>> {
        let mut entries: Vec<(String, String)> = Vec::with_capacity(env.len());
        for (key, value) in env {
            if key.is_empty()
                || key == "="
                || key.contains('\0')
                || value.contains('\0')
                || key.strip_prefix('=').unwrap_or(key).contains('=')
            {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "invalid environment variable for child process",
                ));
            }
            entries.push((key.clone(), value.clone()));
        }
        entries.sort_by(|a, b| {
            a.0.to_ascii_lowercase()
                .cmp(&b.0.to_ascii_lowercase())
                .then_with(|| b.0.cmp(&a.0))
        });
        entries.dedup_by(|a, b| a.0.eq_ignore_ascii_case(&b.0));
        let mut block = Vec::new();
        if entries.is_empty() {
            block.push(0);
        }
        for (key, value) in entries {
            block.extend(key.encode_utf16());
            block.push('=' as u16);
            block.extend(value.encode_utf16());
            block.push(0);
        }
        block.push(0);
        Ok(block)
    }

    pub(super) struct Job(OwnedHandle);

    impl Job {
        pub(super) fn new() -> io::Result<Self> {
            let job = owned_handle(unsafe { CreateJobObjectW(null(), null()) })?;
            let mut limits = JobObjectExtendedLimitInformation::default();
            limits.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if unsafe {
                SetInformationJobObject(
                    job.as_raw_handle(),
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    (&limits as *const JobObjectExtendedLimitInformation).cast(),
                    size_of_val(&limits) as u32,
                )
            } == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(Self(job))
        }

        pub(super) fn handle(&self) -> HANDLE {
            self.0.as_raw_handle()
        }

        pub(super) fn terminate(&self) {
            unsafe {
                let _ = TerminateJobObject(self.0.as_raw_handle(), 1);
            }
        }
    }

    struct Attributes<'a> {
        _buffer: Vec<usize>,
        list: *mut c_void,
        _attached: PhantomData<&'a ()>,
    }

    impl<'a> Attributes<'a> {
        fn new(handles: &'a [HANDLE], jobs: Option<&'a [HANDLE]>) -> io::Result<Self> {
            let mut entries = vec![(
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                handles.as_ptr().cast::<c_void>(),
                size_of_val(handles),
            )];
            if let Some(jobs) = jobs {
                entries.push((
                    PROC_THREAD_ATTRIBUTE_JOB_LIST,
                    jobs.as_ptr().cast::<c_void>(),
                    size_of_val(jobs),
                ));
            }
            let mut bytes = 0usize;
            unsafe {
                InitializeProcThreadAttributeList(null_mut(), entries.len() as u32, 0, &mut bytes);
            }
            if bytes == 0 {
                return Err(io::Error::last_os_error());
            }
            let mut buffer = vec![0usize; bytes.div_ceil(size_of::<usize>())];
            let list = buffer.as_mut_ptr().cast::<c_void>();
            if unsafe {
                InitializeProcThreadAttributeList(list, entries.len() as u32, 0, &mut bytes)
            } == 0
            {
                return Err(io::Error::last_os_error());
            }
            let this = Self {
                _buffer: buffer,
                list,
                _attached: PhantomData,
            };
            for &(attribute, value, length) in &entries {
                if unsafe {
                    UpdateProcThreadAttribute(
                        this.list,
                        0,
                        attribute,
                        value,
                        length,
                        null_mut(),
                        null(),
                    )
                } == 0
                {
                    return Err(io::Error::last_os_error());
                }
            }
            Ok(this)
        }

        fn list(&self) -> *mut c_void {
            self.list
        }
    }

    impl Drop for Attributes<'_> {
        fn drop(&mut self) {
            unsafe {
                DeleteProcThreadAttributeList(self.list);
            }
        }
    }

    pub(super) struct SpawnedWinProcess {
        pub(super) process: OwnedHandle,
        pub(super) job: Option<Job>,
    }

    fn create_process_once(
        spec: &SpawnSpec,
        stdin: &OwnedHandle,
        stdout_write: &OwnedHandle,
        stderr_write: &OwnedHandle,
        job: Option<&Job>,
    ) -> io::Result<OwnedHandle> {
        let handles = [
            stdin.as_raw_handle(),
            stdout_write.as_raw_handle(),
            stderr_write.as_raw_handle(),
        ];
        let jobs = job.map(|j| [j.handle()]);
        let attributes = Attributes::new(&handles, jobs.as_ref().map(|j| j.as_slice()))?;
        let mut cmdline = command_line(&spec.program, &spec.args)?;
        let env_block = environment_block(&spec.env)?;
        let cwd_wide = wide_os(spec.cwd.as_os_str())?;

        let startup = StartupInfoExW {
            startup_info: StartupInfoW {
                cb: size_of::<StartupInfoExW>() as u32,
                dw_flags: STARTF_USESTDHANDLES,
                h_std_input: stdin.as_raw_handle(),
                h_std_output: stdout_write.as_raw_handle(),
                h_std_error: stderr_write.as_raw_handle(),
                ..Default::default()
            },
            lp_attribute_list: attributes.list(),
        };
        let mut info = ProcessInformation::default();
        let created = unsafe {
            CreateProcessW(
                null(),
                cmdline.as_mut_ptr(),
                null(),
                null(),
                1,
                CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT,
                env_block.as_ptr().cast(),
                cwd_wide.as_ptr(),
                (&startup as *const StartupInfoExW).cast(),
                &mut info,
            )
        };
        if created == 0 {
            return Err(io::Error::last_os_error());
        }
        let process = owned_handle(info.h_process)?;
        drop(owned_handle(info.h_thread)?);
        Ok(process)
    }

    pub(super) fn spawn_in_job(
        spec: &SpawnSpec,
    ) -> io::Result<(SpawnedWinProcess, std::fs::File, std::fs::File)> {
        let (stdin_child, stdin_parent_write) = if spec.stdin.is_some() {
            let (read, write) = create_stdin_pipe_pair()?;
            (read, Some(write))
        } else {
            (null_stdin_handle()?, None)
        };
        let (stdout_read, stdout_write) = create_pipe_pair()?;
        let (stderr_read, stderr_write) = create_pipe_pair()?;
        let job = Job::new().ok();

        let (process, job) = match create_process_once(
            spec,
            &stdin_child,
            &stdout_write,
            &stderr_write,
            job.as_ref(),
        ) {
            Ok(process) => (process, job),
            Err(err)
                if job.is_some() && err.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32) =>
            {
                let process =
                    create_process_once(spec, &stdin_child, &stdout_write, &stderr_write, None)?;
                (process, None)
            }
            Err(err) => return Err(err),
        };
        // Drop parent copies of child stdio ends so EOF arrives on child exit.
        drop(stdin_child);
        drop(stdout_write);
        drop(stderr_write);
        if let (Some(bytes), Some(write_h)) = (spec.stdin.as_ref(), stdin_parent_write) {
            use std::io::Write;
            let mut file = std::fs::File::from(write_h);
            file.write_all(bytes)?;
            drop(file);
        }

        Ok((
            SpawnedWinProcess { process, job },
            std::fs::File::from(stdout_read),
            std::fs::File::from(stderr_read),
        ))
    }

    fn recv_with_deadline(
        rx: &mpsc::Receiver<(Vec<u8>, bool)>,
        deadline: Instant,
    ) -> (Vec<u8>, bool) {
        let left = deadline.saturating_duration_since(Instant::now());
        rx.recv_timeout(left).unwrap_or_default()
    }

    pub(super) fn run_hardened_process(
        spec: &SpawnSpec,
        timeout: Duration,
        drain_after_exit: Duration,
        label: &str,
    ) -> Result<HardenedProcessOutput, String> {
        let (spawned, stdout_file, stderr_file) = spawn_in_job(spec)
            .map_err(|e| format!("HZ_PRECONDITION_FAILED: {label} failed: {e}"))?;

        let (stdout_tx, stdout_rx) = mpsc::channel();
        let (stderr_tx, stderr_rx) = mpsc::channel();
        thread::spawn(move || {
            let _ = stdout_tx.send(read_pipe_capped(stdout_file, SHELL_STDOUT_CAP));
        });
        thread::spawn(move || {
            let _ = stderr_tx.send(read_pipe_capped(stderr_file, SHELL_STDERR_CAP));
        });

        let wait_ms = timeout
            .as_millis()
            .min((INFINITE - 1) as u128) as u32;
        // Wait on the process handle BEFORE calling GetExitCodeProcess so a
        // process exiting with code 259 (STILL_ACTIVE) is never mistaken for
        // still running.
        let wait_rc = unsafe { WaitForSingleObject(spawned.process.as_raw_handle(), wait_ms) };
        if wait_rc == WAIT_TIMEOUT {
            if let Some(ref job) = spawned.job {
                job.terminate();
            } else {
                unsafe {
                    let _ = TerminateProcess(spawned.process.as_raw_handle(), 1);
                }
            }
            unsafe {
                let _ = WaitForSingleObject(spawned.process.as_raw_handle(), 5_000);
            }
            drop(spawned);
            return Err(format!(
                "HZ_PRECONDITION_FAILED: {label} timed out after {}ms",
                timeout.as_millis()
            ));
        }
        if wait_rc != WAIT_OBJECT_0 {
            let err = io::Error::last_os_error();
            if let Some(ref job) = spawned.job {
                job.terminate();
            } else {
                unsafe {
                    let _ = TerminateProcess(spawned.process.as_raw_handle(), 1);
                }
            }
            drop(spawned);
            return Err(format!(
                "HZ_PRECONDITION_FAILED: {label} wait failed: {err}"
            ));
        }

        let mut exit_code: u32 = 0;
        if unsafe { GetExitCodeProcess(spawned.process.as_raw_handle(), &mut exit_code) } == 0 {
            let err = io::Error::last_os_error();
            drop(spawned);
            return Err(format!(
                "HZ_PRECONDITION_FAILED: {label} exit code failed: {err}"
            ));
        }
        // Tear down any remaining descendants in the job object immediately.
        if let Some(ref job) = spawned.job {
            job.terminate();
        }
        drop(spawned);

        let drain_deadline = Instant::now() + drain_after_exit;
        let (stdout, stdout_truncated) = recv_with_deadline(&stdout_rx, drain_deadline);
        let (stderr, stderr_truncated) = recv_with_deadline(&stderr_rx, drain_deadline);

        Ok(HardenedProcessOutput {
            stdout,
            stdout_truncated,
            stderr,
            stderr_truncated,
            exit_code: exit_code as i32,
        })
    }
}

fn run_hardened_process(
    spec: &SpawnSpec,
    timeout: Duration,
    drain_after_exit: Duration,
    label: &str,
) -> Result<HardenedProcessOutput, String> {
    #[cfg(unix)]
    {
        unix_proc::run_hardened_process(spec, timeout, drain_after_exit, label)
    }
    #[cfg(windows)]
    {
        win_proc::run_hardened_process(spec, timeout, drain_after_exit, label)
    }
}

#[cfg(all(test, unix))]
static REDUCED_SHELL_SWAP_TO_SYMLINK: std::sync::Mutex<Option<(std::path::PathBuf, std::path::PathBuf)>> =
    std::sync::Mutex::new(None);

#[cfg(all(test, unix))]
fn apply_reduced_shell_test_swap() {
    let swap = REDUCED_SHELL_SWAP_TO_SYMLINK
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    if let Some((dest, target)) = swap {
        let _ = std::fs::remove_file(&dest);
        let _ = std::fs::remove_dir(&dest);
        if let Err(e) = std::os::unix::fs::symlink(&target, &dest) {
            // Parallel reduced-shell tests share one swap slot; a raced
            // AlreadyExists after a successful peer swap is acceptable.
            if e.kind() != std::io::ErrorKind::AlreadyExists {
                panic!("test symlink swap: {e}");
            }
        }
    }
}

#[cfg(unix)]
fn copy_reduced_cp_nofollow(
    sandbox_root: &Path,
    cwd: &Path,
    parsed: &crate::effect_evidence::ParsedShellFsMutate,
) -> Result<(), String> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::io::{AsRawFd, FromRawFd};

    let from_raw = parsed.raw_path_from.as_deref().ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: kernel cp missing source path".to_string()
    })?;
    let src = if Path::new(from_raw).is_absolute() {
        PathBuf::from(from_raw)
    } else {
        cwd.join(from_raw)
    };
    let dst = if Path::new(&parsed.raw_path).is_absolute() {
        PathBuf::from(&parsed.raw_path)
    } else {
        cwd.join(&parsed.raw_path)
    };
    if !crate::guard::path_contained_in(sandbox_root, &src)
        || !crate::guard::path_contained_in(sandbox_root, &dst)
    {
        return Err(
            "HZ_PRECONDITION_FAILED: kernel cp path must stay inside sandboxRoot".to_string(),
        );
    }
    let src_parent = src.parent().ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: kernel cp source has no parent".to_string()
    })?;
    let dst_parent = dst.parent().ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: kernel cp destination has no parent".to_string()
    })?;
    let src_name = src.file_name().ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: kernel cp source has no file name".to_string()
    })?;
    let dst_name = dst.file_name().ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: kernel cp destination has no file name".to_string()
    })?;

    fn open_dir(path: &Path) -> Result<std::fs::File, String> {
        let c = CString::new(path.as_os_str().as_bytes()).map_err(|_| {
            "HZ_PRECONDITION_FAILED: kernel cp directory path contains NUL".to_string()
        })?;
        let fd = unsafe {
            libc::open(
                c.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::ELOOP) {
                return Err(
                    "HZ_PRECONDITION_FAILED: kernel cp refuses symlink directory (O_NOFOLLOW)"
                        .to_string(),
                );
            }
            return Err(format!(
                "HZ_PRECONDITION_FAILED: kernel cp directory open failed: {err}"
            ));
        }
        Ok(unsafe { std::fs::File::from_raw_fd(fd) })
    }

    fn openat_name(dir: &std::fs::File, name: &std::ffi::OsStr, flags: i32, mode: libc::mode_t) -> Result<std::fs::File, String> {
        let c = CString::new(name.as_bytes()).map_err(|_| {
            "HZ_PRECONDITION_FAILED: kernel cp file name contains NUL".to_string()
        })?;
        let fd = unsafe { libc::openat(dir.as_raw_fd(), c.as_ptr(), flags, mode as libc::c_uint) };
        if fd < 0 {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::ELOOP) {
                return Err(
                    "HZ_PRECONDITION_FAILED: kernel cp refuses symlink (O_NOFOLLOW)".to_string(),
                );
            }
            return Err(format!("HZ_PRECONDITION_FAILED: kernel cp openat failed: {err}"));
        }
        Ok(unsafe { std::fs::File::from_raw_fd(fd) })
    }

    fn ensure_regular_fd(file: &std::fs::File, label: &str) -> Result<(), String> {
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(file.as_raw_fd(), &mut st) } != 0 {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: kernel cp {label} fstat failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        if ((st.st_mode as u32) & (libc::S_IFMT as u32)) != (libc::S_IFREG as u32) {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: kernel cp refuses non-regular {label}"
            ));
        }
        Ok(())
    }

    let src_dir = open_dir(src_parent)?;
    let dst_dir = open_dir(dst_parent)?;
    let mut src_file = openat_name(
        &src_dir,
        src_name,
        libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK,
        0,
    )?;
    ensure_regular_fd(&src_file, "source")?;
    let mut dst_file = openat_name(
        &dst_dir,
        dst_name,
        libc::O_WRONLY | libc::O_CREAT | libc::O_TRUNC | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK,
        0o644,
    )?;
    ensure_regular_fd(&dst_file, "destination")?;
    std::io::copy(&mut src_file, &mut dst_file)
        .map_err(|e| format!("HZ_PRECONDITION_FAILED: kernel cp copy failed: {e}"))?;
    Ok(())
}

#[cfg(unix)]
fn touch_reduced_nofollow(
    sandbox_root: &Path,
    cwd: &Path,
    parsed: &crate::effect_evidence::ParsedShellFsMutate,
) -> Result<(), String> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::io::{AsRawFd, FromRawFd};

    let dst = if Path::new(&parsed.raw_path).is_absolute() {
        PathBuf::from(&parsed.raw_path)
    } else {
        cwd.join(&parsed.raw_path)
    };
    if !crate::guard::path_contained_in(sandbox_root, &dst) {
        return Err(
            "HZ_PRECONDITION_FAILED: kernel touch path must stay inside sandboxRoot".to_string(),
        );
    }
    let parent = dst.parent().ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: kernel touch path has no parent".to_string()
    })?;
    let name = dst.file_name().ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: kernel touch path has no file name".to_string()
    })?;
    let parent_c = CString::new(parent.as_os_str().as_bytes()).map_err(|_| {
        "HZ_PRECONDITION_FAILED: kernel touch directory path contains NUL".to_string()
    })?;
    let dir_fd = unsafe {
        libc::open(
            parent_c.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if dir_fd < 0 {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::ELOOP) {
            return Err(
                "HZ_PRECONDITION_FAILED: kernel touch refuses symlink directory (O_NOFOLLOW)"
                    .to_string(),
            );
        }
        return Err(format!(
            "HZ_PRECONDITION_FAILED: kernel touch directory open failed: {err}"
        ));
    }
    let dir = unsafe { std::fs::File::from_raw_fd(dir_fd) };
    let name_c = CString::new(name.as_bytes()).map_err(|_| {
        "HZ_PRECONDITION_FAILED: kernel touch file name contains NUL".to_string()
    })?;
    let fd = unsafe {
        libc::openat(
            dir.as_raw_fd(),
            name_c.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK,
            0o644,
        )
    };
    if fd < 0 {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::ELOOP) {
            return Err(
                "HZ_PRECONDITION_FAILED: kernel touch refuses symlink (O_NOFOLLOW)".to_string(),
            );
        }
        return Err(format!("HZ_PRECONDITION_FAILED: kernel touch openat failed: {err}"));
    }
    let file = unsafe { std::fs::File::from_raw_fd(fd) };
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(file.as_raw_fd(), &mut st) } != 0 {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: kernel touch fstat failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    if ((st.st_mode as u32) & (libc::S_IFMT as u32)) != (libc::S_IFREG as u32) {
        return Err(
            "HZ_PRECONDITION_FAILED: kernel touch refuses non-regular file".to_string(),
        );
    }
    let rc = unsafe { libc::futimens(file.as_raw_fd(), std::ptr::null()) };
    if rc != 0 {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: kernel touch futimens failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(())
}

const FS_DELTA_MAX_FILES: usize = 10_000;
const FS_DELTA_MAX_FILE_BYTES: u64 = 16 * 1024 * 1024;

fn in_kernel_fs_enabled() -> bool {
    std::env::var("HZ_EFFECT_HOST_IN_KERNEL_FS").map(|v| v.trim() != "0").unwrap_or(true)
}

fn fs_delta_observe_enabled() -> bool {
    std::env::var("HZ_EFFECT_HOST_FS_DELTA").map(|v| v.trim() != "0").unwrap_or(true)
}

pub fn kernel_extended_enabled() -> bool {
    // Refuse-by-default (rulings 914/918): mcp.invoke / hook.exec stay named
    // refusals unless the operator opts in with =1. Default-on previously
    // metadata-settled MCP without execution and spawned hooks — release hole.
    match std::env::var("HZ_EFFECT_HOST_KERNEL_EXTENDED") {
        Ok(v) => {
            let t = v.trim();
            t == "1" || t.eq_ignore_ascii_case("true") || t.eq_ignore_ascii_case("yes")
        }
        Err(_) => false,
    }
}

fn rel_to_workspace(workspace: &Path, cwd: &Path, raw_path: &str) -> Result<PathBuf, String> {
    let ws_canon = crate::guard::lexical_resolve(workspace).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: in-kernel fs op could not resolve workspace".to_string()
    })?;
    let candidate = if Path::new(raw_path).is_absolute() {
        PathBuf::from(raw_path)
    } else {
        cwd.join(raw_path)
    };
    // Preserve leaf symlink: resolve ONLY the parent directory so
    // `fs_delta_observe::in_kernel_*` receives the actual leaf entry and can
    // enforce O_NOFOLLOW / unlinkat on leaf symlinks instead of following them.
    let leaf = candidate.file_name().ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: in-kernel fs op path has no leaf component".to_string()
    })?;
    if leaf == "." || leaf == ".." {
        return Err(
            "HZ_PRECONDITION_FAILED: in-kernel fs op refuses dot leaf component".to_string(),
        );
    }
    let parent = candidate.parent().ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: in-kernel fs op path has no parent".to_string()
    })?;
    if !crate::guard::path_contained_in(workspace, parent) {
        return Err(
            "HZ_PRECONDITION_FAILED: in-kernel fs op parent must stay inside sandboxRoot"
                .to_string(),
        );
    }
    let resolved_parent = crate::guard::lexical_resolve(parent).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: in-kernel fs op parent could not be resolved".to_string()
    })?;
    let rel_parent = resolved_parent.strip_prefix(&ws_canon).map_err(|_| {
        "HZ_PRECONDITION_FAILED: in-kernel fs op path escaped sandboxRoot".to_string()
    })?;
    Ok(rel_parent.join(leaf))
}

/// P0-2: Execute reduced shell FS argv directly in-kernel via `fs_delta_observe`
/// O_NOFOLLOW primitives (touch/rm/mv/install/mkdir/rmdir/truncate/ln/cp/chmod).
/// Returns `Ok(Some((receipt, reason)))` when handled; never returns `Ok(None)`
/// Outcome of an in-kernel reduced FS op: receipt, shape tag, and optional captured stdout.
pub type InKernelFsOpOutcome = (crate::fs_delta_observe::FsOpReceipt, &'static str, Vec<u8>);

/// for a successfully parsed reduced shape (Cp is no longer deferred).
/// Third tuple field is captured stdout for shapes that echo (tee); empty otherwise.
pub fn try_execute_in_kernel_fs_op(
    workspace: &Path,
    cwd: &Path,
    argv: &[String],
    parsed: &crate::effect_evidence::ParsedShellFsMutate,
    stdin: &[u8],
) -> Result<Option<InKernelFsOpOutcome>, String> {
    use crate::effect_evidence::ShellFsMutateShape;
    use crate::fs_delta_observe::{
        in_kernel_install, in_kernel_mv, in_kernel_rm, in_kernel_touch,
    };

    match parsed.shape {
        ShellFsMutateShape::Touch => {
            let mut last = None;
            for raw in crate::effect_evidence::parsed_shell_fs_all_raw_paths(parsed) {
                let rel = rel_to_workspace(workspace, cwd, raw)?;
                let receipt = in_kernel_touch(workspace, &rel)
                    .map_err(|e| format!("HZ_PRECONDITION_FAILED: {e}"))?;
                last = Some(receipt);
            }
            let receipt = last.ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: in-kernel touch missing path".to_string()
            })?;
            Ok(Some((
                receipt,
                "kernel touch via fs_delta_observe::in_kernel_touch (O_NOFOLLOW); touch was not spawned",
                Vec::new(),
            )))
        }
        ShellFsMutateShape::Rm => {
            let force = argv.iter().any(|a| a == "-f" || a == "--force")
                || (argv.len() >= 3 && argv[1] == "-f");
            let mut last = None;
            for raw in crate::effect_evidence::parsed_shell_fs_all_raw_paths(parsed) {
                let rel = rel_to_workspace(workspace, cwd, raw)?;
                let receipt = in_kernel_rm(workspace, &rel, force)
                    .map_err(|e| format!("HZ_PRECONDITION_FAILED: {e}"))?;
                last = Some(receipt);
            }
            let receipt = last.ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: in-kernel rm missing path".to_string()
            })?;
            Ok(Some((
                receipt,
                "kernel rm via fs_delta_observe::in_kernel_rm (O_NOFOLLOW); rm was not spawned",
                Vec::new(),
            )))
        }
        ShellFsMutateShape::Mv => {
            let src_raw = parsed.raw_path_from.as_deref().ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: in-kernel mv missing source path".to_string()
            })?;
            let src_rel = rel_to_workspace(workspace, cwd, src_raw)?;
            let dst_rel = rel_to_workspace(workspace, cwd, &parsed.raw_path)?;
            let receipt = in_kernel_mv(workspace, &src_rel, &dst_rel)
                .map_err(|e| format!("HZ_PRECONDITION_FAILED: {e}"))?;
            Ok(Some((
                receipt,
                "kernel mv via fs_delta_observe::in_kernel_mv (O_NOFOLLOW); mv was not spawned",
                Vec::new(),
            )))
        }
        ShellFsMutateShape::Install => {
            let src_raw = parsed.raw_path_from.as_deref().ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: in-kernel install missing source path".to_string()
            })?;
            let src_rel = rel_to_workspace(workspace, cwd, src_raw)?;
            let dst_rel = rel_to_workspace(workspace, cwd, &parsed.raw_path)?;
            let mode = if argv.len() == 5 && argv[1] == "-m" {
                u32::from_str_radix(argv[2].trim_start_matches("0o"), 8).ok()
            } else {
                None
            };
            let receipt = in_kernel_install(workspace, &src_rel, &dst_rel, mode)
                .map_err(|e| format!("HZ_PRECONDITION_FAILED: {e}"))?;
            Ok(Some((
                receipt,
                "kernel install via fs_delta_observe::in_kernel_install (O_NOFOLLOW); install was not spawned",
                Vec::new(),
            )))
        }
        ShellFsMutateShape::Rmdir => {
            let mut last = None;
            for raw in crate::effect_evidence::parsed_shell_fs_all_raw_paths(parsed) {
                let rel = rel_to_workspace(workspace, cwd, raw)?;
                let receipt = crate::fs_delta_observe::in_kernel_rmdir(workspace, &rel)
                    .map_err(|e| format!("HZ_PRECONDITION_FAILED: {e}"))?;
                last = Some(receipt);
            }
            let receipt = last.ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: in-kernel rmdir missing path".to_string()
            })?;
            Ok(Some((
                receipt,
                "kernel rmdir via fs_delta_observe::in_kernel_rmdir; rmdir was not spawned",
                Vec::new(),
            )))
        }
        ShellFsMutateShape::Mkdir => {
            let mut last = None;
            for raw in crate::effect_evidence::parsed_shell_fs_all_raw_paths(parsed) {
                let rel = rel_to_workspace(workspace, cwd, raw)?;
                let receipt = crate::fs_delta_observe::in_kernel_mkdir(workspace, &rel, false)
                    .map_err(|e| format!("HZ_PRECONDITION_FAILED: {e}"))?;
                last = Some(receipt);
            }
            let receipt = last.ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: in-kernel mkdir missing path".to_string()
            })?;
            Ok(Some((
                receipt,
                "kernel mkdir via fs_delta_observe::in_kernel_mkdir; mkdir was not spawned",
                Vec::new(),
            )))
        }
        ShellFsMutateShape::MkdirParents => {
            let mut last = None;
            for raw in crate::effect_evidence::parsed_shell_fs_all_raw_paths(parsed) {
                let rel = rel_to_workspace(workspace, cwd, raw)?;
                let receipt = crate::fs_delta_observe::in_kernel_mkdir(workspace, &rel, true)
                    .map_err(|e| format!("HZ_PRECONDITION_FAILED: {e}"))?;
                last = Some(receipt);
            }
            let receipt = last.ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: in-kernel mkdir -p missing path".to_string()
            })?;
            Ok(Some((
                receipt,
                "kernel mkdir -p via fs_delta_observe::in_kernel_mkdir; mkdir was not spawned",
                Vec::new(),
            )))
        }
        ShellFsMutateShape::Truncate => {
            let rel = rel_to_workspace(workspace, cwd, &parsed.raw_path)?;
            let size = if argv.len() == 4 && argv[1] == "-s" {
                argv[2]
                    .parse::<u64>()
                    .map_err(|_| "HZ_PRECONDITION_FAILED: truncate -s size is not a u64".to_string())?
            } else {
                0
            };
            let receipt = crate::fs_delta_observe::in_kernel_truncate(workspace, &rel, size)
                .map_err(|e| format!("HZ_PRECONDITION_FAILED: {e}"))?;
            Ok(Some((
                receipt,
                "kernel truncate via fs_delta_observe::in_kernel_truncate; truncate was not spawned",
                Vec::new(),
            )))
        }
        ShellFsMutateShape::Tee | ShellFsMutateShape::TeeAppend => {
            let append = matches!(parsed.shape, ShellFsMutateShape::TeeAppend);
            let mut last = None;
            for raw in crate::effect_evidence::parsed_shell_fs_all_raw_paths(parsed) {
                let rel = rel_to_workspace(workspace, cwd, raw)?;
                let receipt =
                    crate::fs_delta_observe::in_kernel_tee(workspace, &rel, stdin, append)
                        .map_err(|e| format!("HZ_PRECONDITION_FAILED: {e}"))?;
                last = Some(receipt);
            }
            let receipt = last.ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: in-kernel tee missing path".to_string()
            })?;
            let reason = if append {
                "kernel tee -a via fs_delta_observe::in_kernel_tee (O_NOFOLLOW); tee was not spawned"
            } else {
                "kernel tee via fs_delta_observe::in_kernel_tee (O_NOFOLLOW); tee was not spawned"
            };
            // tee echoes stdin to stdout once; return a copy for streamEvidence.
            Ok(Some((receipt, reason, stdin.to_vec())))
        }
        ShellFsMutateShape::Sponge => {
            let rel = rel_to_workspace(workspace, cwd, &parsed.raw_path)?;
            let receipt = crate::fs_delta_observe::in_kernel_tee(workspace, &rel, stdin, false)
                .map_err(|e| format!("HZ_PRECONDITION_FAILED: {e}"))?;
            Ok(Some((
                receipt,
                "kernel sponge via fs_delta_observe::in_kernel_tee (O_NOFOLLOW); sponge was not spawned",
                // moreutils sponge absorbs stdin — no stdout echo.
                Vec::new(),
            )))
        }
        ShellFsMutateShape::Ln => {
            let src_raw = parsed.raw_path_from.as_deref().ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: in-kernel ln missing source path".to_string()
            })?;
            let src_rel = rel_to_workspace(workspace, cwd, src_raw)?;
            let dst_rel = rel_to_workspace(workspace, cwd, &parsed.raw_path)?;
            let receipt = crate::fs_delta_observe::in_kernel_ln(workspace, &src_rel, &dst_rel)
                .map_err(|e| format!("HZ_PRECONDITION_FAILED: {e}"))?;
            Ok(Some((
                receipt,
                "kernel ln via fs_delta_observe::in_kernel_ln (O_NOFOLLOW); ln was not spawned",
                Vec::new(),
            )))
        }
        ShellFsMutateShape::LnSymbolic => {
            let target_text = parsed.raw_path_from.as_deref().ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: in-kernel ln -s missing target text".to_string()
            })?;
            // Absolute targets are textual only (may point outside sandbox); the
            // link path itself must stay inside the workspace.
            let link_rel = rel_to_workspace(workspace, cwd, &parsed.raw_path)?;
            let receipt =
                crate::fs_delta_observe::in_kernel_symlink(workspace, target_text, &link_rel)
                    .map_err(|e| format!("HZ_PRECONDITION_FAILED: {e}"))?;
            Ok(Some((
                receipt,
                "kernel ln -s via fs_delta_observe::in_kernel_symlink (O_NOFOLLOW); ln was not spawned",
                Vec::new(),
            )))
        }
        ShellFsMutateShape::Cp => {
            let src_raw = parsed.raw_path_from.as_deref().ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: in-kernel cp missing source path".to_string()
            })?;
            let src_rel = rel_to_workspace(workspace, cwd, src_raw)?;
            let dst_rel = rel_to_workspace(workspace, cwd, &parsed.raw_path)?;
            let receipt = crate::fs_delta_observe::in_kernel_cp(workspace, &src_rel, &dst_rel)
                .map_err(|e| format!("HZ_PRECONDITION_FAILED: {e}"))?;
            Ok(Some((
                receipt,
                "kernel cp via fs_delta_observe::in_kernel_cp (atomic O_NOFOLLOW); cp was not spawned",
                Vec::new(),
            )))
        }
        ShellFsMutateShape::Chmod => {
            let mode = argv
                .get(1)
                .and_then(|s| crate::effect_evidence::parse_chmod_octal_mode(s))
                .ok_or_else(|| {
                    "HZ_PRECONDITION_FAILED: in-kernel chmod missing octal mode".to_string()
                })?;
            let mut last = None;
            for raw in crate::effect_evidence::parsed_shell_fs_all_raw_paths(parsed) {
                let rel = rel_to_workspace(workspace, cwd, raw)?;
                let receipt = crate::fs_delta_observe::in_kernel_chmod(workspace, &rel, mode)
                    .map_err(|e| format!("HZ_PRECONDITION_FAILED: {e}"))?;
                last = Some(receipt);
            }
            let receipt = last.ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: in-kernel chmod missing path".to_string()
            })?;
            Ok(Some((
                receipt,
                "kernel chmod via fs_delta_observe::in_kernel_chmod (O_NOFOLLOW); chmod was not spawned",
                Vec::new(),
            )))
        }
    }
}

fn execute_shell_exec(
    params: &Value,
    ledger: &mut HermeticEffectLedger,
    effect_id: &str,
) -> Result<Value, String> {
    let sandbox_root = string_param(params, "sandboxRoot")?;
    let argv = shell_argv_from_spec(params)?;
    let cwd_raw = shell_cwd_from_spec(params)?;
    let root = Path::new(&sandbox_root);
    let resolved_cwd = match cwd_raw {
        None => crate::guard::lexical_resolve(root).ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: effect.execute shell.exec sandboxRoot could not be resolved"
                .to_string()
        })?,
        Some(ref raw) => {
            let candidate = candidate_read_path(root, raw);
            if !crate::guard::path_contained_in(root, &candidate) {
                return Err(
                    "HZ_PRECONDITION_FAILED: effect.execute shell.exec cwd must resolve inside sandboxRoot"
                        .to_string(),
                );
            }
            crate::guard::lexical_resolve(&candidate).ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: effect.execute shell.exec cwd could not be resolved"
                    .to_string()
            })?
        }
    };
    let program = &argv[0];
    if program.contains('\0') {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute shell.exec program must not contain NUL"
                .to_string(),
        );
    }
    // P0-2: anything without a reduced postimage or a stream-only allowlist
    // entry can mutate or reach the network. Refuse before spawn. Reduced
    // shapes and stream-only programs still run.
    let side_effect = crate::effect_evidence::classify_shell_argv_side_effect(&argv);
    if matches!(
        side_effect,
        crate::effect_evidence::ShellSideEffectClass::ArbitraryFs
            | crate::effect_evidence::ShellSideEffectClass::LikelyNet
            | crate::effect_evidence::ShellSideEffectClass::Unknown
    ) {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: effect.execute shell.exec refuses unobserved {} argv before spawn (never shell-net enforced)",
            crate::effect_evidence::shell_side_effect_class_label(side_effect)
        ));
    }
    let reduced = crate::effect_evidence::parse_reduced_shell_fs_mutate_argv(&argv);
    if let Some(parsed) = &reduced {
        crate::effect_evidence::preflight_reduced_shell_fs_targets(root, &resolved_cwd, parsed)?;
    }
    let pre_fs_snapshot = if fs_delta_observe_enabled() {
        crate::fs_delta_observe::capture_workspace_snapshot(
            root,
            FS_DELTA_MAX_FILES,
            FS_DELTA_MAX_FILE_BYTES,
        )
        .ok()
    } else {
        None
    };
    #[cfg(all(test, unix))]
    apply_reduced_shell_test_swap();
    // Optional UTF-8 stdin (same cap as hook.exec; **1232** tee echo / spawn feed).
    let stdin_bytes = hook_stdin_from_spec(params)?;
    let stdin_slice = stdin_bytes.as_deref().unwrap_or(&[]);
    #[allow(unused_mut)]
    let mut kernel_owned: Option<&'static str> = None;
    let mut kernel_owned_stdout: Vec<u8> = Vec::new();
    let mut in_kernel_fs_receipt: Option<crate::fs_delta_observe::FsOpReceipt> = None;
    if in_kernel_fs_enabled() {
        if let Some(parsed) = reduced.as_ref() {
            if let Some((receipt, reason, owned_stdout)) =
                try_execute_in_kernel_fs_op(root, &resolved_cwd, &argv, parsed, stdin_slice)?
            {
                in_kernel_fs_receipt = Some(receipt);
                kernel_owned = Some(reason);
                kernel_owned_stdout = owned_stdout;
            }
        }
    }
    #[cfg(unix)]
    if kernel_owned.is_none() {
        if let Some(parsed) = reduced.as_ref() {
            match parsed.shape {
                crate::effect_evidence::ShellFsMutateShape::Cp => {
                    copy_reduced_cp_nofollow(root, &resolved_cwd, parsed)?;
                    kernel_owned = Some("kernel cp via openat O_NOFOLLOW; cp was not spawned");
                }
                crate::effect_evidence::ShellFsMutateShape::Touch => {
                    for raw in crate::effect_evidence::parsed_shell_fs_all_raw_paths(parsed) {
                        let one = crate::effect_evidence::ParsedShellFsMutate {
                            shape: crate::effect_evidence::ShellFsMutateShape::Touch,
                            raw_path: raw.to_string(),
                            raw_path_from: None,
                            raw_paths_extra: Vec::new(),
                        };
                        touch_reduced_nofollow(root, &resolved_cwd, &one)?;
                    }
                    kernel_owned = Some("kernel touch via openat O_NOFOLLOW; touch was not spawned");
                }
                _ => {}
            }
        }
    }
    // P0-2/1027: when spawn-path mkdir -p (in-kernel disabled or unavailable),
    // snapshot which resultant dirs already exist so postimages can stamp created.
    let mut spawn_mkdir_p_preexist: Option<std::collections::HashSet<String>> = None;
    let (
        stdout,
        stdout_truncated,
        stderr,
        stderr_truncated,
        exit_code,
        sandbox_wrapped,
        sandbox_wrap_reason,
        sandbox_exec_path,
    ) = if let Some(reason) = kernel_owned {
        (
            kernel_owned_stdout,
            false,
            Vec::new(),
            false,
            0,
            false,
            reason.to_string(),
            None,
        )
    } else {
        if let Some(parsed) = reduced.as_ref() {
            if matches!(
                parsed.shape,
                crate::effect_evidence::ShellFsMutateShape::MkdirParents
                    | crate::effect_evidence::ShellFsMutateShape::Mkdir
            ) {
                spawn_mkdir_p_preexist = Some(
                    crate::effect_evidence::preexist_mkdir_p_relative_dirs(
                        root,
                        &resolved_cwd,
                        parsed,
                    )?,
                );
            }
        }
        let (spec, sandbox_wrapped, sandbox_wrap_reason, sandbox_exec_path) =
            shell_exec_spawn(&argv, root, &resolved_cwd, stdin_bytes)?;
        let out = run_hardened_process(
            &spec,
            shell_exec_timeout_for_call(params),
            DRAIN_AFTER_EXIT,
            "effect.execute shell.exec",
        )?;
        (
            out.stdout,
            out.stdout_truncated,
            out.stderr,
            out.stderr_truncated,
            out.exit_code,
            sandbox_wrapped,
            sandbox_wrap_reason,
            sandbox_exec_path,
        )
    };
    // D-5/P0-2: a genuine second observation. The captured bytes are written
    // and re-read through an independent I/O path; the digests are compared, so
    // a truncated or corrupted capture fails the evidence gate instead of being
    // "confirmed" by hashing one buffer twice.
    let stdout_second = reread_captured_stream(&stdout);
    let stderr_second = reread_captured_stream(&stderr);
    let stdout_obs = crate::effect_evidence::observe_captured_stream_digest_with_second(
        &stdout,
        stdout_second.as_deref(),
    );
    let stderr_obs = crate::effect_evidence::observe_captured_stream_digest_with_second(
        &stderr,
        stderr_second.as_deref(),
    );
    let stream_digest_stable =
        crate::effect_evidence::shell_exec_result_digest_stable(&stdout_obs, &stderr_obs);
    let mut shell_fs_postimages: Option<Value> = None;
    let mut shell_fs_postimage_stable = true;
    if let Some(parsed) = crate::effect_evidence::parse_reduced_shell_fs_mutate_argv(&argv) {
        let (rows, stable) =
            crate::effect_evidence::observe_shell_fs_postimages(root, &resolved_cwd, &parsed)?;
        shell_fs_postimage_stable = stable;
        if let Some(arr) = rows.as_array() {
            if !arr.is_empty() {
                shell_fs_postimages = Some(rows);
            }
        }
    }
    let result_digest_stable = stream_digest_stable && shell_fs_postimage_stable;
    let phases = ledger.record_hermetic(effect_id);
    let verdict = reconcile(
        &phases,
        Some(HERMETIC_OBSERVE_RECEIPT_ID),
        Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
        Some(result_digest_stable),
        None,
        if shell_fs_postimages.is_some() {
            Some(shell_fs_postimage_stable)
        } else {
            None
        },
    );
    let mut out = json!({
        "verdict": verdict.as_str(),
        "effectId": effect_id,
        "phases": ["allow", "execute", "observe"],
        "exitCode": exit_code,
        "resultDigestStable": result_digest_stable,
        "shellCwd": resolved_cwd.to_string_lossy(),
        "stdoutTruncated": stdout_truncated,
        "stderrTruncated": stderr_truncated,
        "sandboxExecWrapped": sandbox_wrapped,
        "sandboxExecWrapReason": sandbox_wrap_reason,
        // The shell tool exists to show the model what the command printed.
        // Digest-only evidence made every kernel-routed `ls`/`cat`/test run
        // blank, so the captured (already capped) bytes travel with the result.
        "stdout": String::from_utf8_lossy(&stdout),
        "stderr": String::from_utf8_lossy(&stderr),
        // Honesty: false means the temp-file second read was unavailable, so
        // only one capture exists (never claim a comparison that did not run).
        "stdoutDoubleObserved": stdout_second.is_some(),
        "stderrDoubleObserved": stderr_second.is_some(),
    });
    if stdout_obs.observation_stable {
        if let Some(d) = stdout_obs.digest {
            out["stdoutDigest"] = json!(d);
            // Hex ferry for OwnerLog streamEvidence archive (removed after
            // settle archive; not part of the durable resultDigest binding).
            out["stdoutHex"] = json!(crate::canon::hex_encode(&stdout));
        }
    } else if let Some(c) = stdout_obs.confirm_digest {
        out["stdoutConfirmDigest"] = json!(c);
    }
    if stderr_obs.observation_stable {
        if let Some(d) = stderr_obs.digest {
            out["stderrDigest"] = json!(d);
            out["stderrHex"] = json!(crate::canon::hex_encode(&stderr));
        }
    } else if let Some(c) = stderr_obs.confirm_digest {
        out["stderrConfirmDigest"] = json!(c);
    }
    if let Some(path) = sandbox_exec_path {
        out["sandboxExecPath"] = json!(path);
    }
    if let Some(mut rows) = shell_fs_postimages {
        // P0-2/1019: when in-kernel mkdir -p recorded created-delta (**1018**),
        // stamp each shellPostimages directory row with created true/false.
        // P0-2/1027: spawn-path uses the pre-spawn exist set (created = !preexisted).
        if let Some(arr) = rows.as_array_mut() {
            let root_prefix = format!("{}/", root.to_string_lossy().replace('\\', "/"));
            let stamp_created = |row: &mut Value, was_created: bool| {
                row["created"] = json!(was_created);
            };
            if let Some(receipt) = in_kernel_fs_receipt.as_ref() {
                if receipt.op == "mkdir" {
                    let created: std::collections::HashSet<String> = receipt
                        .src_path
                        .as_deref()
                        .unwrap_or("")
                        .split('\n')
                        .filter(|s| !s.is_empty())
                        .map(|s| s.replace('\\', "/"))
                        .collect();
                    for row in arr.iter_mut() {
                        let path = row
                            .get("path")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .replace('\\', "/");
                        let rel = path
                            .strip_prefix(&root_prefix)
                            .unwrap_or(path.as_str());
                        let was_created = created.iter().any(|c| c == rel || path.ends_with(c));
                        stamp_created(row, was_created);
                    }
                }
            } else if let Some(preexist) = spawn_mkdir_p_preexist.as_ref() {
                for row in arr.iter_mut() {
                    let path = row
                        .get("path")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .replace('\\', "/");
                    let rel = path
                        .strip_prefix(&root_prefix)
                        .unwrap_or(path.as_str());
                    let was_created = !preexist.iter().any(|c| c == rel || path.ends_with(c));
                    stamp_created(row, was_created);
                }
            }
        }
        out["shellPostimages"] = rows;
        out["shellFsPostimageStable"] = json!(shell_fs_postimage_stable);
    }
    if let Some(receipt) = in_kernel_fs_receipt {
        out["inKernelFsReceipt"] = serde_json::to_value(receipt).unwrap_or(Value::Null);
    }
    if let Some(before) = pre_fs_snapshot {
        if let Ok(after) = crate::fs_delta_observe::capture_workspace_snapshot(
            root,
            FS_DELTA_MAX_FILES,
            FS_DELTA_MAX_FILE_BYTES,
        ) {
            let backend = crate::fs_delta_observe::probe_fs_observation_backend();
            let backend_val = serde_json::to_value(&backend)
                .unwrap_or_else(|_| json!({ "backend": "workspace_snapshot_fallback" }));
            let backend_name = backend_val
                .get("backend")
                .and_then(Value::as_str)
                .unwrap_or("workspace_snapshot_fallback");
            let delta = crate::fs_delta_observe::compute_fs_delta(&before, &after);
            let mut fs_delta_json = json!({
                "backend": backend_name,
                "created": delta.created,
                "modified": delta.modified,
                "deleted": delta.deleted,
            });
            if let Some(reason) = backend_val.get("reason").and_then(Value::as_str) {
                fs_delta_json["backendReason"] = json!(reason);
            }
            out["fsDelta"] = fs_delta_json;
        }
    }
    Ok(out)
}

fn execute_fs_delete(
    params: &Value,
    ledger: &mut HermeticEffectLedger,
    effect_id: &str,
) -> Result<Value, String> {
    let sandbox_root = string_param(params, "sandboxRoot")?;
    let raw_path = read_path_from_spec(params)?;
    verify_expected_preimage(params, "fs.delete")?;
    let root = Path::new(&sandbox_root);
    let candidate = candidate_read_path(root, &raw_path);
    if !crate::guard::path_contained_in(root, &candidate) {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute fs.delete path must resolve inside sandboxRoot"
                .to_string(),
        );
    }
    refuse_symlink_leaf_candidate(&candidate, "fs.delete")?;
    let resolved = crate::guard::lexical_resolve(&candidate).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: effect.execute fs.delete path could not be resolved".to_string()
    })?;
    let resolved =
        crate::sandbox_path_verify::recheck_path_in_sandbox(root, &candidate, Some(&resolved))?;
    // P0-3/1028: pin parent directory across leaf pin → unlink (complements **1026**).
    let parent = resolved
        .parent()
        .ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: effect.execute fs.delete path has no parent directory"
                .to_string()
        })?
        .to_path_buf();
    let parent_identity = crate::sandbox_path_verify::dir_identity_nofollow(&parent)?;
    // P0-3/1020: pin leaf (dev,ino) across preimage→unlink (refuse symlink / identity swap).
    let identity = crate::sandbox_path_verify::path_identity_nofollow(&resolved)?;
    let resolved =
        crate::sandbox_path_verify::recheck_path_in_sandbox(root, &candidate, Some(&resolved))?;
    crate::sandbox_path_verify::assert_path_identity_unchanged(&resolved, identity)?;
    crate::sandbox_path_verify::assert_dir_identity_unchanged(&parent, parent_identity)?;
    // P0-3/1066: pass execute-path leaf/parent pins into the deleter.
    crate::sandbox_atomic_write::delete_file_in_sandbox_with_pins(
        root,
        &resolved,
        Some(identity),
        Some(parent_identity),
    )?;
    let primary_missing = file_missing_stable(&resolved);
    let confirm_missing = file_missing_stable(&resolved);
    let observation_stable = primary_missing && confirm_missing;
    let phases = ledger.record_hermetic(effect_id);
    let content_digest = if observation_stable {
        Some(EMPTY_SHA256_HEX)
    } else {
        None
    };
    let result_obs = crate::effect_evidence::observe_kernel_fs_mutation_result_digest(
        crate::effect_evidence::FsMutationResultKind::Delete,
        &raw_path,
        content_digest,
        None,
    );
    let verdict = reconcile(
        &phases,
        Some(HERMETIC_OBSERVE_RECEIPT_ID),
        Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
        Some(result_obs.observation_stable),
        None,
        Some(observation_stable),
    );
    let mut out = json!({
        "verdict": verdict.as_str(),
        "effectId": effect_id,
        "phases": ["allow", "execute", "observe"],
        "postimageObservationStable": observation_stable,
        "resultDigestStable": result_obs.observation_stable,
        "deletePath": resolved.to_string_lossy(),
    });
    if observation_stable {
        out["contentDigest"] = json!(EMPTY_SHA256_HEX);
    }
    if let Some(d) = result_obs.digest {
        out["resultDigest"] = json!(d);
    }
    Ok(out)
}

fn execute_fs_rename(
    params: &Value,
    ledger: &mut HermeticEffectLedger,
    effect_id: &str,
) -> Result<Value, String> {
    let sandbox_root = string_param(params, "sandboxRoot")?;
    let (raw_from, raw_to) = rename_paths_from_spec(params)?;
    verify_expected_preimage(params, "fs.rename")?;
    let root = Path::new(&sandbox_root);
    let from_candidate = candidate_read_path(root, &raw_from);
    let to_candidate = candidate_read_path(root, &raw_to);
    if !crate::guard::path_contained_in(root, &from_candidate) {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute fs.rename source must resolve inside sandboxRoot"
                .to_string(),
        );
    }
    if !crate::guard::path_contained_in(root, &to_candidate) {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute fs.rename destination must resolve inside sandboxRoot"
                .to_string(),
        );
    }
    refuse_symlink_leaf_candidate(&from_candidate, "fs.rename source")?;
    refuse_symlink_leaf_candidate(&to_candidate, "fs.rename destination")?;
    let from_resolved = crate::guard::lexical_resolve(&from_candidate).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: effect.execute fs.rename source could not be resolved".to_string()
    })?;
    let to_resolved = crate::guard::lexical_resolve(&to_candidate).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: effect.execute fs.rename destination could not be resolved"
            .to_string()
    })?;
    let from_resolved = crate::sandbox_path_verify::recheck_path_in_sandbox(
        root,
        &from_candidate,
        Some(&from_resolved),
    )?;
    // P0-3/1006: pin source (dev,ino) across preimage→rename commit.
    let source_identity =
        crate::sandbox_path_verify::path_identity_nofollow(&from_resolved)?;
    // P0-3/1008: pin destination parent (+ existing dest leaf); refuse dest symlink.
    let (dest_parent_identity, dest_leaf_identity) =
        crate::sandbox_path_verify::pin_rename_destination_endpoints(&to_resolved)?;
    let from_resolved = crate::sandbox_path_verify::recheck_path_in_sandbox(
        root,
        &from_candidate,
        Some(&from_resolved),
    )?;
    let to_resolved =
        crate::sandbox_path_verify::recheck_path_in_sandbox(root, &to_candidate, Some(&to_resolved))?;
    crate::sandbox_path_verify::assert_path_identity_unchanged(&from_resolved, source_identity)?;
    crate::sandbox_path_verify::assert_rename_destination_endpoints_unchanged(
        &to_resolved,
        dest_parent_identity,
        dest_leaf_identity,
    )?;
    // P0-3/1067: pass execute-path source/dest pins into the renamer.
    crate::sandbox_atomic_write::rename_file_in_sandbox_with_pins(
        root,
        &from_resolved,
        &to_resolved,
        Some(source_identity),
        Some(dest_parent_identity),
        dest_leaf_identity,
    )?;
    finish_fs_postimage_mutation_json(
        ledger,
        effect_id,
        "renameToPath",
        &raw_to,
        Some(crate::effect_evidence::FsMutationResultKind::Rename),
        Some(&raw_from),
        &to_resolved,
    )
}

/// User config dir resolution mirroring TS `userConfigDir()` (ruling **1293**):
/// `HZ_HOME_CONFIG_DIR` override (tests/embedders), else legacy `~/.hzcode`
/// when it exists, else `~/.config/horizon`.
pub(crate) fn home_config_dir() -> PathBuf {
    if let Ok(override_dir) = std::env::var("HZ_HOME_CONFIG_DIR") {
        let trimmed = override_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_default();
    let legacy = home.join(".hzcode");
    if legacy.exists() {
        legacy
    } else {
        home.join(".config").join("horizon")
    }
}

const SQLITE_EXEC_MAX_STATEMENTS: usize = 512;
const SQLITE_EXEC_MAX_PARAMS: usize = 64;
const SQLITE_SAVEPOINT_BATCH_SIZE: usize = 1024;

/// Execute SQLite statements in chunks of up to `SQLITE_SAVEPOINT_BATCH_SIZE`
/// (1024), wrapping each chunk in its own `SAVEPOINT` so a failing batch rolls
/// back cleanly without leaving a dangling savepoint.
pub(crate) fn execute_batch_savepoint(
    conn: &mut rusqlite::Connection,
    statements: &[(String, Vec<rusqlite::types::Value>)],
) -> Result<u64, String> {
    let mut total_changed: u64 = 0;
    for (batch_idx, chunk) in statements.chunks(SQLITE_SAVEPOINT_BATCH_SIZE).enumerate() {
        let sp_name = format!("hz_batch_{batch_idx}");
        conn.execute_batch(&format!("SAVEPOINT {sp_name};"))
            .map_err(|e| {
                format!("HZ_PRECONDITION_FAILED: sqlite savepoint begin failed: {e}")
            })?;
        let mut batch_changed: u64 = 0;
        let mut batch_err: Option<String> = None;
        for (sql, stmt_params) in chunk {
            match conn.execute(sql, rusqlite::params_from_iter(stmt_params.iter())) {
                Ok(n) => batch_changed += n as u64,
                Err(e) => {
                    batch_err = Some(format!(
                        "HZ_PRECONDITION_FAILED: effect.execute sqlite.exec statement failed: {e}"
                    ));
                    break;
                }
            }
        }
        if let Some(err) = batch_err {
            let _ = conn.execute_batch(&format!(
                "ROLLBACK TO SAVEPOINT {sp_name}; RELEASE SAVEPOINT {sp_name};"
            ));
            return Err(err);
        }
        conn.execute_batch(&format!("RELEASE SAVEPOINT {sp_name};"))
            .map_err(|e| {
                format!("HZ_PRECONDITION_FAILED: sqlite savepoint release failed: {e}")
            })?;
        total_changed += batch_changed;
    }
    Ok(total_changed)
}

/// Rename an unreadable or corrupt SQLite database file — along with any
/// `-wal` and `-shm` sidecar files — aside to `<path>.unreadable-<timestamp>`
/// without deleting any bytes.
pub(crate) fn replace_corrupt_database(path: &Path) -> Result<PathBuf, String> {
    let ts = crate::time::now_millis();
    let quarantined = PathBuf::from(format!("{}.unreadable-{}", path.display(), ts));
    if fs::symlink_metadata(path).is_ok() {
        fs::rename(path, &quarantined).map_err(|e| {
            format!(
                "HZ_PRECONDITION_FAILED: cannot rename corrupt database {} to {}: {}",
                path.display(),
                quarantined.display(),
                e
            )
        })?;
    }
    for suffix in ["-wal", "-shm"] {
        let sidecar = PathBuf::from(format!("{}{}", path.display(), suffix));
        if fs::symlink_metadata(&sidecar).is_ok() {
            let sidecar_dst = PathBuf::from(format!("{}{}", quarantined.display(), suffix));
            fs::rename(&sidecar, &sidecar_dst).map_err(|e| {
                format!(
                    "HZ_PRECONDITION_FAILED: cannot rename corrupt database sidecar {} to {}: {}",
                    sidecar.display(),
                    sidecar_dst.display(),
                    e
                )
            })?;
        }
    }
    crate::jsonl_append::sync_jsonl_parent_dir_best_effort(&quarantined);
    Ok(quarantined)
}

fn sqlite_json_value(v: &Value) -> Result<rusqlite::types::Value, String> {
    Ok(match v {
        Value::Null => rusqlite::types::Value::Null,
        Value::Bool(b) => rusqlite::types::Value::Integer(if *b { 1 } else { 0 }),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                rusqlite::types::Value::Integer(i)
            } else if let Some(f) = n.as_f64() {
                rusqlite::types::Value::Real(f)
            } else {
                return Err("HZ_PRECONDITION_FAILED: sqlite.exec param number out of range".to_string());
            }
        }
        Value::String(s) => rusqlite::types::Value::Text(s.clone()),
        Value::Array(items) => {
            let mut bytes = Vec::with_capacity(items.len());
            for item in items {
                let n = item.as_u64().ok_or_else(|| {
                    "HZ_PRECONDITION_FAILED: sqlite.exec bytes param must hold integers 0-255".to_string()
                })?;
                bytes.push(u8::try_from(n).map_err(|_| {
                    "HZ_PRECONDITION_FAILED: sqlite.exec bytes param must hold integers 0-255".to_string()
                })?);
            }
            rusqlite::types::Value::Blob(bytes)
        }
        _ => {
            return Err(
                "HZ_PRECONDITION_FAILED: sqlite.exec params must be null/bool/number/string/bytes".to_string(),
            )
        }
    })
}

/// Strip leading SQL whitespace and `-- ...` / `/* ... */` comments so a
/// statement's leading keyword cannot be hidden behind comments.
fn strip_sql_leading_trivia(mut s: &str) -> &str {
    loop {
        s = s.trim_start();
        if let Some(rest) = s.strip_prefix("--") {
            match rest.find('\n') {
                Some(idx) => s = &rest[idx + 1..],
                None => return "",
            }
            continue;
        }
        if let Some(rest) = s.strip_prefix("/*") {
            match rest.find("*/") {
                Some(idx) => s = &rest[idx + 2..],
                None => return "",
            }
            continue;
        }
        return s;
    }
}

fn next_sql_keyword(s: &str) -> (&str, &str) {
    let trimmed = strip_sql_leading_trivia(s);
    let end = trimmed
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .unwrap_or(trimmed.len());
    (&trimmed[..end], &trimmed[end..])
}

/// Defense-in-depth check rejecting `ATTACH` and `DETACH` statements (including
/// comment-prefixed or `EXPLAIN [QUERY PLAN]`-prefixed forms) before SQLite
/// prepares them; `SQLITE_LIMIT_ATTACHED = 0` enforces the same boundary in C.
fn is_sqlite_attach_or_detach(sql: &str) -> bool {
    let (first, mut rest) = next_sql_keyword(sql);
    if first.eq_ignore_ascii_case("attach") || first.eq_ignore_ascii_case("detach") {
        return true;
    }
    if first.eq_ignore_ascii_case("explain") {
        let (second, after_second) = next_sql_keyword(rest);
        if second.eq_ignore_ascii_case("query") {
            let (third, after_third) = next_sql_keyword(after_second);
            if third.eq_ignore_ascii_case("plan") {
                rest = after_third;
            } else {
                rest = after_second;
            }
        }
        let (stmt_kw, _) = next_sql_keyword(rest);
        if stmt_kw.eq_ignore_ascii_case("attach") || stmt_kw.eq_ignore_ascii_case("detach") {
            return true;
        }
    }
    false
}

/// Parse + validate `spec.statements` for sqlite.exec: single statements
/// only (one optional trailing `;`), bounded counts, and no ATTACH/DETACH.
fn parse_sqlite_statements(params: &Value) -> Result<Vec<(String, Vec<rusqlite::types::Value>)>, String> {
    let spec = dispatch_spec(params)?;
    let arr = spec
        .get("statements")
        .and_then(Value::as_array)
        .ok_or_else(|| "effect.execute sqlite.exec requires spec.statements array".to_string())?;
    if arr.is_empty() || arr.len() > SQLITE_EXEC_MAX_STATEMENTS {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: effect.execute sqlite.exec statements must hold 1..={SQLITE_EXEC_MAX_STATEMENTS} entries"
        ));
    }
    let mut out = Vec::with_capacity(arr.len());
    for (i, stmt) in arr.iter().enumerate() {
        let sql_raw = stmt
            .get("sql")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| format!("effect.execute sqlite.exec statements[{i}].sql must be a non-empty string"))?;
        let sql = sql_raw.trim();
        let body = sql.strip_suffix(';').unwrap_or(sql);
        if body.contains(';') {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute sqlite.exec statements[{i}] must be a single statement"
            ));
        }
        if is_sqlite_attach_or_detach(body) {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute sqlite.exec statements[{i}] ATTACH/DETACH is forbidden"
            ));
        }
        let raw_params = stmt.get("params").cloned().unwrap_or(Value::Array(vec![]));
        let params_arr = raw_params.as_array().ok_or_else(|| {
            format!("effect.execute sqlite.exec statements[{i}].params must be an array")
        })?;
        if params_arr.len() > SQLITE_EXEC_MAX_PARAMS {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute sqlite.exec statements[{i}] params exceeds {SQLITE_EXEC_MAX_PARAMS}"
            ));
        }
        let mut values = Vec::with_capacity(params_arr.len());
        for p in params_arr {
            values.push(sqlite_json_value(p)?);
        }
        out.push((body.to_string(), values));
    }
    Ok(out)
}

/// Kernel-owned SQLite execution (ruling 1392): open the DB under the
/// sandbox root, run the prepared statements in one IMMEDIATE transaction,
/// checkpoint, and settle with the postimage digest. Preimage pins the
/// main DB file bytes (WAL frames checkpointed before digest).
fn execute_sqlite_exec(
    params: &Value,
    ledger: &mut HermeticEffectLedger,
    effect_id: &str,
) -> Result<Value, String> {
    let sandbox_root = string_param(params, "sandboxRoot")?;
    let raw_path = write_path_from_spec(params)?;
    let statements = parse_sqlite_statements(params)?;
    verify_expected_preimage(params, "fs.write")?;
    let root = Path::new(&sandbox_root);
    let candidate = candidate_read_path(root, &raw_path);
    if !crate::guard::path_contained_in(root, &candidate) {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute sqlite.exec path must resolve inside sandboxRoot"
                .to_string(),
        );
    }
    refuse_symlink_leaf_candidate(&candidate, "sqlite.exec")?;
    let resolved = crate::guard::lexical_resolve(&candidate).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: effect.execute sqlite.exec path could not be resolved".to_string()
    })?;
    let resolved =
        crate::sandbox_path_verify::recheck_path_in_sandbox(root, &candidate, Some(&resolved))?;
    let parent = resolved.parent().ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: effect.execute sqlite.exec path has no parent directory".to_string()
    })?;
    if !parent.is_dir() {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute sqlite.exec parent directory does not exist".to_string(),
        );
    }
    let is_corrupt = |e: &rusqlite::Error| {
        matches!(
            e.sqlite_error_code(),
            Some(rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase)
        )
    };
    let may_quarantine_db = resolved
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| {
            ext.eq_ignore_ascii_case("db")
                || ext.eq_ignore_ascii_case("sqlite")
                || ext.eq_ignore_ascii_case("sqlite3")
        })
        .unwrap_or(false);
    let mut conn = match rusqlite::Connection::open(&resolved) {
        Ok(c) => c,
        Err(e) => {
            if may_quarantine_db && is_corrupt(&e) {
                if let Ok(quarantined) = replace_corrupt_database(&resolved) {
                    return Err(format!(
                        "HZ_PRECONDITION_FAILED: effect.execute sqlite.exec corrupt database quarantined to {}: {e}",
                        quarantined.display()
                    ));
                }
            }
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute sqlite.exec cannot open database: {e}"
            ));
        }
    };
    conn.set_limit(rusqlite::limits::Limit::SQLITE_LIMIT_ATTACHED, 0);
    if let Err(e) = conn.execute_batch("PRAGMA busy_timeout = 5000;") {
        if may_quarantine_db && is_corrupt(&e) {
            drop(conn);
            if let Ok(quarantined) = replace_corrupt_database(&resolved) {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: effect.execute sqlite.exec corrupt database quarantined to {}: {e}",
                    quarantined.display()
                ));
            }
        }
        return Err(format!(
            "HZ_PRECONDITION_FAILED: effect.execute sqlite.exec pragma failed: {e}"
        ));
    }
    if let Err(e) = conn.execute_batch("BEGIN IMMEDIATE;") {
        if may_quarantine_db && is_corrupt(&e) {
            drop(conn);
            if let Ok(quarantined) = replace_corrupt_database(&resolved) {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: effect.execute sqlite.exec corrupt database quarantined to {}: {e}",
                    quarantined.display()
                ));
            }
        }
        return Err(format!(
            "HZ_PRECONDITION_FAILED: effect.execute sqlite.exec begin failed: {e}"
        ));
    }
    let changed = match execute_batch_savepoint(&mut conn, &statements) {
        Ok(n) => {
            conn.execute_batch("COMMIT;").map_err(|e| {
                format!("HZ_PRECONDITION_FAILED: effect.execute sqlite.exec commit failed: {e}")
            })?;
            n
        }
        Err(err) => {
            let _ = conn.execute_batch("ROLLBACK;");
            return Err(err);
        }
    };
    // Best-effort: fold WAL frames into the main file so the postimage
    // digest covers the logical state. Busy readers can defer this; the
    // next open replays the WAL correctly regardless.
    let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    drop(conn);
    let mut out = finish_fs_postimage_mutation_json(
        ledger,
        effect_id,
        "sqlitePath",
        &raw_path,
        Some(crate::effect_evidence::FsMutationResultKind::Write),
        None,
        &resolved,
    )?;
    if let Some(obj) = out.as_object_mut() {
        obj.insert("sqliteChangedRows".to_string(), json!(changed));
    }
    Ok(out)
}

#[cfg(test)]
mod sqlite_security_tests {
    use super::*;

    #[test]
    fn parse_sqlite_statements_rejects_attach_and_detach_variants() {
        for bad_sql in [
            "ATTACH DATABASE '/tmp/escape.db' AS pwn",
            "attach '/tmp/escape.db' as pwn;",
            "/* comment */ ATTACH DATABASE 'x.db' AS pwn",
            "-- line comment\nATTACH DATABASE 'x.db' AS pwn",
            "EXPLAIN ATTACH DATABASE 'x.db' AS pwn",
            "EXPLAIN QUERY PLAN ATTACH DATABASE 'x.db' AS pwn",
            "DETACH DATABASE main",
            "/* c */ detach pwn",
        ] {
            let params = json!({
                "dispatch": {
                    "kind": "sqlite.exec",
                    "spec": {
                        "path": "app.db",
                        "statements": [{ "sql": bad_sql }]
                    }
                }
            });
            let err = parse_sqlite_statements(&params)
                .expect_err(&format!("expected ATTACH/DETACH rejection for {bad_sql:?}"));
            assert!(err.contains("ATTACH/DETACH"), "unexpected err for {bad_sql:?}: {err}");
        }
    }

    #[test]
    fn parse_sqlite_statements_allows_benign_sql_containing_attach_word() {
        let params = json!({
            "dispatch": {
                "kind": "sqlite.exec",
                "spec": {
                    "path": "app.db",
                    "statements": [
                        { "sql": "CREATE TABLE attachments (id INTEGER PRIMARY KEY, label TEXT)" },
                        { "sql": "INSERT INTO attachments (label) VALUES ('attach file')" }
                    ]
                }
            }
        });
        let stmts = parse_sqlite_statements(&params).expect("benign SQL must parse");
        assert_eq!(stmts.len(), 2);
    }

    #[test]
    fn sqlite_limit_attached_zero_blocks_attach_in_engine() {
        let conn = rusqlite::Connection::open_in_memory().expect("open in-memory db");
        conn.set_limit(rusqlite::limits::Limit::SQLITE_LIMIT_ATTACHED, 0);
        let err = conn
            .execute_batch("ATTACH DATABASE ':memory:' AS extra;")
            .expect_err("SQLITE_LIMIT_ATTACHED=0 must reject ATTACH DATABASE");
        assert!(
            err.to_string().to_ascii_lowercase().contains("too many attached"),
            "unexpected sqlite error: {err}"
        );
    }

    #[test]
    fn execute_batch_savepoint_commits_multi_batch_and_rolls_back_failing_batch() {
        let mut conn = rusqlite::Connection::open_in_memory().expect("open in-memory db");
        conn.execute_batch("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT NOT NULL);")
            .unwrap();

        // Insert 1030 rows (> 1024) to exercise 2 savepoint batches
        let mut stmts = Vec::with_capacity(1030);
        for i in 0..1030i64 {
            stmts.push((
                "INSERT INTO items (id, val) VALUES (?1, ?2)".to_string(),
                vec![
                    rusqlite::types::Value::Integer(i),
                    rusqlite::types::Value::Text(format!("v{i}")),
                ],
            ));
        }
        let changed = execute_batch_savepoint(&mut conn, &stmts).expect("multi-batch insert");
        assert_eq!(changed, 1030);

        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM items", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1030);

        // Failing statement in a batch must roll back the entire batch via SAVEPOINT
        let failing_batch = vec![
            (
                "INSERT INTO items (id, val) VALUES (?1, ?2)".to_string(),
                vec![
                    rusqlite::types::Value::Integer(2000),
                    rusqlite::types::Value::Text("should-rollback".to_string()),
                ],
            ),
            (
                // Violates PRIMARY KEY constraint (id=0 already exists)
                "INSERT INTO items (id, val) VALUES (?1, ?2)".to_string(),
                vec![
                    rusqlite::types::Value::Integer(0),
                    rusqlite::types::Value::Text("dup".to_string()),
                ],
            ),
        ];
        let err = execute_batch_savepoint(&mut conn, &failing_batch)
            .expect_err("duplicate PK must fail batch");
        assert!(err.contains("statement failed"), "unexpected err: {err}");

        // Row 2000 must have been rolled back by the savepoint
        let count_after: i64 = conn
            .query_row("SELECT COUNT(*) FROM items", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count_after, 1030);
    }

    #[test]
    fn replace_corrupt_database_renames_db_and_wal_shm_aside_without_deleting_bytes() {
        let dir = std::env::temp_dir().join(format!("hz-sqlite-corrupt-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let db = dir.join("state.db");
        let wal = PathBuf::from(format!("{}-wal", db.display()));
        let shm = PathBuf::from(format!("{}-shm", db.display()));

        let db_bytes = b"corrupt-sqlite-header-bytes-1234";
        let wal_bytes = b"corrupt-wal-frames-5678";
        let shm_bytes = b"corrupt-shm-index-9012";
        fs::write(&db, db_bytes).unwrap();
        fs::write(&wal, wal_bytes).unwrap();
        fs::write(&shm, shm_bytes).unwrap();

        let quarantined = replace_corrupt_database(&db).expect("quarantine corrupt db");
        assert!(
            quarantined
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("state.db.unreadable-"),
            "unexpected quarantined path: {}",
            quarantined.display()
        );
        // Original paths are cleared for fresh DB creation
        assert!(!db.exists());
        assert!(!wal.exists());
        assert!(!shm.exists());

        // All bytes preserved intact under `<path>.unreadable-<timestamp>` (+ `-wal`/`-shm`)
        assert_eq!(fs::read(&quarantined).unwrap(), db_bytes);
        assert_eq!(
            fs::read(PathBuf::from(format!("{}-wal", quarantined.display()))).unwrap(),
            wal_bytes
        );
        assert_eq!(
            fs::read(PathBuf::from(format!("{}-shm", quarantined.display()))).unwrap(),
            shm_bytes
        );

        let _ = fs::remove_dir_all(&dir);
    }
}

fn execute_fs_write(
    params: &Value,
    ledger: &mut HermeticEffectLedger,
    effect_id: &str,
) -> Result<Value, String> {
    let sandbox_root = string_param(params, "sandboxRoot")?;
    let raw_path = write_path_from_spec(params)?;
    let payload = write_payload_from_spec(params)?;
    verify_expected_preimage(params, "fs.write")?;
    let root = Path::new(&sandbox_root);
    let candidate = candidate_read_path(root, &raw_path);
    if !crate::guard::path_contained_in(root, &candidate) {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute fs.write path must resolve inside sandboxRoot"
                .to_string(),
        );
    }
    refuse_symlink_leaf_candidate(&candidate, "fs.write")?;
    let resolved = crate::guard::lexical_resolve(&candidate).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: effect.execute fs.write path could not be resolved".to_string()
    })?;
    let resolved =
        crate::sandbox_path_verify::recheck_path_in_sandbox(root, &candidate, Some(&resolved))?;
    // P0-3/1029: when parent already exists, pin it across overwrite/create→commit
    // (complements atomic-write **1024**; create_dir_all path still pinned inside).
    let parent = resolved
        .parent()
        .ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: effect.execute fs.write path has no parent directory"
                .to_string()
        })?
        .to_path_buf();
    let parent_identity = match std::fs::symlink_metadata(&parent) {
        Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => {
            Some(crate::sandbox_path_verify::dir_identity_nofollow(&parent)?)
        }
        Ok(_) | Err(_) => None,
    };
    // P0-3/1000: when overwriting an existing leaf, refuse symlink and pin
    // (dev,ino) across the preimage→commit window. Create-path raced-leaf
    // refuse + in-writer overwrite identity pin live in sandbox_atomic_write
    // (**1063**/**1064** / Bun **1060**/**1050**).
    let overwrite_identity = match std::fs::symlink_metadata(&resolved) {
        Ok(_) => Some(crate::sandbox_path_verify::path_identity_nofollow(&resolved)?),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute fs.write path lstat failed: {e}"
            ));
        }
    };
    let resolved =
        crate::sandbox_path_verify::recheck_path_in_sandbox(root, &candidate, Some(&resolved))?;
    if let Some(identity) = overwrite_identity {
        crate::sandbox_path_verify::assert_path_identity_unchanged(&resolved, identity)?;
    }
    if let Some(parent_identity) = parent_identity {
        crate::sandbox_path_verify::assert_dir_identity_unchanged(&parent, parent_identity)?;
    }
    // P0-3/1065: pass execute-path leaf/parent pins into the atomic writer
    // (Bun writeAtomic expectedLeaf/expectedParent **1056**/**1061** parity).
    crate::sandbox_atomic_write::write_bytes_atomic_in_sandbox_with_pins(
        root,
        &resolved,
        &payload,
        overwrite_identity,
        parent_identity,
    )?;
    finish_fs_postimage_mutation_json(
        ledger,
        effect_id,
        "writePath",
        &raw_path,
        Some(crate::effect_evidence::FsMutationResultKind::Write),
        None,
        &resolved,
    )
}

/* ------------------------- git.commit (ruling 1304) ------------------------- */

const GIT_COMMIT_MAX_FILES: usize = 512;
const GIT_COMMIT_MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;
const GIT_COMMIT_MAX_MESSAGE_BYTES: usize = 4096;

/// Parse + validate `spec.files` for git.commit: (relative path, sha256 hex)
/// pairs. Shared by execute, authorization, kernel-state refusal, and
/// observe-settle so every phase sees the same file set.
pub fn parse_git_commit_files(params: &Value) -> Result<Vec<(String, Option<String>)>, String> {
    let spec = dispatch_spec(params)?;
    let files = spec
        .get("files")
        .and_then(Value::as_array)
        .ok_or_else(|| "effect.execute git.commit requires spec.files array".to_string())?;
    if files.is_empty() || files.len() > GIT_COMMIT_MAX_FILES {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: effect.execute git.commit files must hold 1..={GIT_COMMIT_MAX_FILES} entries"
        ));
    }
    let mut out = Vec::with_capacity(files.len());
    for (i, f) in files.iter().enumerate() {
        let path = f
            .get("path")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("effect.execute git.commit files[{i}].path must be a non-empty string"))?
            .to_string();
        // Exactly one pin form (ruling **1308**): `sha256` for a present file,
        // or `deleted: true` for a tracked removal — never both, never neither.
        let deleted = f.get("deleted").and_then(Value::as_bool).unwrap_or(false);
        let sha_raw = f.get("sha256").and_then(Value::as_str).filter(|s| !s.is_empty());
        let sha: Option<String> = if deleted {
            if sha_raw.is_some() {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: effect.execute git.commit files[{i}] must not carry both sha256 and deleted"
                ));
            }
            None
        } else {
            let s = sha_raw
                .ok_or_else(|| format!("effect.execute git.commit files[{i}].sha256 must be a non-empty string"))?
                .to_string();
            if s.len() != 64 || !s.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()) {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: effect.execute git.commit files[{i}].sha256 must be lowercase sha256 hex"
                ));
            }
            Some(s)
        };
        let p = Path::new(&path);
        if p.is_absolute() || path.starts_with('\\') {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute git.commit files[{i}].path must be relative: {path}"
            ));
        }
        if path.split(['/', '\\']).any(|seg| seg == "..") {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute git.commit files[{i}].path must not traverse: {path}"
            ));
        }
        if path.split(['/', '\\']).next() == Some(".git") {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute git.commit files[{i}].path must not target .git internals: {path}"
            ));
        }
        out.push((path.replace('\\', "/"), sha));
    }
    Ok(out)
}

fn run_git(root: &Path, index_file: Option<&Path>, args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.args([
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
    ])
        .args(args)
        .current_dir(root)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE");
    if let Some(idx) = index_file {
        cmd.env("GIT_INDEX_FILE", idx);
    }
    let out = cmd.output().map_err(|e| {
        format!("HZ_PRECONDITION_FAILED: effect.execute git.commit requires git on PATH: {e}")
    })?;
    if !out.status.success() {
        let stderr: String = String::from_utf8_lossy(&out.stderr).trim().chars().take(300).collect();
        return Err(format!(
            "HZ_PRECONDITION_FAILED: git {:?} failed: {}",
            args.first().unwrap_or(&""),
            stderr
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

/// Selective commit: stage ONLY the digest-pinned files through a private
/// temp index (the workspace's real index is never touched), commit with a
/// caller message, and settle under the OwnerLog with the HEAD sha.
fn execute_git_commit(
    params: &Value,
    ledger: &mut HermeticEffectLedger,
    effect_id: &str,
) -> Result<Value, String> {
    let sandbox_root = string_param(params, "sandboxRoot")?;
    let root = Path::new(&sandbox_root);
    if !root.join(".git").exists() {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute git.commit sandboxRoot is not a git work tree (no .git)"
                .to_string(),
        );
    }
    let spec = dispatch_spec(params)?;
    let message = spec
        .get("message")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "effect.execute git.commit requires non-empty spec.message".to_string())?
        .to_string();
    if message.len() > GIT_COMMIT_MAX_MESSAGE_BYTES || message.contains('\0') {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute git.commit message too long or contains NUL".to_string(),
        );
    }
    let files = parse_git_commit_files(params)?;
    // Pin every file before any git mutation: containment, no symlink leaf,
    // exact current-content digest.
    let mut rel_paths: Vec<String> = Vec::with_capacity(files.len());
    for (rel, expected_sha) in &files {
        let candidate = candidate_read_path(root, rel);
        if !crate::guard::path_contained_in(root, &candidate) {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute git.commit path must resolve inside sandboxRoot: {rel}"
            ));
        }
        if expected_sha.is_none() {
            // Deletion pin (ruling **1308**): the file must already be gone.
            match std::fs::symlink_metadata(&candidate) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    rel_paths.push(rel.clone());
                    continue;
                }
                _ => {
                    return Err(format!(
                        "HZ_PRECONDITION_FAILED: effect.execute git.commit {rel} is marked deleted but still present"
                    ));
                }
            }
        }
        let expected_sha = expected_sha.as_deref().unwrap_or_default();
        refuse_symlink_leaf_candidate(&candidate, "git.commit")?;
        let resolved = crate::guard::lexical_resolve(&candidate).ok_or_else(|| {
            format!("HZ_PRECONDITION_FAILED: effect.execute git.commit path could not be resolved: {rel}")
        })?;
        let resolved = crate::sandbox_path_verify::recheck_path_in_sandbox(root, &candidate, Some(&resolved))?;
        let meta = std::fs::metadata(&resolved).map_err(|e| {
            format!("HZ_PRECONDITION_FAILED: effect.execute git.commit cannot stat {rel}: {e}")
        })?;
        if !meta.is_file() || meta.len() > GIT_COMMIT_MAX_FILE_BYTES {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute git.commit {rel} is not a regular file within size cap"
            ));
        }
        let bytes = std::fs::read(&resolved).map_err(|e| {
            format!("HZ_PRECONDITION_FAILED: effect.execute git.commit cannot read {rel}: {e}")
        })?;
        if crate::canon::sha256_bytes(&bytes) != expected_sha {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute git.commit {rel} digest mismatch (stale plan)"
            ));
        }
        rel_paths.push(rel.clone());
    }

    // Private temp index seeded from the real one.
    let sanitized_effect: String = effect_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
        .collect();
    let tmp_index = std::env::temp_dir().join(format!(
        "hz-git-index-{}-{}-{}",
        std::process::id(),
        sanitized_effect,
        crate::time::now_millis()
    ));
    let cleanup = |p: &Path| {
        let _ = std::fs::remove_file(p);
        let lock = PathBuf::from(format!("{}.lock", p.to_string_lossy()));
        let _ = std::fs::remove_file(lock);
    };
    let result = (|| -> Result<String, String> {
        let real_index_out = run_git(root, None, &["rev-parse", "--git-path", "index"])?;
        let real_index_rel = real_index_out.trim();
        let real_index = if Path::new(real_index_rel).is_absolute() {
            PathBuf::from(real_index_rel)
        } else {
            root.join(real_index_rel)
        };
        if real_index.exists() {
            std::fs::copy(&real_index, &tmp_index).map_err(|e| {
                format!("HZ_PRECONDITION_FAILED: git.commit cannot seed temp index: {e}")
            })?;
        }
        let mut add_args: Vec<&str> = vec!["add", "--"];
        add_args.extend(rel_paths.iter().map(String::as_str));
        run_git(root, Some(&tmp_index), &add_args)?;
        run_git(
            root,
            Some(&tmp_index),
            &["commit", "--no-verify", "-q", "-m", &message],
        )?;
        let head = run_git(root, None, &["rev-parse", "HEAD"])?;
        Ok(head.trim().to_string())
    })();
    cleanup(&tmp_index);
    let commit_sha = result?;
    // Sync the REAL index for pinned files only (digest re-verified) so the
    // work tree is clean for them; other staged/foreign state is untouched.
    // Best-effort: a sync failure leaves a stale index entry (status noise),
    // never a wrong commit — reported via `indexSynced`.
    let mut index_synced = true;
    for (rel, expected_sha) in &files {
        let candidate = root.join(rel);
        let ok = match expected_sha {
            Some(want) => std::fs::read(&candidate)
                .map(|b| crate::canon::sha256_bytes(&b) == *want)
                .unwrap_or(false),
            None => !candidate.exists(),
        };
        if !ok || run_git(root, None, &["add", "--", rel]).is_err() {
            index_synced = false;
        }
    }
    if commit_sha.len() != 40 || !commit_sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: effect.execute git.commit HEAD is not a commit sha: {commit_sha}"
        ));
    }

    let phases = ledger.record_hermetic(effect_id);
    let verdict = reconcile(
        &phases,
        Some(HERMETIC_OBSERVE_RECEIPT_ID),
        Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
        Some(true),
        None,
        Some(true),
    );
    Ok(json!({
        "verdict": verdict.as_str(),
        "effectId": effect_id,
        "phases": ["allow", "execute", "observe"],
        "postimageObservationStable": true,
        "resultDigestStable": true,
        "contentDigest": commit_sha,
        "resultDigest": commit_sha,
        "commitSha": commit_sha,
        "committedFiles": rel_paths,
        "indexSynced": index_synced,
    }))
}

/// Recovery proof for git.commit: HEAD's tree must contain every pinned file
/// with the exact blob the work tree holds now (git hash-object/ls-tree).
pub fn observe_intended_git_commit_settlement(params: &Value) -> Result<Value, String> {
    let sandbox_root = string_param(params, "sandboxRoot")?;
    let root = Path::new(&sandbox_root);
    let files = parse_git_commit_files(params)?;
    for (rel, expected_sha) in &files {
        let candidate = candidate_read_path(root, rel);
        if !crate::guard::path_contained_in(root, &candidate) {
            return Err(
                "HZ_PRECONDITION_FAILED: observe-settle git.commit path outside sandboxRoot".to_string(),
            );
        }
        if expected_sha.is_none() {
            // Deletion pin (ruling **1308**): absent on disk AND absent from HEAD.
            if candidate.exists() {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: observe-settle git.commit {rel} marked deleted but present"
                ));
            }
            let tree = run_git(root, None, &["ls-tree", "HEAD", "--", rel])?;
            if !tree.trim().is_empty() {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: observe-settle git.commit {rel} still present in HEAD tree"
                ));
            }
            continue;
        }
        let expected_sha = expected_sha.as_deref().unwrap_or_default();
        let bytes = std::fs::read(&candidate).map_err(|e| {
            format!("HZ_PRECONDITION_FAILED: observe-settle git.commit cannot read {rel}: {e}")
        })?;
        if crate::canon::sha256_bytes(&bytes) != expected_sha {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: observe-settle git.commit {rel} digest does not match dispatch intent"
            ));
        }
        let work_blob = run_git(root, None, &["hash-object", "--", rel])?;
        let tree = run_git(root, None, &["ls-tree", "HEAD", "--", rel])?;
        let head_blob = tree
            .split_whitespace()
            .nth(2)
            .ok_or_else(|| format!("HZ_PRECONDITION_FAILED: observe-settle git.commit {rel} absent from HEAD tree"))?;
        if head_blob != work_blob.trim() {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: observe-settle git.commit {rel} HEAD blob differs from pinned content"
            ));
        }
    }
    Ok(json!({
        "verdict": "settled",
        "effectId": params.get("effectId"),
        "phases": ["allow", "execute", "observe"],
        "postimageObservationStable": true,
        "resultDigestStable": true,
    }))
}

/// Reduced OwnerLog multi-file exact write/edit/rename: verify *all* preimages
/// first, then apply writes then renames. Mid-op failure rolls back already-
/// committed paths (rulings 627/630) and returns Err so OwnerLog can record UNKNOWN.
fn execute_fs_batch(
    params: &Value,
    ledger: &mut HermeticEffectLedger,
    effect_id: &str,
) -> Result<Value, String> {
    let sandbox_root = string_param(params, "sandboxRoot")?;
    let root = Path::new(&sandbox_root);
    let ops = parse_fs_batch_write_ops(params)?;
    // All-or-nothing admission: every preimage and containment check runs
    // before the first write so a stale plan cannot partially mutate.
    verify_expected_preimage(params, "fs.batch")?;
    // Same-path fs.edit ops are applied sequentially against staged bytes so
    // multi-hunk Updates compose (ruling 553); disk is read only for the first
    // touch of each path during planning. Renames are planned separately and
    // committed after all write/edit collapses (edit-then-move apply_patch).
    let mut staged: std::collections::HashMap<PathBuf, Vec<u8>> = std::collections::HashMap::new();
    let mut disk_edit_identity: std::collections::HashMap<
        PathBuf,
        crate::sandbox_path_verify::PathIdentity,
    > = std::collections::HashMap::new();
    let mut planned_writes: Vec<(String, PathBuf, Vec<u8>)> = Vec::with_capacity(ops.len());
    let mut planned_renames: Vec<(String, String, PathBuf, PathBuf)> = Vec::new();
    let mut planned_deletes: Vec<(String, PathBuf)> = Vec::new();
    for op in &ops {
        let kind = op.get("kind").and_then(Value::as_str).unwrap_or("");
        if kind.eq_ignore_ascii_case("fs.delete") {
            let raw_path = op
                .get("path")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    "HZ_PRECONDITION_FAILED: effect.execute fs.batch fs.delete requires path"
                        .to_string()
                })?
                .to_string();
            let candidate = candidate_read_path(root, &raw_path);
            if !crate::guard::path_contained_in(root, &candidate) {
                return Err(
                    "HZ_PRECONDITION_FAILED: effect.execute fs.batch delete path must resolve inside sandboxRoot"
                        .to_string(),
                );
            }
            // P0-3/1032: refuse symlink leaf before lexical_resolve follows it.
            if let Ok(meta) = std::fs::symlink_metadata(&candidate) {
                if meta.file_type().is_symlink() {
                    return Err(
                        "HZ_PRECONDITION_FAILED: effect.execute fs.batch fs.delete refuses symlink leaf (O_NOFOLLOW)"
                            .to_string(),
                    );
                }
            }
            let resolved = crate::guard::lexical_resolve(&candidate).ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: effect.execute fs.batch delete path could not be resolved"
                    .to_string()
            })?;
            planned_deletes.push((raw_path, resolved));
            continue;
        }
        if kind.eq_ignore_ascii_case("fs.rename") {
            let raw_from = op
                .get("from")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    "HZ_PRECONDITION_FAILED: effect.execute fs.batch fs.rename requires from"
                        .to_string()
                })?
                .to_string();
            let raw_to = op
                .get("to")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    "HZ_PRECONDITION_FAILED: effect.execute fs.batch fs.rename requires to"
                        .to_string()
                })?
                .to_string();
            let from_candidate = candidate_read_path(root, &raw_from);
            let to_candidate = candidate_read_path(root, &raw_to);
            if !crate::guard::path_contained_in(root, &from_candidate)
                || !crate::guard::path_contained_in(root, &to_candidate)
            {
                return Err(
                    "HZ_PRECONDITION_FAILED: effect.execute fs.batch rename paths must resolve inside sandboxRoot"
                        .to_string(),
                );
            }
            // P0-3/1034: refuse symlink endpoints before lexical_resolve (**1033** parity).
            refuse_symlink_leaf_candidate(&from_candidate, "fs.batch fs.rename source")?;
            refuse_symlink_leaf_candidate(&to_candidate, "fs.batch fs.rename destination")?;
            let from_resolved = crate::guard::lexical_resolve(&from_candidate).ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: effect.execute fs.batch rename from could not be resolved"
                    .to_string()
            })?;
            let to_resolved = crate::guard::lexical_resolve(&to_candidate).ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: effect.execute fs.batch rename to could not be resolved"
                    .to_string()
            })?;
            // Source may be created by an earlier write in this same batch — existence
            // is checked at commit time against disk after writes land.
            planned_renames.push((raw_from, raw_to, from_resolved, to_resolved));
            continue;
        }
        let raw_path = op
            .get("path")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: effect.execute fs.batch op requires path".to_string()
            })?
            .to_string();
        let candidate = candidate_read_path(root, &raw_path);
        if !crate::guard::path_contained_in(root, &candidate) {
            return Err(
                "HZ_PRECONDITION_FAILED: effect.execute fs.batch path must resolve inside sandboxRoot"
                    .to_string(),
            );
        }
        // P0-3/1032: refuse symlink leaf before lexical_resolve follows it.
        if let Ok(meta) = std::fs::symlink_metadata(&candidate) {
            if meta.file_type().is_symlink() {
                return Err(
                    "HZ_PRECONDITION_FAILED: effect.execute fs.batch refuses symlink leaf (O_NOFOLLOW)"
                        .to_string(),
                );
            }
        }
        let resolved = crate::guard::lexical_resolve(&candidate).ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: effect.execute fs.batch path could not be resolved".to_string()
        })?;
        let payload = if kind.eq_ignore_ascii_case("fs.edit") {
            let base = if let Some(bytes) = staged.get(&resolved) {
                String::from_utf8(bytes.clone()).map_err(|e| {
                    format!(
                        "HZ_PRECONDITION_FAILED: effect.execute fs.batch fs.edit staged bytes invalid utf8: {e}"
                    )
                })?
            } else {
                // P0-3/999: same O_NOFOLLOW read + identity pin as standalone fs.edit.
                let (text, identity) =
                    crate::sandbox_path_verify::read_utf8_file_nofollow_in_sandbox(root, &resolved)?;
                disk_edit_identity.insert(resolved.clone(), identity);
                text
            };
            batch_edit_payload_on_content(&base, op)?
        } else {
            // P0-3/1000: pin existing overwrite leaf for fs.write (same as standalone).
            if !disk_edit_identity.contains_key(&resolved) {
                match std::fs::symlink_metadata(&resolved) {
                    Ok(_) => {
                        let identity =
                            crate::sandbox_path_verify::path_identity_nofollow(&resolved)?;
                        disk_edit_identity.insert(resolved.clone(), identity);
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => {
                        return Err(format!(
                            "HZ_PRECONDITION_FAILED: effect.execute fs.batch write path lstat failed: {e}"
                        ));
                    }
                }
            }
            write_payload_from_op(op)?
        };
        staged.insert(resolved.clone(), payload.clone());
        planned_writes.push((raw_path, resolved, payload));
    }
    // Collapse same-path planned writes: only the final staged payload per path
    // is committed (earlier same-path edit postimages are intermediate).
    let mut final_by_path: std::collections::HashMap<PathBuf, (String, Vec<u8>)> =
        std::collections::HashMap::new();
    let mut order: Vec<PathBuf> = Vec::new();
    for (raw, resolved, payload) in planned_writes {
        if !final_by_path.contains_key(&resolved) {
            order.push(resolved.clone());
        }
        final_by_path.insert(resolved, (raw, payload));
    }
    let planned_writes: Vec<(String, PathBuf, Vec<u8>)> = order
        .into_iter()
        .filter_map(|p| {
            final_by_path
                .remove(&p)
                .map(|(raw, payload)| (raw, p, payload))
        })
        .collect();

    // Snapshot preimages for rollback if a later commit fails (H EffectHost /
    // ruling 627). `None` means the path did not exist before this batch.
    let mut write_rollbacks: Vec<(PathBuf, Option<Vec<u8>>)> =
        Vec::with_capacity(planned_writes.len());
    for (_raw, resolved, _) in &planned_writes {
        // P0-3/1032: O_NOFOLLOW preimage (Path::is_file follows symlinks).
        let prior = match fs::symlink_metadata(resolved) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: effect.execute fs.batch refuses symlink target (O_NOFOLLOW): {}",
                    resolved.display()
                ));
            }
            Ok(meta) if meta.is_file() => Some(fs::read(resolved).map_err(|e| {
                format!(
                    "HZ_PRECONDITION_FAILED: effect.execute fs.batch could not snapshot {}: {e}",
                    resolved.display()
                )
            })?),
            Ok(_) => {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: effect.execute fs.batch target is not a regular file: {}",
                    resolved.display()
                ));
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: effect.execute fs.batch could not lstat {}: {e}",
                    resolved.display()
                ));
            }
        };
        write_rollbacks.push((resolved.clone(), prior));
    }

    let restore_writes = |committed: usize, rollbacks: &[(PathBuf, Option<Vec<u8>>)]| {
        for i in (0..committed).rev() {
            let (path, prior) = &rollbacks[i];
            let _ = match prior {
                Some(bytes) => {
                    crate::sandbox_atomic_write::write_bytes_atomic_in_sandbox(root, path, bytes)
                }
                None => fs::remove_file(path).map_err(|err| err.to_string()),
            };
        }
    };

    let mut writes_committed: usize = 0;
    for (_raw, resolved, payload) in &planned_writes {
        // P0-3/1030: pin existing parent across batch write/edit commit (**1029** parity).
        if let Err(e) = (|| -> Result<(), String> {
            if let Some(parent) = resolved.parent() {
                if let Ok(meta) = std::fs::symlink_metadata(parent) {
                    if meta.is_dir() && !meta.file_type().is_symlink() {
                        let parent_identity =
                            crate::sandbox_path_verify::dir_identity_nofollow(parent)?;
                        let leaf_pin = disk_edit_identity.get(resolved).copied();
                        if let Some(identity) = leaf_pin {
                            crate::sandbox_path_verify::assert_path_identity_unchanged(
                                resolved, identity,
                            )?;
                        }
                        crate::sandbox_path_verify::assert_dir_identity_unchanged(
                            parent,
                            parent_identity,
                        )?;
                        // P0-3/1065: batch write passes leaf/parent pins into the writer.
                        crate::sandbox_atomic_write::write_bytes_atomic_in_sandbox_with_pins(
                            root,
                            resolved,
                            payload,
                            leaf_pin,
                            Some(parent_identity),
                        )?;
                        return Ok(());
                    }
                }
            }
            let leaf_pin = disk_edit_identity.get(resolved).copied();
            if let Some(identity) = leaf_pin {
                crate::sandbox_path_verify::assert_path_identity_unchanged(resolved, identity)?;
            }
            crate::sandbox_atomic_write::write_bytes_atomic_in_sandbox_with_pins(
                root,
                resolved,
                payload,
                leaf_pin,
                None,
            )?;
            Ok(())
        })() {
            restore_writes(writes_committed, &write_rollbacks);
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute fs.batch aborted after {writes_committed} write commit(s); rolled back: {e}"
            ));
        }
        writes_committed += 1;
    }

    let undo_renames = |committed: usize| {
        for i in (0..committed).rev() {
            let (_rf, _rt, from, to) = &planned_renames[i];
            let _ = crate::sandbox_atomic_write::rename_file_in_sandbox(root, to, from);
        }
    };

    let mut renames_committed: usize = 0;
    for (_raw_from, _raw_to, from_resolved, to_resolved) in &planned_renames {
        // P0-3/1006+1008: pin source + destination parent/leaf before each batch rename.
        if let Err(e) = (|| -> Result<(), String> {
            let identity = crate::sandbox_path_verify::path_identity_nofollow(from_resolved)?;
            let (dest_parent_identity, dest_leaf_identity) =
                crate::sandbox_path_verify::pin_rename_destination_endpoints(to_resolved)?;
            crate::sandbox_path_verify::assert_path_identity_unchanged(from_resolved, identity)?;
            crate::sandbox_path_verify::assert_rename_destination_endpoints_unchanged(
                to_resolved,
                dest_parent_identity,
                dest_leaf_identity,
            )?;
            // P0-3/1067: batch rename passes source/dest pins into the renamer.
            crate::sandbox_atomic_write::rename_file_in_sandbox_with_pins(
                root,
                from_resolved,
                to_resolved,
                Some(identity),
                Some(dest_parent_identity),
                dest_leaf_identity,
            )
        })() {
            undo_renames(renames_committed);
            restore_writes(writes_committed, &write_rollbacks);
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute fs.batch aborted after {renames_committed} rename(s); rolled back: {e}"
            ));
        }
        renames_committed += 1;
    }

    // Snapshot delete targets after writes/renames so rollback can restore bytes.
    let mut delete_rollbacks: Vec<(PathBuf, Vec<u8>)> = Vec::with_capacity(planned_deletes.len());
    for (_raw, resolved) in &planned_deletes {
        // P0-3/1032: O_NOFOLLOW delete preimage (Path::is_file follows).
        let meta = match fs::symlink_metadata(resolved) {
            Ok(m) => m,
            Err(e) => {
                undo_renames(renames_committed);
                restore_writes(writes_committed, &write_rollbacks);
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: effect.execute fs.batch fs.delete lstat failed for {}: {e}",
                    resolved.display()
                ));
            }
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            undo_renames(renames_committed);
            restore_writes(writes_committed, &write_rollbacks);
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute fs.batch fs.delete requires an existing regular file (O_NOFOLLOW): {}",
                resolved.display()
            ));
        }
        let prior = fs::read(resolved).map_err(|e| {
            format!(
                "HZ_PRECONDITION_FAILED: effect.execute fs.batch could not snapshot delete {}: {e}",
                resolved.display()
            )
        })?;
        delete_rollbacks.push((resolved.clone(), prior));
    }

    for (deletes_committed, (_raw, resolved)) in planned_deletes.iter().enumerate() {
        // P0-3/1020/1030: pin leaf + parent before each batch delete commit (**1028** parity).
        if let Err(e) = (|| -> Result<(), String> {
            let parent = resolved.parent().ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: effect.execute fs.batch delete has no parent".to_string()
            })?;
            let parent_identity = crate::sandbox_path_verify::dir_identity_nofollow(parent)?;
            let identity = crate::sandbox_path_verify::path_identity_nofollow(resolved)?;
            crate::sandbox_path_verify::assert_path_identity_unchanged(resolved, identity)?;
            crate::sandbox_path_verify::assert_dir_identity_unchanged(parent, parent_identity)?;
            // P0-3/1066: batch delete passes leaf/parent pins into the deleter.
            crate::sandbox_atomic_write::delete_file_in_sandbox_with_pins(
                root,
                resolved,
                Some(identity),
                Some(parent_identity),
            )
        })() {
            for i in (0..deletes_committed).rev() {
                let (path, bytes) = &delete_rollbacks[i];
                let _ =
                    crate::sandbox_atomic_write::write_bytes_atomic_in_sandbox(root, path, bytes);
            }
            undo_renames(renames_committed);
            restore_writes(writes_committed, &write_rollbacks);
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute fs.batch aborted after {deletes_committed} delete(s); rolled back: {e}"
            ));
        }
    }

    let phases = ledger.record_hermetic(effect_id);
    let batch_op_count = planned_writes.len() + planned_renames.len() + planned_deletes.len();
    let mut write_paths = Vec::with_capacity(batch_op_count);
    let mut content_digests = Vec::with_capacity(batch_op_count);
    let mut rel_paths = Vec::with_capacity(batch_op_count);
    let mut all_stable = true;
    for (raw_path, resolved, _) in &planned_writes {
        // If this path was later renamed in the same batch, observe the destination.
        let observe_path = planned_renames
            .iter()
            .find(|(_, _, from, _)| from == resolved)
            .map(|(_, _, _, to)| to.as_path())
            .unwrap_or(resolved.as_path());
        let obs = crate::receipt_postimage::observe_file_postimage(observe_path);
        if !obs.observation_stable {
            all_stable = false;
        }
        write_paths.push(json!(observe_path.to_string_lossy()));
        rel_paths.push(raw_path.clone());
        if obs.observation_stable {
            if let Some(d) = obs.digest {
                content_digests.push(json!(d));
            } else {
                all_stable = false;
                content_digests.push(Value::Null);
            }
        } else {
            content_digests.push(Value::Null);
        }
    }
    for (raw_from, raw_to, from_resolved, to_resolved) in &planned_renames {
        // Skip rename observe when the source was also a write in this batch
        // (already observed at destination above).
        if planned_writes
            .iter()
            .any(|(_, resolved, _)| resolved == from_resolved)
        {
            rel_paths.push(format!("{raw_from}→{raw_to}"));
            continue;
        }
        let obs = crate::receipt_postimage::observe_file_postimage(to_resolved);
        if !obs.observation_stable {
            all_stable = false;
        }
        write_paths.push(json!(to_resolved.to_string_lossy()));
        rel_paths.push(format!("{raw_from}→{raw_to}"));
        if obs.observation_stable {
            if let Some(d) = obs.digest {
                content_digests.push(json!(d));
            } else {
                all_stable = false;
                content_digests.push(Value::Null);
            }
        } else {
            content_digests.push(Value::Null);
        }
    }
    for (raw_path, resolved) in &planned_deletes {
        // Settled delete = path absent after commit.
        if resolved.exists() {
            all_stable = false;
        }
        write_paths.push(json!(resolved.to_string_lossy()));
        rel_paths.push(format!("delete:{raw_path}"));
        content_digests.push(Value::Null);
    }
    let paths_joined = rel_paths.join(", ");
    let last_digest = content_digests
        .iter()
        .rev()
        .find_map(|v| v.as_str())
        .map(str::to_string);
    let result_obs = crate::effect_evidence::observe_kernel_apply_patch_multi_op_result_digest(
        batch_op_count,
        &paths_joined,
        last_digest.as_deref(),
    );
    let result_digest_stable = all_stable && result_obs.observation_stable;
    let verdict = reconcile(
        &phases,
        Some(HERMETIC_OBSERVE_RECEIPT_ID),
        Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
        Some(result_digest_stable),
        None,
        Some(all_stable),
    );
    let mut out = json!({
        "verdict": verdict.as_str(),
        "effectId": effect_id,
        "phases": ["allow", "execute", "observe"],
        "postimageObservationStable": all_stable,
        "resultDigestStable": result_digest_stable,
        "batchOpCount": batch_op_count,
        "writePaths": write_paths,
        "contentDigests": content_digests,
        "renameCount": planned_renames.len(),
        "deleteCount": planned_deletes.len(),
    });
    if let Some(d) = last_digest {
        out["contentDigest"] = json!(d);
        if let Some(first) = write_paths.first() {
            out["writePath"] = first.clone();
        } else if let Some((_, _, _, to)) = planned_renames.first() {
            out["writePath"] = json!(to.to_string_lossy());
        }
    }
    if let Some(d) = result_obs.digest {
        out["resultDigest"] = json!(d);
    }
    Ok(out)
}

/// Independent disk observe for recovery when execution finished but OwnerLog
/// settlement did not persist (ruling **714** partial). Never writes bytes.
pub fn observe_intended_fs_write_settlement(params: &Value) -> Result<Value, String> {
    verify_expected_preimage(params, "fs.write")?;
    let sandbox_root = string_param(params, "sandboxRoot")?;
    let raw_path = write_path_from_spec(params)?;
    let payload = write_payload_from_spec(params)?;
    let root = Path::new(&sandbox_root);
    let candidate = candidate_read_path(root, &raw_path);
    if !crate::guard::path_contained_in(root, &candidate) {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute fs.write path must resolve inside sandboxRoot"
                .to_string(),
        );
    }
    let resolved = crate::guard::lexical_resolve(&candidate).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: effect.execute fs.write path could not be resolved".to_string()
    })?;
    let resolved =
        crate::sandbox_path_verify::recheck_path_in_sandbox(root, &candidate, Some(&resolved))?;
    let obs = crate::receipt_postimage::observe_file_postimage(&resolved);
    if !obs.observation_stable {
        return Err(
            "HZ_PRECONDITION_FAILED: observe-settle fs.write postimage observation unstable".into(),
        );
    }
    let observed_digest = obs.digest.as_deref().ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: observe-settle fs.write missing observed digest".to_string()
    })?;
    let expected_digest = crate::canon::sha256_bytes(&payload);
    if observed_digest != expected_digest {
        return Err(
            "HZ_PRECONDITION_FAILED: observe-settle fs.write digest does not match dispatch intent"
                .into(),
        );
    }
    let result_obs = crate::effect_evidence::observe_kernel_fs_mutation_result_digest(
        crate::effect_evidence::FsMutationResultKind::Write,
        &raw_path,
        Some(observed_digest),
        None,
    );
    if !result_obs.observation_stable {
        return Err(
            "HZ_PRECONDITION_FAILED: observe-settle fs.write result digest unstable".into(),
        );
    }
    let mut out = json!({
        "verdict": "settled",
        "effectId": params.get("effectId"),
        "phases": ["allow", "execute", "observe"],
        "postimageObservationStable": true,
        "writePath": resolved.to_string_lossy(),
        "contentDigest": observed_digest,
        "resultDigestStable": true,
    });
    if let Some(d) = result_obs.digest {
        out["resultDigest"] = json!(d);
    }
    Ok(out)
}

/// Apply the same kernel `fs.edit` string replacement as execute, without writing.
fn intended_kernel_fs_edit_post_bytes(
    content: &str,
    old: &str,
    new: &str,
) -> Result<Vec<u8>, String> {
    let edit_span = crate::effect_host_edit_repair::resolve_kernel_fs_edit_old_string(content, old)
        .map_err(|reason| match reason {
            crate::effect_host_edit_repair::EditResolveFail::Ambiguous => {
                "HZ_PRECONDITION_FAILED: observe-settle fs.edit oldString must match exactly once"
                    .to_string()
            }
            crate::effect_host_edit_repair::EditResolveFail::NotFound => {
                "HZ_PRECONDITION_FAILED: observe-settle fs.edit oldString not found in file"
                    .to_string()
            }
        })?;
    let replacement =
        crate::effect_host_edit_repair::render_fs_edit_replacement(new, &edit_span, content);
    Ok(format!(
        "{}{}{}",
        &content[..edit_span.start],
        replacement,
        &content[edit_span.end..]
    )
    .into_bytes())
}

/// Hard bounds on `unique_preimage_forward_replay` to prevent O(N^3) CPU/RAM
/// DoS under `OwnerLock` when recovering large files.
const MAX_PREIMAGE_REPLAY_POST_BYTES: usize = 16 * 1024;
const MAX_PREIMAGE_REPLAY_SPAN_SLACK: usize = 256;
const MAX_PREIMAGE_REPLAY_CANDIDATES: usize = 50_000;

/// When execution already replaced `oldString`, reconstruct the unique preimage
/// whose single forward edit yields `post` (fails on ambiguity or budget overflow).
fn unique_preimage_forward_replay(post: &str, old: &str, new: &str) -> Result<String, String> {
    if post.len() > MAX_PREIMAGE_REPLAY_POST_BYTES {
        return Err(
            "HZ_PRECONDITION_FAILED: observe-settle fs.edit file exceeds preimage replay byte limit"
                .into(),
        );
    }
    let post_bytes = post.as_bytes();
    // Replacement span after line-ending/indentation repair stays near `new.len()`.
    let max_span = new
        .len()
        .saturating_mul(2)
        .saturating_add(MAX_PREIMAGE_REPLAY_SPAN_SLACK);
    let mut preimage: Option<String> = None;
    let mut checked: usize = 0;
    for i in 0..=post.len() {
        if !post.is_char_boundary(i) {
            continue;
        }
        let j_limit = i.saturating_add(max_span).min(post.len());
        for j in i..=j_limit {
            if !post.is_char_boundary(j) {
                continue;
            }
            checked += 1;
            if checked > MAX_PREIMAGE_REPLAY_CANDIDATES {
                return Err(
                    "HZ_PRECONDITION_FAILED: observe-settle fs.edit preimage replay candidate limit exceeded"
                        .into(),
                );
            }
            let candidate = format!("{}{}{}", &post[..i], old, &post[j..]);
            let applied = match intended_kernel_fs_edit_post_bytes(&candidate, old, new) {
                Ok(bytes) => bytes,
                Err(_) => continue,
            };
            if applied != post_bytes {
                continue;
            }
            if preimage.is_some() {
                return Err(
                    "HZ_PRECONDITION_FAILED: observe-settle fs.edit intent ambiguous".into(),
                );
            }
            preimage = Some(candidate);
        }
    }
    preimage.ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: observe-settle fs.edit digest does not match dispatch intent"
            .into()
    })
}

/// Independent disk observe for recovery when `fs.edit` finished but OwnerLog
/// settlement did not persist (ruling **722** partial). Never writes bytes.
pub fn observe_intended_fs_edit_settlement(params: &Value) -> Result<Value, String> {
    let sandbox_root = string_param(params, "sandboxRoot")?;
    let raw_path = edit_path_from_spec(params)?;
    let spec = dispatch_spec(params)?;
    let (old, new) = edit_old_new_from_spec(spec)?;
    let root = Path::new(&sandbox_root);
    let candidate = candidate_read_path(root, &raw_path);
    if !crate::guard::path_contained_in(root, &candidate) {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute fs.edit path must resolve inside sandboxRoot"
                .to_string(),
        );
    }
    let resolved = crate::guard::lexical_resolve(&candidate).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: effect.execute fs.edit path could not be resolved".to_string()
    })?;
    if !resolved.is_file() {
        return Err(
            "HZ_PRECONDITION_FAILED: observe-settle fs.edit requires an existing file".to_string(),
        );
    }
    let resolved =
        crate::sandbox_path_verify::recheck_path_in_sandbox(root, &candidate, Some(&resolved))?;
    let obs = crate::receipt_postimage::observe_file_postimage(&resolved);
    if !obs.observation_stable {
        return Err(
            "HZ_PRECONDITION_FAILED: observe-settle fs.edit postimage observation unstable".into(),
        );
    }
    let observed_digest = obs.digest.as_deref().ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: observe-settle fs.edit missing observed digest".to_string()
    })?;
    let content = fs::read_to_string(&resolved)
        .map_err(|e| format!("HZ_PRECONDITION_FAILED: observe-settle fs.edit failed: {e}"))?;
    let (expected_bytes, preimage_for_pin) =
        match intended_kernel_fs_edit_post_bytes(&content, &old, &new) {
            Ok(bytes) => (bytes, content.clone()),
            Err(_) => {
                let preimage = unique_preimage_forward_replay(&content, &old, &new)?;
                (content.as_bytes().to_vec(), preimage)
            }
        };
    let expected_digest = crate::canon::sha256_bytes(&expected_bytes);
    if observed_digest != expected_digest {
        return Err(
            "HZ_PRECONDITION_FAILED: observe-settle fs.edit digest does not match dispatch intent"
                .into(),
        );
    }
    if let Some(expected_preimage) = spec.get("expectedPreimageDigest").and_then(Value::as_str) {
        let pin_digest = crate::canon::sha256_bytes(preimage_for_pin.as_bytes());
        if pin_digest != expected_preimage {
            return Err(
                "HZ_PRECONDITION_FAILED: observe-settle fs.edit preimage pin does not match replay"
                    .into(),
            );
        }
    }
    let result_obs = crate::effect_evidence::observe_kernel_fs_mutation_result_digest(
        crate::effect_evidence::FsMutationResultKind::Edit,
        &raw_path,
        Some(observed_digest),
        None,
    );
    if !result_obs.observation_stable {
        return Err("HZ_PRECONDITION_FAILED: observe-settle fs.edit result digest unstable".into());
    }
    let mut out = json!({
        "verdict": "settled",
        "effectId": params.get("effectId"),
        "phases": ["allow", "execute", "observe"],
        "postimageObservationStable": true,
        "editPath": resolved.to_string_lossy(),
        "contentDigest": observed_digest,
        "resultDigestStable": true,
    });
    if let Some(d) = result_obs.digest {
        out["resultDigest"] = json!(d);
    }
    Ok(out)
}

/// Independent disk observe for recovery when `fs.delete` finished but OwnerLog
/// settlement did not persist (ruling **733** partial). Never deletes bytes.
pub fn observe_intended_fs_delete_settlement(params: &Value) -> Result<Value, String> {
    verify_expected_preimage(params, "fs.delete")?;
    let sandbox_root = string_param(params, "sandboxRoot")?;
    let raw_path = read_path_from_spec(params)?;
    let root = Path::new(&sandbox_root);
    let candidate = candidate_read_path(root, &raw_path);
    if !crate::guard::path_contained_in(root, &candidate) {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute fs.delete path must resolve inside sandboxRoot"
                .to_string(),
        );
    }
    let resolved = crate::guard::lexical_resolve(&candidate).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: effect.execute fs.delete path could not be resolved".to_string()
    })?;
    let resolved =
        crate::sandbox_path_verify::recheck_path_in_sandbox(root, &candidate, Some(&resolved))?;
    let observation_stable = file_missing_stable(&resolved) && file_missing_stable(&resolved);
    if !observation_stable {
        return Err(
            "HZ_PRECONDITION_FAILED: observe-settle fs.delete path not stably absent".into(),
        );
    }
    let result_obs = crate::effect_evidence::observe_kernel_fs_mutation_result_digest(
        crate::effect_evidence::FsMutationResultKind::Delete,
        &raw_path,
        Some(EMPTY_SHA256_HEX),
        None,
    );
    if !result_obs.observation_stable {
        return Err(
            "HZ_PRECONDITION_FAILED: observe-settle fs.delete result digest unstable".into(),
        );
    }
    let mut out = json!({
        "verdict": "settled",
        "effectId": params.get("effectId"),
        "phases": ["allow", "execute", "observe"],
        "postimageObservationStable": true,
        "deletePath": resolved.to_string_lossy(),
        "contentDigest": EMPTY_SHA256_HEX,
        "resultDigestStable": true,
    });
    if let Some(d) = result_obs.digest {
        out["resultDigest"] = json!(d);
    }
    Ok(out)
}

/// Independent disk observe for recovery when `fs.rename` finished but OwnerLog
/// settlement did not persist (P0-3 residual, docs/28 §14). Proves the source
/// is stably absent and the destination digest matches the caller-pinned
/// `expectedPreimageDigest`. Never moves or writes bytes during recovery.
pub fn observe_intended_fs_rename_settlement(params: &Value) -> Result<Value, String> {
    let sandbox_root = string_param(params, "sandboxRoot")?;
    let (raw_from, raw_to) = rename_paths_from_spec(params)?;
    let expected_preimage = dispatch_spec(params)?
        .get("expectedPreimageDigest")
        .and_then(Value::as_str)
        .filter(|digest| {
            digest.len() == 64
                && digest
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
        .ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: observe-settle fs.rename requires a lowercase SHA-256 expectedPreimageDigest".to_string()
        })?;
    let root = Path::new(&sandbox_root);
    let from_candidate = candidate_read_path(root, &raw_from);
    let to_candidate = candidate_read_path(root, &raw_to);
    if !crate::guard::path_contained_in(root, &from_candidate) {
        return Err("HZ_PRECONDITION_FAILED: observe-settle fs.rename source must resolve inside sandboxRoot".to_string());
    }
    if !crate::guard::path_contained_in(root, &to_candidate) {
        return Err("HZ_PRECONDITION_FAILED: observe-settle fs.rename destination must resolve inside sandboxRoot".to_string());
    }
    let from_resolved = crate::guard::lexical_resolve(&from_candidate).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: observe-settle fs.rename source could not be resolved".to_string()
    })?;
    let to_resolved = crate::guard::lexical_resolve(&to_candidate).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: observe-settle fs.rename destination could not be resolved"
            .to_string()
    })?;
    let from_resolved = crate::sandbox_path_verify::recheck_path_in_sandbox(
        root,
        &from_candidate,
        Some(&from_resolved),
    )?;
    let to_resolved = crate::sandbox_path_verify::recheck_path_in_sandbox(
        root,
        &to_candidate,
        Some(&to_resolved),
    )?;
    if !file_missing_stable(&from_resolved) || !file_missing_stable(&from_resolved) {
        return Err(
            "HZ_PRECONDITION_FAILED: observe-settle fs.rename source is not stably absent".into(),
        );
    }
    let obs = crate::receipt_postimage::observe_file_postimage(&to_resolved);
    if !obs.observation_stable {
        return Err(
            "HZ_PRECONDITION_FAILED: observe-settle fs.rename destination postimage unstable"
                .into(),
        );
    }
    let digest = obs.digest.as_deref().ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: observe-settle fs.rename destination missing observed digest"
            .to_string()
    })?;
    if digest != expected_preimage {
        return Err(
            "HZ_PRECONDITION_FAILED: observe-settle fs.rename destination bytes do not match source preimage".into(),
        );
    }
    let result_obs = crate::effect_evidence::observe_kernel_fs_mutation_result_digest(
        crate::effect_evidence::FsMutationResultKind::Rename,
        &raw_to,
        Some(digest),
        Some(&raw_from),
    );
    if !result_obs.observation_stable {
        return Err(
            "HZ_PRECONDITION_FAILED: observe-settle fs.rename result digest unstable".into(),
        );
    }
    let mut out = json!({
        "verdict": "settled",
        "effectId": params.get("effectId"),
        "phases": ["allow", "execute", "observe"],
        "postimageObservationStable": true,
        "renameFromPath": from_resolved.to_string_lossy(),
        "renameToPath": to_resolved.to_string_lossy(),
        "contentDigest": digest,
        "resultDigestStable": true,
    });
    if let Some(d) = result_obs.digest {
        out["resultDigest"] = json!(d);
    }
    Ok(out)
}

/// Independent disk observe for recovery when a reduced `fs.batch` finished but
/// OwnerLog settlement did not persist (P0-3 residual). Every op is replayed
/// through the single-effect observer with its preimage pin stripped (the
/// preimage no longer exists after execution). Op targets must be distinct:
/// sequential same-path postimages are not independently reconstructible yet.
pub fn observe_intended_fs_batch_settlement(params: &Value) -> Result<Value, String> {
    fn fs_batch_path_key(path: &str) -> String {
        #[cfg(windows)]
        {
            path.to_ascii_lowercase()
        }
        #[cfg(not(windows))]
        {
            path.to_string()
        }
    }

    let sandbox_root = string_param(params, "sandboxRoot")?;
    let ops = parse_fs_batch_write_ops(params)?;
    let mut targets: std::collections::BTreeMap<
        String,
        (usize, std::collections::BTreeSet<String>),
    > = std::collections::BTreeMap::new();
    let mut last_kind: std::collections::BTreeMap<String, String> =
        std::collections::BTreeMap::new();
    // Final rename destination per SOURCE path (raw spelling — case-sensitive FS).
    let mut final_rename_to: std::collections::BTreeMap<String, String> =
        std::collections::BTreeMap::new();
    for op in &ops {
        let kind = op
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        if kind == "fs.rename" {
            if let (Some(from), Some(to)) = (
                op.get("from")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty()),
                op.get("to")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty()),
            ) {
                final_rename_to.insert(fs_batch_path_key(from), to.to_string());
            }
        }
        let keys: &[&str] = if kind == "fs.rename" {
            &["from", "to"]
        } else {
            &["path"]
        };
        for key in keys {
            let target = op
                .get(*key)
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    format!("HZ_PRECONDITION_FAILED: fs.batch observe op requires {key}")
                })?;
            let path_key = fs_batch_path_key(target);
            let entry = targets
                .entry(path_key.clone())
                .or_insert((0, std::collections::BTreeSet::new()));
            entry.0 += 1;
            entry.1.insert(kind.clone());
            last_kind.insert(path_key, kind.clone());
        }
    }
    // Repeated same-path ops are independently observable when the *final*
    // state can be proven: last write bytes, last edit settle, delete absence,
    // or write→rename destination bytes. Ruling 997 adds write→edit / edit→edit.
    let sequential_writes: std::collections::BTreeSet<String> = targets
        .iter()
        .filter(|(path, (count, kinds))| {
            if *count <= 1 {
                return false;
            }
            let last = last_kind.get(*path).map(String::as_str).unwrap_or("");
            (kinds.len() == 1 && kinds.contains("fs.write"))
                || (kinds.len() == 1 && kinds.contains("fs.edit") && last == "fs.edit")
                || (kinds.len() == 2
                    && kinds.contains("fs.write")
                    && kinds.contains("fs.edit")
                    && last == "fs.edit")
                || (kinds.len() == 2
                    && kinds.contains("fs.write")
                    && kinds.contains("fs.delete")
                    && last == "fs.delete")
                || (kinds.len() == 2
                    && kinds.contains("fs.edit")
                    && kinds.contains("fs.delete")
                    && last == "fs.delete")
                // Same-path write→rename: the rename observer proves both
                // endpoints and the final block binds the last write bytes to
                // the destination. Gated on the path being a rename SOURCE, so
                // a rename destination that was also written stays refused.
                || (kinds.len() == 2
                    && kinds.contains("fs.write")
                    && kinds.contains("fs.rename")
                    && last == "fs.rename"
                    && final_rename_to.contains_key(*path))
        })
        .map(|(path, _)| path.clone())
        .collect();
    for (target, (count, kinds)) in &targets {
        if *count > 1 && !sequential_writes.contains(target) {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: observe-settle fs.batch has duplicate target path {target:?} with kinds {kinds:?}; only exact write/edit sequences are independently observable"
            ));
        }
    }
    // Last payload for each same-path write sequence, kept with its original
    // spelling so case-sensitive filesystems resolve the right path.
    let mut last_sequential_write: std::collections::BTreeMap<String, (String, Vec<u8>)> =
        std::collections::BTreeMap::new();
    let mut last_sequential_edit: std::collections::BTreeMap<String, Value> =
        std::collections::BTreeMap::new();
    for op in &ops {
        let kind = op
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        let raw_path = op.get("path").and_then(Value::as_str).unwrap_or("");
        let path_key = fs_batch_path_key(raw_path);
        if !sequential_writes.contains(&path_key) {
            continue;
        }
        if last_kind.get(&path_key).map(String::as_str) == Some("fs.delete") {
            continue;
        }
        if kind == "fs.write" {
            if last_kind.get(&path_key).map(String::as_str) == Some("fs.edit") {
                // Intermediate write before a final edit — discard; edit settles.
                continue;
            }
            let mut spec = (*op).clone();
            spec.remove("kind");
            spec.remove("expectedPreimageDigest");
            let op_params = json!({
                "effectId": params.get("effectId"),
                "sandboxRoot": sandbox_root,
                "dispatch": { "kind": "fs.write", "spec": spec }
            });
            last_sequential_write.insert(
                path_key.clone(),
                (raw_path.to_string(), write_payload_from_spec(&op_params)?),
            );
            last_sequential_edit.remove(&path_key);
        } else if kind == "fs.edit" {
            let mut spec = (*op).clone();
            spec.remove("kind");
            spec.remove("expectedPreimageDigest");
            let op_params = json!({
                "effectId": params.get("effectId"),
                "sandboxRoot": sandbox_root,
                "dispatch": { "kind": "fs.edit", "spec": spec }
            });
            last_sequential_edit.insert(path_key.clone(), op_params);
            last_sequential_write.remove(&path_key);
        }
    }

    let mut content_digests = Vec::new();
    let mut result_digests = Vec::new();
    // Aligned with content_digests (settled_file_evidence zips writePaths
    // with contentDigests; the execute path emits both — observe must too).
    let mut write_paths: Vec<Value> = Vec::new();
    for (index, op) in ops.iter().enumerate() {
        let kind = op
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        // Intermediate writes/edits in a same-path sequence have no independent
        // postimage; the group check below proves the final bytes instead.
        if kind == "fs.write" || kind == "fs.edit" {
            let raw = op.get("path").and_then(Value::as_str).unwrap_or("");
            if sequential_writes.contains(&fs_batch_path_key(raw)) {
                continue;
            }
        }
        if kind == "fs.rename" {
            let source = op.get("from").and_then(Value::as_str).unwrap_or("");
            if sequential_writes.contains(&fs_batch_path_key(source)) {
                // The final sequence check below binds the destination to the
                // last write payload, so the original preimage pin is inapplicable.
                continue;
            }
        }
        let mut spec = (*op).clone();
        spec.remove("kind");
        if kind != "fs.rename" {
            spec.remove("expectedPreimageDigest");
        }
        let op_params = json!({
            "effectId": params.get("effectId"),
            "sandboxRoot": sandbox_root,
            "dispatch": { "kind": kind, "spec": spec }
        });
        let observed = match kind.as_str() {
            "fs.write" => observe_intended_fs_write_settlement(&op_params)?,
            "fs.edit" => observe_intended_fs_edit_settlement(&op_params)?,
            "fs.delete" => observe_intended_fs_delete_settlement(&op_params)?,
            "fs.rename" => observe_intended_fs_rename_settlement(&op_params)?,
            _ => return Err(format!("HZ_PRECONDITION_FAILED: fs.batch observe refused unknown op kind {kind:?} at ops[{index}]")),
        };
        if observed.get("verdict").and_then(Value::as_str) != Some("settled")
            || observed.get("resultDigestStable").and_then(Value::as_bool) != Some(true)
        {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: observe-settle fs.batch ops[{index}] ({kind}) is not independently settled"
            ));
        }
        content_digests.push(
            observed
                .get("contentDigest")
                .cloned()
                .unwrap_or(Value::Null),
        );
        result_digests.push(observed.get("resultDigest").cloned().unwrap_or(Value::Null));
        let path_field = match kind.as_str() {
            "fs.edit" => "editPath",
            "fs.delete" => "deletePath",
            "fs.rename" => "renameToPath",
            _ => "writePath",
        };
        write_paths.push(
            observed
                .get(path_field)
                .cloned()
                .unwrap_or(Value::Null),
        );
    }
    let root = Path::new(&sandbox_root);
    for edit_params in last_sequential_edit.values() {
        let observed = observe_intended_fs_edit_settlement(edit_params)?;
        if observed.get("verdict").and_then(Value::as_str) != Some("settled")
            || observed.get("resultDigestStable").and_then(Value::as_bool) != Some(true)
        {
            return Err(
                "HZ_PRECONDITION_FAILED: observe-settle fs.batch sequence final edit is not independently settled"
                    .into(),
            );
        }
        content_digests.push(
            observed
                .get("contentDigest")
                .cloned()
                .unwrap_or(Value::Null),
        );
        result_digests.push(observed.get("resultDigest").cloned().unwrap_or(Value::Null));
        write_paths.push(
            observed
                .get("editPath")
                .cloned()
                .unwrap_or(Value::Null),
        );
    }
    for (_lower, (raw_path, payload)) in &last_sequential_write {
        let candidate = candidate_read_path(root, raw_path);
        if !crate::guard::path_contained_in(root, &candidate) {
            return Err(
                "HZ_PRECONDITION_FAILED: observe-settle fs.batch sequence path escapes sandboxRoot"
                    .into(),
            );
        }
        let resolved = crate::guard::lexical_resolve(&candidate).ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: observe-settle fs.batch sequence path could not be resolved".to_string()
        })?;
        let resolved =
            crate::sandbox_path_verify::recheck_path_in_sandbox(root, &candidate, Some(&resolved))?;
        if last_kind.get(_lower).map(String::as_str) == Some("fs.rename") {
            // Rename source must be stably absent (two independent probes).
            if !file_missing_stable(&resolved) || !file_missing_stable(&resolved) {
                return Err("HZ_PRECONDITION_FAILED: observe-settle fs.batch sequence rename source not stably absent".into());
            }
            // The last write's bytes must be present at the RENAME DESTINATION,
            // verified through the same containment + recheck chain.
            let dest_raw = final_rename_to.get(_lower).ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: observe-settle fs.batch rename destination missing"
                    .to_string()
            })?;
            let dest_candidate = candidate_read_path(root, dest_raw);
            if !crate::guard::path_contained_in(root, &dest_candidate) {
                return Err("HZ_PRECONDITION_FAILED: observe-settle fs.batch rename destination escapes sandboxRoot".into());
            }
            let dest_resolved = crate::guard::lexical_resolve(&dest_candidate).ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: observe-settle fs.batch rename destination could not be resolved".to_string()
            })?;
            let dest_resolved = crate::sandbox_path_verify::recheck_path_in_sandbox(
                root,
                &dest_candidate,
                Some(&dest_resolved),
            )?;
            let obs = crate::receipt_postimage::observe_file_postimage(&dest_resolved);
            if !obs.observation_stable {
                return Err("HZ_PRECONDITION_FAILED: observe-settle fs.batch rename destination postimage unstable".into());
            }
            let expected = crate::canon::sha256_bytes(payload);
            if obs.digest.as_deref() != Some(expected.as_str()) {
                return Err("HZ_PRECONDITION_FAILED: observe-settle fs.batch rename destination bytes do not match last write intent".into());
            }
            content_digests.push(json!(expected));
            write_paths.push(json!(dest_resolved.to_string_lossy()));
            continue;
        }
        if last_kind.get(_lower).map(String::as_str) == Some("fs.delete") {
            if !file_missing_stable(&resolved) || !file_missing_stable(&resolved) {
                return Err("HZ_PRECONDITION_FAILED: observe-settle fs.batch sequence final path not stably absent".into());
            }
            content_digests.push(json!(EMPTY_SHA256_HEX));
            write_paths.push(json!(resolved.to_string_lossy()));
            continue;
        }
        let obs = crate::receipt_postimage::observe_file_postimage(&resolved);
        if !obs.observation_stable {
            return Err(
                "HZ_PRECONDITION_FAILED: observe-settle fs.batch sequence postimage unstable"
                    .into(),
            );
        }
        let expected = crate::canon::sha256_bytes(payload);
        if obs.digest.as_deref() != Some(expected.as_str()) {
            return Err("HZ_PRECONDITION_FAILED: observe-settle fs.batch final bytes do not match last write intent".into());
        }
        content_digests.push(json!(expected));
        write_paths.push(json!(resolved.to_string_lossy()));
    }
    Ok(json!({
        "verdict": "settled",
        "effectId": params.get("effectId"),
        "phases": ["allow", "execute", "observe"],
        "postimageObservationStable": true,
        "batchOpCount": ops.len(),
        "writePaths": write_paths,
        "contentDigests": content_digests,
        "resultDigests": result_digests,
        "resultDigestStable": true,
    }))
}

/// Replay a caller-asserted read-only argv in a scrubbed child and return its
/// independently observed result. Never called from `execute` — recovery only.
fn replay_readonly_shell_for_observation(argv: &[String], cwd: &Path) -> Result<Value, String> {
    let spec = SpawnSpec {
        program: argv[0].clone(),
        args: argv[1..].to_vec(),
        cwd: cwd.to_path_buf(),
        env: vec![("PATH".to_string(), shell_exec_path())],
        stdin: None,
    };
    let out = run_hardened_process(
        &spec,
        shell_exec_timeout(),
        DRAIN_AFTER_EXIT,
        "observe-settle shell replay",
    )?;
    Ok(json!({
        "exitCode": out.exit_code,
        "stdoutDigest": crate::canon::sha256_bytes(&out.stdout),
        "stderrDigest": crate::canon::sha256_bytes(&out.stderr),
    }))
}

/// P0-3 reduction: settle an executed-UNKNOWN `shell.exec` only by replaying a
/// classified read-only argv and matching the pinned expected result digest.
/// Caller assertion alone cannot make an unknown or side-effecting program safe.
fn resolve_shell_observe_cwd(params: &Value, root: &Path) -> Result<PathBuf, String> {
    let cwd_raw = shell_cwd_from_spec(params)?;
    match cwd_raw {
        None => crate::guard::lexical_resolve(root).ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: observe-settle shell sandboxRoot could not be resolved"
                .to_string()
        }),
        Some(raw) => {
            let candidate = candidate_read_path(root, &raw);
            if !crate::guard::path_contained_in(root, &candidate) {
                return Err(
                    "HZ_PRECONDITION_FAILED: observe-settle shell cwd must resolve inside sandboxRoot"
                        .to_string(),
                );
            }
            crate::guard::lexical_resolve(&candidate).ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: observe-settle shell cwd could not be resolved".to_string()
            })
        }
    }
}

/// P0-3/1035/1081/1085-1087/1089-1094/1097: reduced shell FS observe-settle
/// proves postimages without re-spawn (never re-mutates) — mkdir (1035), touch
/// (1081), chmod (1085), rm (1086), rmdir (1087), truncate (1089), hardlink ln
/// (1090), cp (1091), mv (1092), install (1093), symlink ln -s (1094),
/// install -d (1097); peers share the same path. Complements read-only stream
/// replay for StreamOnly argv.
fn observe_intended_reduced_shell_fs_settlement(
    params: &Value,
    argv: &[String],
) -> Result<Value, String> {
    let parsed = crate::effect_evidence::parse_reduced_shell_fs_mutate_argv(argv).ok_or_else(
        || {
            "HZ_PRECONDITION_FAILED: shell observe-settle reduced FS argv failed to parse"
                .to_string()
        },
    )?;
    let sandbox_root = string_param(params, "sandboxRoot")?;
    let root = Path::new(&sandbox_root);
    let cwd = resolve_shell_observe_cwd(params, root)?;
    let (rows, stable) =
        crate::effect_evidence::observe_shell_fs_postimages(root, &cwd, &parsed)?;
    if !stable {
        return Err(
            "HZ_PRECONDITION_FAILED: shell observe-settle reduced FS postimages unstable"
                .to_string(),
        );
    }
    let arr = rows.as_array().ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: shell observe-settle reduced FS postimages must be an array"
            .to_string()
    })?;
    if arr.is_empty() {
        return Err(
            "HZ_PRECONDITION_FAILED: shell observe-settle reduced FS produced no postimage rows"
                .to_string(),
        );
    }
    // Empty stream digests match in-kernel reduced execute (no stdout/stderr).
    let empty_digest = crate::canon::sha256_bytes(b"");
    let empty_hex = crate::canon::hex_encode(b"");
    let digest = crate::canon::sha256_hex(&crate::canon::canonical_json(&json!({
        "exitCode": 0,
        "stdoutDigest": empty_digest,
        "stderrDigest": empty_digest,
        "shellFsPostimageStable": true,
    })));
    if let Some(expected) = params
        .get("dispatch")
        .and_then(|d| d.get("spec"))
        .and_then(|s| s.get("expectedResultDigest"))
        .and_then(Value::as_str)
    {
        if expected.len() == 64
            && expected
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            && expected != digest
        {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: observe-settle reduced shell result digest mismatch: expected {expected}, observed {digest}"
            ));
        }
    }
    Ok(json!({
        "verdict": "settled",
        "effectId": params.get("effectId"),
        "phases": ["allow", "execute", "observe"],
        "replayed": true,
        "reducedFsPostimageReplay": true,
        "exitCode": 0,
        "stdoutDigest": empty_digest,
        "stderrDigest": empty_digest,
        "stdoutHex": empty_hex,
        "stderrHex": empty_hex.clone(),
        "shellPostimages": rows,
        "shellFsPostimageStable": true,
        "resultDigest": digest,
        "resultDigestStable": true,
    }))
}

pub fn observe_intended_shell_exec_settlement(params: &Value) -> Result<Value, String> {
    let argv = shell_argv_from_spec(params)?;
    let side_effect = crate::effect_evidence::classify_shell_argv_side_effect(&argv);
    // P0-3/1035: reduced FS settles via independent postimage (no re-mutate).
    if matches!(
        side_effect,
        crate::effect_evidence::ShellSideEffectClass::ReducedFs
    ) {
        return observe_intended_reduced_shell_fs_settlement(params, &argv);
    }
    let spec = dispatch_spec(params)?;
    if spec.get("readOnlyReplay").and_then(Value::as_bool) != Some(true) {
        return Err(
            "HZ_PRECONDITION_FAILED: shell observe-settle requires dispatch.spec.readOnlyReplay=true"
                .to_string(),
        );
    }
    let expected = spec
        .get("expectedResultDigest")
        .and_then(Value::as_str)
        .filter(|s| {
            s.len() == 64
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
        .ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: shell observe-settle requires a 64-hex expectedResultDigest"
                .to_string()
        })?;
    let sandbox_root = string_param(params, "sandboxRoot")?;
    let root = Path::new(&sandbox_root);
    // A caller assertion is not enough for programs known to mutate/reach the
    // network or whose behavior is unclassified. Refuse before spawning them.
    if matches!(
        side_effect,
        crate::effect_evidence::ShellSideEffectClass::ArbitraryFs
            | crate::effect_evidence::ShellSideEffectClass::LikelyNet
            | crate::effect_evidence::ShellSideEffectClass::Unknown
    ) {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: shell observe-settle refuses mutating, net-capable, or unknown program ({})",
            crate::effect_evidence::shell_side_effect_class_label(side_effect)
        ));
    }
    let cwd = resolve_shell_observe_cwd(params, root)?;
    let observed = replay_readonly_shell_for_observation(&argv, &cwd)?;
    let digest = crate::canon::sha256_hex(&crate::canon::canonical_json(&json!({
        "exitCode": observed["exitCode"],
        "stdoutDigest": observed["stdoutDigest"],
        "stderrDigest": observed["stderrDigest"],
    })));
    if digest != expected {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: observe-settle shell result digest mismatch: expected {expected}, observed {digest}"
        ));
    }
    Ok(json!({
        "verdict": "settled",
        "effectId": params.get("effectId"),
        "phases": ["allow", "execute", "observe"],
        "replayed": true,
        "readonlyReplay": true,
        "exitCode": observed["exitCode"],
        "stdoutDigest": observed["stdoutDigest"],
        "stderrDigest": observed["stderrDigest"],
        "resultDigest": digest,
        "resultDigestStable": true,
    }))
}

fn finish_fs_postimage_mutation_json(
    ledger: &mut HermeticEffectLedger,
    effect_id: &str,
    path_field: &str,
    rel_path: &str,
    mutation: Option<crate::effect_evidence::FsMutationResultKind>,
    rel_from: Option<&str>,
    resolved: &Path,
) -> Result<Value, String> {
    let phases = ledger.record_hermetic(effect_id);
    let obs = crate::receipt_postimage::observe_file_postimage(resolved);
    let digest_for_output = if obs.observation_stable {
        obs.digest.as_deref()
    } else {
        None
    };
    let (result_digest_stable, result_digest) = match mutation {
        Some(kind) => {
            let result_obs = crate::effect_evidence::observe_kernel_fs_mutation_result_digest(
                kind,
                rel_path,
                digest_for_output,
                rel_from,
            );
            (Some(result_obs.observation_stable), result_obs.digest)
        }
        None => (None, None),
    };
    let verdict = reconcile(
        &phases,
        Some(HERMETIC_OBSERVE_RECEIPT_ID),
        Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
        result_digest_stable,
        None,
        Some(obs.observation_stable),
    );
    let mut out = json!({
        "verdict": verdict.as_str(),
        "effectId": effect_id,
        "phases": ["allow", "execute", "observe"],
        "postimageObservationStable": obs.observation_stable,
        path_field: resolved.to_string_lossy(),
    });
    if let Some(stable) = result_digest_stable {
        out["resultDigestStable"] = json!(stable);
    }
    if obs.observation_stable {
        if let Some(d) = obs.digest {
            out["contentDigest"] = json!(d);
        }
    } else if let Some(c) = obs.confirm_digest {
        out["postimageConfirmDigest"] = json!(c);
    }
    if let Some(d) = result_digest {
        out["resultDigest"] = json!(d);
    }
    Ok(out)
}

/// True when `program` can exec under hz-sandbox-exec Landlock grants used for
/// mcp.invoke (**986**): sandbox root or system prefixes `/usr|/bin|/sbin|/lib*`.
fn mcp_program_landlock_executable(program: &Path, sandbox_root: &Path) -> bool {
    let resolved = crate::guard::lexical_resolve(program).unwrap_or_else(|| program.to_path_buf());
    if resolved.starts_with(sandbox_root) {
        return true;
    }
    for prefix in ["/usr", "/bin", "/sbin", "/lib", "/lib64"] {
        if resolved.starts_with(prefix) {
            return true;
        }
    }
    false
}

/// Optional one-shot MCP server argv (`dispatch.spec.command`) for live
/// stdio `tools/call` under EXTENDED (**986**). Absent ⇒ metadata-admit only.
fn mcp_command_from_spec(
    spec: &serde_json::Map<String, Value>,
) -> Result<Option<Vec<String>>, String> {
    let Some(raw) = spec.get("command") else {
        return Ok(None);
    };
    let arr = raw.as_array().ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: effect.execute mcp.invoke command must be a string array"
            .to_string()
    })?;
    if arr.is_empty() {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute mcp.invoke command must be non-empty"
                .to_string(),
        );
    }
    let mut argv = Vec::with_capacity(arr.len());
    for (i, item) in arr.iter().enumerate() {
        let s = item.as_str().ok_or_else(|| {
            format!("HZ_PRECONDITION_FAILED: effect.execute mcp.invoke command[{i}] must be a string")
        })?;
        if s.is_empty() {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute mcp.invoke command[{i}] must be non-empty"
            ));
        }
        if s.bytes().any(|b| b == b'\0' || b == b'\n' || b == b'\r') {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute mcp.invoke command[{i}] must not contain control characters"
            ));
        }
        argv.push(s.to_string());
    }
    Ok(Some(argv))
}

fn mcp_write_line(stdin: &mut impl Write, line: &str) -> Result<(), String> {
    // Hooks that ignore stdin may close the pipe; treat BrokenPipe as non-fatal.
    match stdin.write_all(line.as_bytes()) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::BrokenPipe => return Ok(()),
        Err(e) => {
            return Err(format!("HZ_PRECONDITION_FAILED: mcp.invoke stdin write failed: {e}"))
        }
    }
    match stdin.flush() {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::BrokenPipe => Ok(()),
        Err(e) => Err(format!("HZ_PRECONDITION_FAILED: mcp.invoke stdin flush failed: {e}")),
    }
}

const MCP_MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
const MCP_MAX_STDERR_BYTES: u64 = 64 * 1024;

fn mcp_read_bounded_line<R: std::io::BufRead>(
    reader: &mut R,
    max_bytes: usize,
) -> Result<Option<String>, String> {
    let mut buf = Vec::new();
    loop {
        let available = match reader.fill_buf() {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: mcp.invoke stdout read failed: {e}"
                ));
            }
        };
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            break;
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let take_len = pos + 1;
            if buf.len() + take_len > max_bytes {
                reader.consume(take_len);
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: mcp.invoke stdout frame exceeds maximum size ({max_bytes} bytes)"
                ));
            }
            buf.extend_from_slice(&available[..take_len]);
            reader.consume(take_len);
            break;
        } else {
            let take_len = available.len();
            if buf.len() + take_len > max_bytes {
                reader.consume(take_len);
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: mcp.invoke stdout frame exceeds maximum size ({max_bytes} bytes)"
                ));
            }
            buf.extend_from_slice(available);
            reader.consume(take_len);
        }
    }
    String::from_utf8(buf).map(Some).map_err(|e| {
        format!("HZ_PRECONDITION_FAILED: mcp.invoke response is not valid UTF-8: {e}")
    })
}

fn mcp_jsonrpc_id_matches(frame: &Value, expected: u64) -> bool {
    match frame.get("id") {
        Some(Value::Number(n)) => {
            n.as_u64() == Some(expected)
                || n.as_i64().is_some_and(|i| i >= 0 && i as u64 == expected)
        }
        Some(Value::String(s)) => s.parse::<u64>().ok() == Some(expected),
        _ => false,
    }
}

/// Ruling **1125**/**1130**: classify tools/resources/prompts list_changed.
fn mcp_list_changed_kind(frame: &Value) -> Option<&'static str> {
    match frame.get("method").and_then(Value::as_str) {
        Some("notifications/tools/list_changed") => Some("tools"),
        Some("notifications/resources/list_changed") => Some("resources"),
        Some("notifications/prompts/list_changed") => Some("prompts"),
        _ => None,
    }
}

#[allow(dead_code)]
fn mcp_frame_is_list_changed(frame: &Value) -> bool {
    mcp_list_changed_kind(frame).is_some()
}

/// Drain JSON-RPC notifications until the response for `expected_id` arrives.
/// Ruling **998**/**1125**: collect tools/resources/prompts `list_changed`
/// without treating them as the RPC result. Uses the bounded timeout channel
/// (A-15) so reads never block indefinitely past `deadline`.
fn mcp_read_rpc_response(
    rx: &std::sync::mpsc::Receiver<Result<String, String>>,
    expected_id: u64,
    deadline: Instant,
) -> Result<(Value, bool, Option<&'static str>), String> {
    let mut list_changed = false;
    let mut kind: Option<&'static str> = None;
    loop {
        let frame = mcp_read_json_line_rx(rx, deadline)?;
        if frame.get("id").is_none() {
            if let Some(method) = frame.get("method").and_then(Value::as_str) {
                if method.starts_with("notifications/") {
                    if let Some(k) = mcp_list_changed_kind(&frame) {
                        list_changed = true;
                        kind = Some(k);
                    }
                    continue;
                }
            }
            return Err(
                "HZ_PRECONDITION_FAILED: mcp.invoke unexpected JSON-RPC frame without id".into(),
            );
        }
        if !mcp_jsonrpc_id_matches(&frame, expected_id) {
            // Skip unrelated frames (e.g. server→client requests) until ours lands.
            continue;
        }
        return Ok((frame, list_changed, kind));
    }
}

/// Bounded line-reader channel capacity (W3-2: prevents OOM DoS from noisy MCP children).
const MCP_LINE_CHANNEL_CAPACITY: usize = 256;

/// Spawn the stdout reader thread for an MCP child (ruling 1358 + A-15).
/// Caps each line at `MCP_MAX_FRAME_BYTES` (16 MiB) and bounds queued lines at
/// `MCP_LINE_CHANNEL_CAPACITY` (256). Thread ends on EOF/error; channel
/// disconnect surfaces as the closed-stdout error at read sites.
fn mcp_spawn_line_reader(
    reader: BufReader<std::process::ChildStdout>,
) -> std::sync::mpsc::Receiver<Result<String, String>> {
    let (tx, rx) = std::sync::mpsc::sync_channel::<Result<String, String>>(MCP_LINE_CHANNEL_CAPACITY);
    std::thread::spawn(move || {
        let mut reader = reader;
        loop {
            match mcp_read_bounded_line(&mut reader, MCP_MAX_FRAME_BYTES) {
                Ok(None) => break,
                Ok(Some(line)) => {
                    if tx.send(Ok(line)).is_err() {
                        break;
                    }
                }
                Err(err) => {
                    let _ = tx.send(Err(err));
                    break;
                }
            }
        }
    });
    rx
}

fn mcp_read_json_line_rx(
    rx: &std::sync::mpsc::Receiver<Result<String, String>>,
    deadline: Instant,
) -> Result<Value, String> {
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(
                "HZ_PRECONDITION_FAILED: mcp.invoke timed out waiting for JSON-RPC response"
                    .to_string(),
            );
        }
        match rx.recv_timeout(remaining) {
            Ok(Ok(line)) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                return serde_json::from_str(trimmed).map_err(|e| {
                    format!("HZ_PRECONDITION_FAILED: mcp.invoke response is not JSON: {e}")
                });
            }
            Ok(Err(err)) => return Err(err),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                return Err(
                    "HZ_PRECONDITION_FAILED: mcp.invoke timed out waiting for JSON-RPC response"
                        .to_string(),
                );
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                return Err(
                    "HZ_PRECONDITION_FAILED: mcp.invoke child closed stdout before response"
                        .to_string(),
                );
            }
        }
    }
}

fn mcp_session_next_frame(
    session: &mut McpPersistentSession,
    deadline: Instant,
) -> Result<Value, String> {
    if let Some(frame) = session.pending_frames.pop_front() {
        return Ok(frame);
    }
    mcp_read_json_line_rx(&session.lines_rx, deadline)
}

/// Persist-session RPC reader: pending frames from drainOnly (**1074**) first,
/// then stdout. Same list_changed drain semantics as **998**.
fn mcp_session_read_rpc_response(
    session: &mut McpPersistentSession,
    expected_id: u64,
    deadline: Instant,
) -> Result<(Value, bool, Option<&'static str>), String> {
    let mut list_changed = false;
    let mut kind: Option<&'static str> = None;
    loop {
        let frame = mcp_session_next_frame(session, deadline)?;
        if frame.get("id").is_none() {
            if let Some(method) = frame.get("method").and_then(Value::as_str) {
                if method.starts_with("notifications/") {
                    if let Some(k) = mcp_list_changed_kind(&frame) {
                        list_changed = true;
                        kind = Some(k);
                    }
                    continue;
                }
            }
            return Err(
                "HZ_PRECONDITION_FAILED: mcp.invoke unexpected JSON-RPC frame without id".into(),
            );
        }
        if !mcp_jsonrpc_id_matches(&frame, expected_id) {
            continue;
        }
        return Ok((frame, list_changed, kind));
    }
}

/// Ruling **1074**: non-blocking peek of persisted MCP stdout for notifications
/// without sending tools/call|list. Id-bearing frames are stashed in
/// `pending_frames` for the next RPC. Not a live push subscription.
fn mcp_session_drain_notifications(
    session: &mut McpPersistentSession,
    budget: Duration,
) -> Result<(bool, Option<&'static str>), String> {
    let mut list_changed = false;
    let mut kind: Option<&'static str> = None;
    let queued = std::mem::take(&mut session.pending_frames);
    for frame in queued {
        if frame.get("id").is_none() {
            if let Some(method) = frame.get("method").and_then(Value::as_str) {
                if method.starts_with("notifications/") {
                    if let Some(k) = mcp_list_changed_kind(&frame) {
                        list_changed = true;
                        kind = Some(k);
                    }
                    continue;
                }
            }
            return Err(
                "HZ_PRECONDITION_FAILED: mcp.invoke drain unexpected JSON-RPC frame without id"
                    .into(),
            );
        }
        session.pending_frames.push_back(frame);
    }

    // Ruling 1358: unified channel drain. The reader thread owns stdout;
    // recv_timeout gives poll-equivalent budget semantics on every
    // platform (win32 anonymous pipes have no poll; sync read_line blocked).
    let deadline = Instant::now() + budget;
    while Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(Instant::now());
        match session.lines_rx.recv_timeout(remaining) {
            Ok(Ok(line)) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let frame: Value = serde_json::from_str(trimmed).map_err(|e| {
                    format!(
                        "HZ_PRECONDITION_FAILED: mcp.invoke drain response is not JSON: {e}"
                    )
                })?;
                if frame.get("id").is_none() {
                    if let Some(method) = frame.get("method").and_then(Value::as_str) {
                        if method.starts_with("notifications/") {
                            if let Some(kk) = mcp_list_changed_kind(&frame) {
                                list_changed = true;
                                kind = Some(kk);
                            }
                            continue;
                        }
                    }
                    return Err(
                        "HZ_PRECONDITION_FAILED: mcp.invoke drain unexpected JSON-RPC frame without id"
                            .into(),
                    );
                }
                session.pending_frames.push_back(frame);
                return Ok((list_changed, kind));
            }
            Ok(Err(err)) => return Err(err),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => break,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                return Ok((list_changed, kind));
            }
        }
    }
    Ok((list_changed, kind))
}
fn mcp_kill_child(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

/// P0-1 / ruling **996**/**998**/**1074**/**1105**: reduced in-kernel MCP stdio
/// keep-alive under EXTENDED. Notifications drain on RPC (**998**), drainOnly
/// peek (**1074**), and an idle wake thread that stamps generation for Bun
/// `fs.watch` (**1105**). Still not a full MCP client push subscription.
/// Ambient Bun stay refused.
struct McpPersistentSession {
    child: Child,
    stdin: std::process::ChildStdin,
    /// Line channel fed by a dedicated reader thread owning stdout
    /// (ruling 1358: unified timeout-capable drain on all platforms;
    /// win32 named-pipe poll does not exist and sync reads block).
    lines_rx: std::sync::mpsc::Receiver<Result<String, String>>,
    next_id: u64,
    argv_key: String,
    /// Original (unwrapped) command argv, cwd, env digest, and sandbox wrap state
    /// so reuse checks still validate env/policy changes even when `command` is omitted (A-32).
    original_argv: Vec<String>,
    cwd: PathBuf,
    /// Id-bearing frames stashed by drainOnly so the next RPC still sees them.
    pending_frames: VecDeque<Value>,
    /// Sticky list_changed generation (ruling 1100/**1125**). Increments when
    /// tools/resources/prompts `list_changed` is drained; Bun can skip re-list
    /// when the generation has not advanced. Still not a live push subscription.
    list_changed_generation: u64,
    /// Last drained list_changed family: `tools` / `resources` / `prompts` (**1130**).
    last_list_changed_method: Option<String>,
    /// Directory for `{serverId}.gen` wake stamps (**1105**).
    list_changed_stamp_dir: PathBuf,
}

static MCP_PERSISTENT_SESSIONS: LazyLock<Mutex<HashMap<String, McpPersistentSession>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Idle drain stop flags per serverId (ruling **1105**).
static MCP_LIST_CHANGED_WAKE: LazyLock<Mutex<HashMap<String, Arc<AtomicBool>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn mcp_argv_session_key(
    argv: &[String],
    cwd: &Path,
    extra_env: &[(String, String)],
    sandbox_wrapped: bool,
) -> String {
    use sha2::{Digest, Sha256};
    let mut sorted_env: Vec<(&str, &str)> = extra_env
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    sorted_env.sort();
    let env_canonical = crate::canon::canonical_json(&json!(sorted_env));
    let env_digest = crate::canon::hex_encode(&Sha256::digest(env_canonical.as_bytes()));
    crate::canon::canonical_json(&json!({
        "argv": argv,
        "cwd": cwd.to_string_lossy(),
        "envSha256": env_digest,
        "sandboxWrapped": sandbox_wrapped,
    }))
}

/// Resolve Bun-compatible kernel stamp dir under sandboxRoot (**1105**).
fn mcp_list_changed_stamp_dir(sandbox_root: &Path) -> PathBuf {
    let legacy_hzcode = sandbox_root.join(".hzcode");
    if legacy_hzcode.is_dir() {
        return legacy_hzcode.join("kernel").join("mcp-list-changed");
    }
    sandbox_root
        .join(".hz")
        .join("state")
        .join("kernel")
        .join("mcp-list-changed")
}

fn mcp_write_list_changed_stamp(
    stamp_dir: &Path,
    server_id: &str,
    generation: u64,
    method: Option<&str>,
) {
    let _ = fs::create_dir_all(stamp_dir);
    let safe: String = server_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let path = stamp_dir.join(format!("{safe}.gen"));
    let tmp = stamp_dir.join(format!("{safe}.gen.tmp"));
    // Ruling 1132: optional second line tools|resources|prompts for Bun gate.
    let body = match method {
        Some(m) if m == "tools" || m == "resources" || m == "prompts" => {
            format!("{generation}\n{m}\n")
        }
        _ => format!("{generation}\n"),
    };
    if fs::write(&tmp, body).is_ok() {
        let _ = fs::rename(&tmp, &path);
    }
}

fn mcp_clear_list_changed_stamp(stamp_dir: &Path, server_id: &str) {
    let safe: String = server_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let _ = fs::remove_file(stamp_dir.join(format!("{safe}.gen")));
}

fn mcp_stop_list_changed_wake(server_id: &str) {
    let mut map = match MCP_LIST_CHANGED_WAKE.lock() {
        Ok(g) => g,
        Err(e) => e.into_inner(),
    };
    if let Some(stop) = map.remove(server_id) {
        stop.store(true, Ordering::Relaxed);
    }
}

fn mcp_list_changed_wake_enabled() -> bool {
    // Ruling **1105**: default on; `HZ_MCP_LIST_CHANGED_WAKE=0` disables (tests
    // that need exclusive drainOnly ownership).
    match std::env::var("HZ_MCP_LIST_CHANGED_WAKE") {
        Ok(v) => {
            let t = v.trim().to_ascii_lowercase();
            !(t == "0" || t == "false" || t == "no" || t == "off")
        }
        Err(_) => true,
    }
}

/// Ruling **1105**: idle drain thread stamps generation for Bun fs.watch wake.
fn mcp_ensure_list_changed_wake(server_id: &str, stamp_dir: PathBuf) {
    if !mcp_list_changed_wake_enabled() {
        return;
    }
    let _ = fs::create_dir_all(&stamp_dir);
    let mut map = match MCP_LIST_CHANGED_WAKE.lock() {
        Ok(g) => g,
        Err(e) => e.into_inner(),
    };
    if map.contains_key(server_id) {
        return;
    }
    let stop = Arc::new(AtomicBool::new(false));
    map.insert(server_id.to_string(), Arc::clone(&stop));
    let sid = server_id.to_string();
    thread::spawn(move || {
        while !stop.load(Ordering::Relaxed) {
            thread::sleep(Duration::from_millis(40));
            if stop.load(Ordering::Relaxed) {
                break;
            }
            let mut sessions = match MCP_PERSISTENT_SESSIONS.lock() {
                Ok(g) => g,
                Err(e) => e.into_inner(),
            };
            let Some(session) = sessions.get_mut(&sid) else {
                // Session temporarily removed (RPC/drainOnly) or gone — retry
                // until stop is set by mcp_session_drop.
                continue;
            };
            match mcp_session_drain_notifications(session, Duration::from_millis(25)) {
                Ok((true, kind)) => {
                    session.list_changed_generation =
                        session.list_changed_generation.saturating_add(1);
                    if let Some(k) = kind {
                        session.last_list_changed_method = Some(k.to_string());
                    }
                    let gen = session.list_changed_generation;
                    let method = session.last_list_changed_method.clone();
                    let dir = session.list_changed_stamp_dir.clone();
                    drop(sessions);
                    mcp_write_list_changed_stamp(&dir, &sid, gen, method.as_deref());
                }
                Ok((false, _)) => {}
                Err(_) => {
                    // Leave session for the next RPC/disconnect path.
                }
            }
        }
    });
}

fn mcp_session_drop(server_id: &str) -> bool {
    mcp_stop_list_changed_wake(server_id);
    let mut map = match MCP_PERSISTENT_SESSIONS.lock() {
        Ok(g) => g,
        Err(e) => e.into_inner(),
    };
    if let Some(mut session) = map.remove(server_id) {
        mcp_clear_list_changed_stamp(&session.list_changed_stamp_dir, server_id);
        mcp_kill_child(&mut session.child);
        true
    } else {
        false
    }
}

fn mcp_list_rpc_method(list_kind: &str) -> &'static str {
    match list_kind {
        "resources" => "resources/list",
        "prompts" => "prompts/list",
        _ => "tools/list",
    }
}

fn mcp_list_kind_from_spec(spec: &serde_json::Map<String, Value>) -> Result<&'static str, String> {
    match spec
        .get("listKind")
        .and_then(Value::as_str)
        .unwrap_or("tools")
        .trim()
    {
        "" | "tools" => Ok("tools"),
        "resources" => Ok("resources"),
        "prompts" => Ok("prompts"),
        other => Err(format!(
            "HZ_PRECONDITION_FAILED: effect.execute mcp.invoke listKind must be tools|resources|prompts (got {other})"
        )),
    }
}

fn mcp_session_rpc(
    session: &mut McpPersistentSession,
    tool_name: &str,
    args: &Value,
    timeout: Duration,
    list_only: bool,
    list_kind: &str,
) -> Result<(Value, String, bool), String> {
    let deadline = Instant::now() + timeout;
    let id = session.next_id;
    session.next_id = session.next_id.saturating_add(1);
    let call_req = if list_only {
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": mcp_list_rpc_method(list_kind),
            "params": {}
        })
    } else {
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": {
                "name": tool_name,
                "arguments": args,
            }
        })
    };
    let method_label = if list_only {
        mcp_list_rpc_method(list_kind)
    } else {
        "tools/call"
    };
    mcp_write_line(&mut session.stdin, &format!("{call_req}\n"))?;
    let (call_resp, list_changed, kind) = mcp_session_read_rpc_response(session, id, deadline)?;
    if list_changed {
        if let Some(k) = kind {
            session.last_list_changed_method = Some(k.to_string());
        }
    }
    if let Some(err) = call_resp.get("error") {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: mcp.invoke {method_label} error: {err}"
        ));
    }
    let result = call_resp.get("result").cloned().ok_or_else(|| {
        format!("HZ_PRECONDITION_FAILED: mcp.invoke {method_label} missing result")
    })?;
    let result_text = crate::canon::canonical_json(&result);
    Ok((result, result_text, list_changed))
}

const MCP_INVOKE_ENV_MAX_ENTRIES: usize = 32;
const MCP_INVOKE_ENV_MAX_KEY: usize = 128;
const MCP_INVOKE_ENV_MAX_VAL: usize = 4 * 1024;

/// Optional extra env from `dispatch.spec.env` (**988**). Rejects control chars
/// and oversized maps; never restores ambient Bun MCP.
fn mcp_env_from_spec(
    spec: &serde_json::Map<String, Value>,
) -> Result<Vec<(String, String)>, String> {
    let Some(raw) = spec.get("env") else {
        return Ok(Vec::new());
    };
    let obj = raw.as_object().ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: effect.execute mcp.invoke env must be an object".to_string()
    })?;
    if obj.len() > MCP_INVOKE_ENV_MAX_ENTRIES {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: effect.execute mcp.invoke env exceeds {MCP_INVOKE_ENV_MAX_ENTRIES} entries"
        ));
    }
    let mut out = Vec::with_capacity(obj.len());
    for (key, value) in obj {
        if key.is_empty() || key.len() > MCP_INVOKE_ENV_MAX_KEY {
            return Err(
                "HZ_PRECONDITION_FAILED: effect.execute mcp.invoke env key length invalid".to_string(),
            );
        }
        if key.bytes().any(|b| b == b'\0' || b == b'=' || b == b'\n' || b == b'\r') {
            return Err(
                "HZ_PRECONDITION_FAILED: effect.execute mcp.invoke env key must not contain control characters"
                    .to_string(),
            );
        }
        let val = value.as_str().ok_or_else(|| {
            format!(
                "HZ_PRECONDITION_FAILED: effect.execute mcp.invoke env.{key} must be a string"
            )
        })?;
        if val.len() > MCP_INVOKE_ENV_MAX_VAL {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute mcp.invoke env.{key} exceeds {MCP_INVOKE_ENV_MAX_VAL} bytes"
            ));
        }
        if val.bytes().any(|b| b == b'\0') {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute mcp.invoke env.{key} must not contain NUL"
            ));
        }
        out.push((key.clone(), val.to_string()));
    }
    Ok(out)
}

/// Optional cwd relative/absolute under sandboxRoot (`dispatch.spec.cwd`, **988**).
fn mcp_cwd_from_spec(
    spec: &serde_json::Map<String, Value>,
    sandbox_root: &Path,
    default_cwd: &Path,
) -> Result<PathBuf, String> {
    let Some(raw) = spec.get("cwd") else {
        return Ok(default_cwd.to_path_buf());
    };
    let rel = raw.as_str().ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: effect.execute mcp.invoke cwd must be a string".to_string()
    })?;
    if rel.trim().is_empty() {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute mcp.invoke cwd must be non-empty".to_string(),
        );
    }
    if rel.bytes().any(|b| b == b'\0') {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute mcp.invoke cwd must not contain NUL".to_string(),
        );
    }
    let candidate = candidate_read_path(sandbox_root, rel);
    if !crate::guard::path_contained_in(sandbox_root, &candidate) {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute mcp.invoke cwd must resolve inside sandboxRoot"
                .to_string(),
        );
    }
    crate::guard::lexical_resolve(&candidate).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: effect.execute mcp.invoke cwd could not be resolved".to_string()
    })
}

/// Reduced live MCP stdio session: initialize → initialized → tools/call
/// (**986**/**988**) or tools/list when `list_only` (**989**). When `persist`
/// is true (**996**), keep the child for reuse instead of killing it.
#[allow(clippy::too_many_arguments)]
fn mcp_stdio_tools_call(
    argv: &[String],
    original_argv: &[String],
    cwd: &Path,
    tool_name: &str,
    args: &Value,
    timeout: Duration,
    sandbox_root: Option<&Path>,
    sandbox_wrapped: bool,
    extra_env: &[(String, String)],
    list_only: bool,
    list_kind: &str,
    persist: bool,
) -> Result<(Value, String, Option<McpPersistentSession>, bool), String> {
    let mut cmd = Command::new(&argv[0]);
    if argv.len() > 1 {
        cmd.args(&argv[1..]);
    }
    cmd.current_dir(cwd);
    cmd.env_clear();
    // Ruling 1353: win32 runtimes (bun) fail fast without system env
    // (SystemRoot/USERPROFILE/APPDATA...). Preserve the platform-
    // essential allowlist from the parent; PATH/HOME/LANG defaults and
    // config env below still win where they overlap.
    for key in [
        "SystemRoot",
        "windir",
        "ComSpec",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "TEMP",
        "TMP",
        "PATHEXT",
        "NUMBER_OF_PROCESSORS",
        "PROCESSOR_ARCHITECTURE",
        "PROCESSOR_IDENTIFIER",
    ] {
        if let Ok(value) = std::env::var(key) {
            cmd.env(key, value);
        }
    }
    cmd.env("PATH", shell_exec_path());
    cmd.env("HOME", cwd.to_string_lossy().as_ref());
    cmd.env("LANG", "C.UTF-8");
    for (k, v) in extra_env {
        // Config env may override PATH/HOME/LANG; sandbox FS vars still win below.
        cmd.env(k, v);
    }
    if let Some(root) = sandbox_root {
        let (child_net, _) = crate::sandbox::resolve_child_net(
            std::env::var("HZ_SANDBOX_CHILD_NET").ok().as_deref(),
            crate::sandbox::host_is_wsl(),
        );
        cmd.env("HZ_SANDBOX_FS_ROOT", root.to_string_lossy().as_ref());
        cmd.env("HZ_SANDBOX_FS_MODE", "workspace-write");
        cmd.env("HZ_SANDBOX_CHILD_NET", child_net);
    }
    cmd.stdin(Stdio::piped());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("HZ_PRECONDITION_FAILED: mcp.invoke spawn failed: {e}"))?;
    let stdout = child.stdout.take().ok_or_else(|| {
        mcp_kill_child(&mut child);
        "HZ_PRECONDITION_FAILED: mcp.invoke child missing stdout".to_string()
    })?;
    let stderr = child.stderr.take();
    // W3-2: drain child stderr concurrently in a background thread (retaining
    // at most `MCP_MAX_STDERR_BYTES` = 64 KiB, discarding overflow) so MCP
    // servers writing >4 KiB to stderr on Windows never deadlock the pipe buffer.
    let stderr_buf = std::sync::Arc::new(std::sync::Mutex::new(Vec::<u8>::new()));
    let mut stderr_drain: Option<std::thread::JoinHandle<()>> = stderr.map(|mut err| {
        let buf_arc = std::sync::Arc::clone(&stderr_buf);
        std::thread::spawn(move || {
            let mut chunk = [0u8; 4096];
            let cap = MCP_MAX_STDERR_BYTES as usize;
            loop {
                match err.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if let Ok(mut guard) = buf_arc.lock() {
                            if guard.len() < cap {
                                let take = (cap - guard.len()).min(n);
                                guard.extend_from_slice(&chunk[..take]);
                            }
                        }
                    }
                }
            }
        })
    });
    let lines_rx = mcp_spawn_line_reader(BufReader::new(stdout));
    let deadline = Instant::now() + timeout;

    let mcp_fail = |child: &mut Child,
                    stderr_drain: &mut Option<std::thread::JoinHandle<()>>,
                    msg: String| {
        mcp_kill_child(child);
        if let Some(handle) = stderr_drain.take() {
            let _ = handle.join();
        }
        let mut detail = msg;
        if let Ok(buf) = stderr_buf.lock() {
            let text = String::from_utf8_lossy(&buf);
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                let clip: String = trimmed.chars().take(512).collect();
                detail = format!("{detail}; stderr={clip}");
            }
        }
        detail
    };

    let init_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": { "name": "hz-kernel", "version": "0.1.0" }
        }
    });
    let mut stdin = child.stdin.take().ok_or_else(|| {
        mcp_kill_child(&mut child);
        "HZ_PRECONDITION_FAILED: mcp.invoke child missing stdin".to_string()
    })?;
    if let Err(e) = mcp_write_line(&mut stdin, &format!("{init_req}\n")) {
        drop(stdin);
        return Err(mcp_fail(&mut child, &mut stderr_drain, e));
    }
    let (init_resp, mut list_changed, mut list_changed_kind) =
        match mcp_read_rpc_response(&lines_rx, 1, deadline) {
        Ok(v) => v,
        Err(e) => {
            drop(stdin);
            return Err(mcp_fail(&mut child, &mut stderr_drain, e));
        }
    };
    if init_resp.get("error").is_some() {
        drop(stdin);
        return Err(mcp_fail(
            &mut child,
            &mut stderr_drain,
            format!("HZ_PRECONDITION_FAILED: mcp.invoke initialize error: {init_resp}"),
        ));
    }

    let initialized = json!({
        "jsonrpc": "2.0",
        "method": "notifications/initialized",
        "params": {}
    });
    if let Err(e) = mcp_write_line(&mut stdin, &format!("{initialized}\n")) {
        drop(stdin);
        return Err(mcp_fail(&mut child, &mut stderr_drain, e));
    }

    let call_req = if list_only {
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": mcp_list_rpc_method(list_kind),
            "params": {}
        })
    } else {
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": tool_name,
                "arguments": args,
            }
        })
    };
    let method_label = if list_only {
        mcp_list_rpc_method(list_kind)
    } else {
        "tools/call"
    };
    if let Err(e) = mcp_write_line(&mut stdin, &format!("{call_req}\n")) {
        drop(stdin);
        return Err(mcp_fail(&mut child, &mut stderr_drain, e));
    }
    let (call_resp, call_list_changed, call_list_changed_kind) =
        match mcp_read_rpc_response(&lines_rx, 2, deadline) {
        Ok(v) => v,
        Err(e) => {
            drop(stdin);
            return Err(mcp_fail(&mut child, &mut stderr_drain, e));
        }
    };
    list_changed = list_changed || call_list_changed;
    // Ruling 1134: last drained family wins (do not hardcode tools).
    if call_list_changed_kind.is_some() {
        list_changed_kind = call_list_changed_kind;
    }

    if let Some(err) = call_resp.get("error") {
        drop(stdin);
        mcp_kill_child(&mut child);
        return Err(format!(
            "HZ_PRECONDITION_FAILED: mcp.invoke {method_label} error: {err}"
        ));
    }
    let Some(result) = call_resp.get("result").cloned() else {
        drop(stdin);
        mcp_kill_child(&mut child);
        return Err(format!(
            "HZ_PRECONDITION_FAILED: mcp.invoke {method_label} missing result"
        ));
    };
    let result_text = crate::canon::canonical_json(&result);
    if persist {
        let stamp_dir = sandbox_root
            .map(mcp_list_changed_stamp_dir)
            .unwrap_or_else(|| cwd.join(".hzcode").join("kernel").join("mcp-list-changed"));
        // Ruling 1349: kernel owns stamp-dir creation (1211 no ambient
        // Bun mkdir). Create it at session birth so Bun fs.watch can
        // arm at register time; first stamp write alone was too late.
        let _ = fs::create_dir_all(&stamp_dir);
        let session = McpPersistentSession {
            child,
            stdin,
            lines_rx,
            next_id: 3,
            argv_key: mcp_argv_session_key(original_argv, cwd, extra_env, sandbox_wrapped),
            original_argv: original_argv.to_vec(),
            cwd: cwd.to_path_buf(),
            pending_frames: VecDeque::new(),
            // Ruling 1100/1134: seed generation + method when list_changed observed during spawn.
            list_changed_generation: if list_changed { 1 } else { 0 },
            last_list_changed_method: if list_changed {
                Some(list_changed_kind.unwrap_or("tools").to_string())
            } else {
                None
            },
            list_changed_stamp_dir: stamp_dir,
        };
        Ok((result, result_text, Some(session), list_changed))
    } else {
        drop(stdin);
        mcp_kill_child(&mut child);
        Ok((result, result_text, None, list_changed))
    }
}

/// P0-1 opt-in (`HZ_EFFECT_HOST_KERNEL_EXTENDED=1`): `mcp.invoke` OwnerLog
/// settlement. Without `spec.command`, metadata-admit only (**983**). With
/// `spec.command`, reduced live stdio initialize+tools/call under the sandbox
/// root (**986**) — never claims shell-net `enforced`.
fn execute_mcp_invoke(
    params: &Value,
    ledger: &mut HermeticEffectLedger,
    effect_id: &str,
) -> Result<Value, String> {
    use sha2::{Digest, Sha256};

    let spec = dispatch_spec(params)?;
    let server_id = spec
        .get("serverId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: effect.execute mcp.invoke requires non-empty dispatch.spec.serverId".to_string()
        })?;
    let list_only = spec
        .get("listOnly")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    // Ruling 1135: listOnly may target tools|resources|prompts catalogs.
    let list_kind = if list_only {
        mcp_list_kind_from_spec(spec)?
    } else {
        "tools"
    };
    let persist = spec.get("persist").and_then(Value::as_bool).unwrap_or(false);
    let disconnect = spec
        .get("disconnect")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let drain_only = spec
        .get("drainOnly")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let tool_name = if list_only {
        spec.get("toolName")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("*list*")
    } else if disconnect {
        spec.get("toolName")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("*disconnect*")
    } else if drain_only {
        spec.get("toolName")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("*drain*")
    } else {
        spec.get("toolName")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: effect.execute mcp.invoke requires non-empty dispatch.spec.toolName".to_string()
            })?
    };
    let drain_only = drain_only || tool_name == "*drain*";
    let args = spec.get("args").cloned().unwrap_or_else(|| json!({}));
    let command = mcp_command_from_spec(spec)?;
    let extra_env = mcp_env_from_spec(spec)?;

    if disconnect {
        let dropped = mcp_session_drop(server_id);
        let phases = ledger.record_hermetic(effect_id);
        let verdict = reconcile(
            &phases,
            Some(HERMETIC_OBSERVE_RECEIPT_ID),
            Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
            Some(true),
            None,
            None,
        );
        return Ok(json!({
            "verdict": verdict.as_str(),
            "effectId": effect_id,
            "phases": ["allow", "execute", "observe"],
            "kind": "mcp.invoke",
            "admission": "stdio-disconnected",
            "serverId": server_id,
            "toolName": tool_name,
            "disconnected": dropped,
            "resultDigestStable": true,
        }));
    }

    // Ruling **1074**: peek persisted stdout for list_changed without tools/call|list.
    if drain_only {
        let budget_ms = spec
            .get("drainBudgetMs")
            .and_then(Value::as_u64)
            .unwrap_or(50)
            .clamp(1, 2_000);
        let mut map = match MCP_PERSISTENT_SESSIONS.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        let Some(mut session) = map.remove(server_id) else {
            return Err(
                "HZ_PRECONDITION_FAILED: effect.execute mcp.invoke drainOnly requires a persisted session"
                    .to_string(),
            );
        };
        match mcp_session_drain_notifications(&mut session, Duration::from_millis(budget_ms)) {
            Ok((list_changed, kind)) => {
                // Ruling **1100**: sticky generation advances only when a
                // list_changed notification was drained this peek.
                if list_changed {
                    session.list_changed_generation =
                        session.list_changed_generation.saturating_add(1);
                    // Ruling **1130**: remember tools/resources/prompts family.
                    if let Some(k) = kind {
                        session.last_list_changed_method = Some(k.to_string());
                    }
                }
                let generation = session.list_changed_generation;
                let method_owned = session.last_list_changed_method.clone();
                let list_changed_method = method_owned
                    .clone()
                    .map(Value::String)
                    .unwrap_or(Value::Null);
                let stamp_dir = session.list_changed_stamp_dir.clone();
                map.insert(server_id.to_string(), session);
                drop(map);
                // Ruling 1105/1132: stamp gen + optional method for Bun fs.watch wake.
                if list_changed {
                    mcp_write_list_changed_stamp(
                        &stamp_dir,
                        server_id,
                        generation,
                        method_owned.as_deref(),
                    );
                }
                mcp_ensure_list_changed_wake(server_id, stamp_dir);
                let phases = ledger.record_hermetic(effect_id);
                let verdict = reconcile(
                    &phases,
                    Some(HERMETIC_OBSERVE_RECEIPT_ID),
                    Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
                    Some(true),
                    None,
                    None,
                );
                return Ok(json!({
                    "verdict": verdict.as_str(),
                    "effectId": effect_id,
                    "phases": ["allow", "execute", "observe"],
                    "kind": "mcp.invoke",
                    "admission": "stdio-drained",
                    "serverId": server_id,
                    "toolName": tool_name,
                    "drainOnly": true,
                    "persisted": true,
                    "reused": true,
                    "listChanged": list_changed,
                    "listChangedGeneration": generation,
                    "listChangedMethod": list_changed_method,
                    "resultDigestStable": true,
                }));
            }
            Err(e) => {
                mcp_clear_list_changed_stamp(&session.list_changed_stamp_dir, server_id);
                mcp_stop_list_changed_wake(server_id);
                mcp_kill_child(&mut session.child);
                return Err(e);
            }
        }
    }

    // Reuse a persisted session when present (**996**). Always validate the
    // session key (argv, cwd, extra_env digest, and sandbox wrap state) even
    // when `command` is omitted so env/policy changes never reuse a stale child (A-32).
    {
        let mut map = match MCP_PERSISTENT_SESSIONS.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        if let Some(mut session) = map.remove(server_id) {
            let mut reuse = true;
            let effective_argv: &[String] = command.as_deref().unwrap_or(&session.original_argv);
            let (effective_cwd, wrap_ok) = if let Some(sandbox_root_str) = params
                .get("sandboxRoot")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                let root = Path::new(sandbox_root_str);
                let resolved_root = crate::guard::lexical_resolve(root).ok_or_else(|| {
                    mcp_kill_child(&mut session.child);
                    "HZ_PRECONDITION_FAILED: effect.execute mcp.invoke sandboxRoot could not be resolved"
                        .to_string()
                })?;
                let resolved_cwd = match mcp_cwd_from_spec(spec, root, &resolved_root) {
                    Ok(c) => c,
                    Err(e) => {
                        mcp_kill_child(&mut session.child);
                        return Err(e);
                    }
                };
                let wrap = effective_argv
                    .first()
                    .map(|p| {
                        hook_exec_sandbox_wrap_available()
                            && mcp_program_landlock_executable(Path::new(p), &resolved_root)
                    })
                    .unwrap_or(false);
                (resolved_cwd, wrap)
            } else {
                let wrap = effective_argv
                    .first()
                    .map(|p| {
                        hook_exec_sandbox_wrap_available()
                            && mcp_program_landlock_executable(Path::new(p), &session.cwd)
                    })
                    .unwrap_or(false);
                (session.cwd.clone(), wrap)
            };
            let key = mcp_argv_session_key(effective_argv, &effective_cwd, &extra_env, wrap_ok);
            if key != session.argv_key {
                mcp_kill_child(&mut session.child);
                reuse = false;
            }
            if reuse {
                match mcp_session_rpc(
                    &mut session,
                    tool_name,
                    &args,
                    shell_exec_timeout(),
                    list_only,
                    list_kind,
                ) {
                    Ok((result_json, result_text, list_changed)) => {
                        // Ruling 1100: advance sticky generation on RPC drain.
                        if list_changed {
                            session.list_changed_generation =
                                session.list_changed_generation.saturating_add(1);
                        }
                        let generation = session.list_changed_generation;
                        let method_owned = session.last_list_changed_method.clone();
                        let list_changed_method = method_owned
                            .clone()
                            .map(Value::String)
                            .unwrap_or(Value::Null);
                        let stamp_dir = session.list_changed_stamp_dir.clone();
                        map.insert(server_id.to_string(), session);
                        drop(map);
                        if list_changed {
                            mcp_write_list_changed_stamp(
                                &stamp_dir,
                                server_id,
                                generation,
                                method_owned.as_deref(),
                            );
                        }
                        mcp_ensure_list_changed_wake(server_id, stamp_dir);
                        let digest =
                            crate::canon::hex_encode(&Sha256::digest(result_text.as_bytes()));
                        let phases = ledger.record_hermetic(effect_id);
                        let verdict = reconcile(
                            &phases,
                            Some(HERMETIC_OBSERVE_RECEIPT_ID),
                            Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
                            Some(true),
                            None,
                            None,
                        );
                        let admission = if list_only {
                            "stdio-listed"
                        } else {
                            "stdio-executed"
                        };
                        return Ok(json!({
                            "verdict": verdict.as_str(),
                            "effectId": effect_id,
                            "phases": ["allow", "execute", "observe"],
                            "kind": "mcp.invoke",
                            "admission": admission,
                            "serverId": server_id,
                            "toolName": tool_name,
                            "listOnly": list_only,
                            "listKind": list_kind,
                            "persisted": true,
                            "reused": true,
                            "listChanged": list_changed,
                            "listChangedGeneration": generation,
                            "listChangedMethod": list_changed_method,
                            "result": result_json,
                            "resultDigest": digest,
                            "resultDigestStable": true,
                        }));
                    }
                    Err(e) => {
                        mcp_kill_child(&mut session.child);
                        return Err(e);
                    }
                }
            }
        }
    }

    if let Some(argv) = command {
        let sandbox_root = string_param(params, "sandboxRoot")?;
        let root = Path::new(&sandbox_root);
        let resolved_root = crate::guard::lexical_resolve(root).ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: effect.execute mcp.invoke sandboxRoot could not be resolved"
                .to_string()
        })?;
        let resolved_cwd = mcp_cwd_from_spec(spec, root, &resolved_root)?;
        if argv[0].contains('\0') {
            return Err(
                "HZ_PRECONDITION_FAILED: effect.execute mcp.invoke command program must not contain NUL"
                    .to_string(),
            );
        }
        let side_effect = crate::effect_evidence::classify_shell_argv_side_effect(&argv);
        if matches!(
            side_effect,
            crate::effect_evidence::ShellSideEffectClass::LikelyNet
        ) {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute mcp.invoke refuses unobserved {} command before spawn (never shell-net enforced)",
                crate::effect_evidence::shell_side_effect_class_label(side_effect)
            ));
        }
        // Prefer hz-sandbox-exec wrap when the program is under the sandbox or
        // Landlock system prefixes (/usr,/bin,…). User-local interpreters
        // (e.g. ~/.bun/bin/bun) cannot exec under those grants — run
        // unconfined with stream observation only (never shell-net enforced).
        let program_path = Path::new(&argv[0]);
        let wrap_ok = hook_exec_sandbox_wrap_available()
            && mcp_program_landlock_executable(program_path, &resolved_root);
        let (spawn_argv, sandbox_wrapped, sandbox_env_root) = if wrap_ok {
            let binary = crate::sandbox::resolve_sandbox_exec_binary().ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: mcp.invoke sandbox wrap resolved then vanished"
                    .to_string()
            })?;
            let mut wrapped = Vec::with_capacity(argv.len() + 1);
            wrapped.push(binary.to_string_lossy().into_owned());
            wrapped.push("--".to_string());
            wrapped.extend(argv.iter().cloned());
            (wrapped, true, Some(resolved_root.as_path()))
        } else {
            (argv.clone(), false, None)
        };
        // Replace any prior session for this server before a fresh spawn.
        let _ = mcp_session_drop(server_id);
        let (result_json, result_text, maybe_session, list_changed) = mcp_stdio_tools_call(
            &spawn_argv,
            &argv,
            &resolved_cwd,
            tool_name,
            &args,
            shell_exec_timeout(),
            sandbox_env_root,
            sandbox_wrapped,
            &extra_env,
            list_only,
            list_kind,
            persist,
        )?;
        let kept = maybe_session.is_some();
        // Ruling 1100/1134: surface sticky generation + method even on fresh spawn.
        let generation = maybe_session
            .as_ref()
            .map(|s| s.list_changed_generation)
            .unwrap_or(if list_changed { 1 } else { 0 });
        let mut spawn_method: Option<String> = maybe_session
            .as_ref()
            .and_then(|s| s.last_list_changed_method.clone());
        if let Some(mut session) = maybe_session {
            // Prefer sandboxRoot stamp dir (Bun kernelStateDir layout), not cwd.
            session.list_changed_stamp_dir = mcp_list_changed_stamp_dir(&resolved_root);
            let stamp_dir = session.list_changed_stamp_dir.clone();
            let gen = session.list_changed_generation;
            let method_owned = session.last_list_changed_method.clone();
            spawn_method = method_owned.clone();
            let mut map = match MCP_PERSISTENT_SESSIONS.lock() {
                Ok(g) => g,
                Err(e) => e.into_inner(),
            };
            map.insert(server_id.to_string(), session);
            drop(map);
            if gen > 0 {
                mcp_write_list_changed_stamp(
                    &stamp_dir,
                    server_id,
                    gen,
                    method_owned.as_deref(),
                );
            }
            // Ruling 1105: start idle drain wake for async list_changed.
            mcp_ensure_list_changed_wake(server_id, stamp_dir);
        }
        let digest = crate::canon::hex_encode(&Sha256::digest(result_text.as_bytes()));
        let phases = ledger.record_hermetic(effect_id);
        let verdict = reconcile(
            &phases,
            Some(HERMETIC_OBSERVE_RECEIPT_ID),
            Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
            Some(true),
            None,
            None,
        );
        let admission = if list_only {
            "stdio-listed"
        } else {
            "stdio-executed"
        };
        return Ok(json!({
            "verdict": verdict.as_str(),
            "effectId": effect_id,
            "phases": ["allow", "execute", "observe"],
            "kind": "mcp.invoke",
            "admission": admission,
            "serverId": server_id,
            "toolName": tool_name,
            "listOnly": list_only,
            "listKind": list_kind,
            "persisted": kept,
            "reused": false,
            "listChanged": list_changed,
            "listChangedGeneration": generation,
            "listChangedMethod": spawn_method.map(Value::String).unwrap_or(Value::Null),
            "result": result_json,
            "resultDigest": digest,
            "resultDigestStable": true,
            "sandboxExecWrapped": sandbox_wrapped,
        }));
    }

    let canonical = crate::canon::canonical_json(&json!({
        "kind": "mcp.invoke",
        "serverId": server_id,
        "toolName": tool_name,
        "args": args,
    }));
    let digest = crate::canon::hex_encode(&Sha256::digest(canonical.as_bytes()));
    let phases = ledger.record_hermetic(effect_id);
    let verdict = reconcile(
        &phases,
        Some(HERMETIC_OBSERVE_RECEIPT_ID),
        Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
        Some(true),
        None,
        None,
    );
    Ok(json!({
        "verdict": verdict.as_str(),
        "effectId": effect_id,
        "phases": ["allow", "execute", "observe"],
        "kind": "mcp.invoke",
        "admission": "metadata-admitted",
        "serverId": server_id,
        "toolName": tool_name,
        "resultDigest": digest,
        "resultDigestStable": true,
    }))
}

/// Max stdin bytes for `hook.exec` (hooks.json JSON-line protocol; **984**).
const HOOK_EXEC_STDIN_MAX: usize = 64 * 1024;

/// Optional UTF-8 stdin from `dispatch.spec.stdin` (**984**).
fn hook_stdin_from_spec(params: &Value) -> Result<Option<Vec<u8>>, String> {
    let spec = dispatch_spec(params)?;
    let Some(raw) = spec.get("stdin") else {
        return Ok(None);
    };
    let Some(text) = raw.as_str() else {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute hook.exec stdin must be a UTF-8 string"
                .to_string(),
        );
    };
    if text.len() > HOOK_EXEC_STDIN_MAX {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: effect.execute hook.exec stdin exceeds {HOOK_EXEC_STDIN_MAX} bytes"
        ));
    }
    Ok(Some(text.as_bytes().to_vec()))
}

/// Persisted detached preview child under EXTENDED (**1106**).
struct PreviewPersistentSession {
    child: Child,
    log_path: PathBuf,
}

static PREVIEW_PERSISTENT_SESSIONS: LazyLock<Mutex<HashMap<String, PreviewPersistentSession>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn preview_stamp_dir(sandbox_root: &Path) -> PathBuf {
    let legacy = sandbox_root.join(".hzcode");
    if legacy.is_dir() {
        return legacy.join("kernel").join("preview-sessions");
    }
    sandbox_root
        .join(".hz")
        .join("state")
        .join("kernel")
        .join("preview-sessions")
}

/// Persisted detached `process.spawn` under EXTENDED (**1220**).
struct ProcessSpawnPersistentSession {
    child: Child,
    stdin: ChildStdin,
    log_path: PathBuf,
}

static PROCESS_SPAWN_SESSIONS: LazyLock<Mutex<HashMap<String, ProcessSpawnPersistentSession>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn process_spawn_stamp_dir(sandbox_root: &Path) -> PathBuf {
    let legacy = sandbox_root.join(".hzcode");
    if legacy.is_dir() {
        return legacy.join("kernel").join("process-spawn-sessions");
    }
    sandbox_root
        .join(".hz")
        .join("state")
        .join("kernel")
        .join("process-spawn-sessions")
}

fn process_spawn_argv_from_spec(params: &Value) -> Result<Vec<String>, String> {
    let spec = dispatch_spec(params)?;
    let argv_val = spec.get("argv").and_then(|v| v.as_array()).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: effect.execute process.spawn requires dispatch.spec.argv (array)"
            .to_string()
    })?;
    if argv_val.is_empty() {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute process.spawn argv must be non-empty".to_string(),
        );
    }
    let mut out = Vec::with_capacity(argv_val.len());
    for (i, item) in argv_val.iter().enumerate() {
        let s = item.as_str().ok_or_else(|| {
            format!(
                "HZ_PRECONDITION_FAILED: effect.execute process.spawn spec.argv[{i}] must be a string"
            )
        })?;
        if s.is_empty() {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute process.spawn spec.argv[{i}] must be non-empty"
            ));
        }
        if s.bytes().any(|b| b == b'\0' || b == b'\n' || b == b'\r') {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute process.spawn spec.argv[{i}] must not contain control characters"
            ));
        }
        out.push(s.to_string());
    }
    Ok(out)
}

fn process_spawn_resolve_cwd(
    params: &Value,
    sandbox_root: &str,
) -> Result<(PathBuf, PathBuf), String> {
    let cwd_raw = shell_cwd_from_spec(params)?;
    let root = Path::new(sandbox_root);
    let resolved_cwd = match cwd_raw {
        None => crate::guard::lexical_resolve(root).ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: effect.execute process.spawn sandboxRoot could not be resolved"
                .to_string()
        })?,
        Some(ref raw) => {
            let candidate = candidate_read_path(root, raw);
            if !crate::guard::path_contained_in(root, &candidate) {
                return Err(
                    "HZ_PRECONDITION_FAILED: effect.execute process.spawn cwd must resolve inside sandboxRoot"
                        .to_string(),
                );
            }
            crate::guard::lexical_resolve(&candidate).ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: effect.execute process.spawn cwd could not be resolved"
                    .to_string()
            })?
        }
    };
    Ok((root.to_path_buf(), resolved_cwd))
}

/// Ruling **1223**: detach-only carve for `bun`/`node` runners that execute a
/// `.ts`/`.js`/`.mjs`/`.cjs` script (code_mode child). Wait-path still refuses
/// ArbitraryFs/`bun` — use this only with `wait:false`.
fn process_spawn_detach_runner_ok(argv: &[String]) -> bool {
    if argv.len() < 2 {
        return false;
    }
    let base = {
        let raw = &argv[0];
        let name = raw
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(raw)
            .to_ascii_lowercase();
        name.strip_suffix(".exe").unwrap_or(&name).to_string()
    };
    if base != "bun" && base != "node" {
        return false;
    }
    argv.iter().skip(1).any(|a| {
        let l = a.to_ascii_lowercase();
        l.ends_with(".ts") || l.ends_with(".js") || l.ends_with(".mjs") || l.ends_with(".cjs")
    })
}

fn process_spawn_preflight_argv(argv: &[String], wait: bool) -> Result<(), String> {
    if crate::effect_evidence::parse_reduced_shell_fs_mutate_argv(argv).is_some() {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute process.spawn refuses reduced FS-mutate argv; use shell.exec (ruling 1217)"
                .to_string(),
        );
    }
    let side_effect = crate::effect_evidence::classify_shell_argv_side_effect(argv);
    if matches!(
        side_effect,
        crate::effect_evidence::ShellSideEffectClass::ArbitraryFs
            | crate::effect_evidence::ShellSideEffectClass::LikelyNet
            | crate::effect_evidence::ShellSideEffectClass::Unknown
    ) {
        // Ruling 1223: detach bun/node script runners are OwnerLog-eligible.
        if !wait && process_spawn_detach_runner_ok(argv) {
            return Ok(());
        }
        return Err(format!(
            "HZ_PRECONDITION_FAILED: effect.execute process.spawn refuses unobserved {} argv before spawn (never shell-net enforced)",
            crate::effect_evidence::shell_side_effect_class_label(side_effect)
        ));
    }
    Ok(())
}

/// Ruling **1221**: merge caller `spec.env` into a detach spawn plan.
/// Allows `HZ_*` sandbox/code_mode keys and `HZ_CODEMODE_FRAME_KEY` only —
/// refuses secrets-shaped names and empty / control-bearing keys/values.
fn merge_process_spawn_detach_env(spawn_spec: &mut SpawnSpec, params: &Value) -> Result<(), String> {
    let Some(env_val) = dispatch_spec(params)?.get("env") else {
        return Ok(());
    };
    let obj = env_val.as_object().ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: effect.execute process.spawn spec.env must be an object".to_string()
    })?;
    if obj.len() > 32 {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute process.spawn spec.env exceeds 32 entries"
                .to_string(),
        );
    }
    for (key, value) in obj {
        if key.is_empty() || key.len() > 128 || key.bytes().any(|b| b == 0 || b == b'=' || b == b'\n') {
            return Err(
                "HZ_PRECONDITION_FAILED: effect.execute process.spawn spec.env key invalid".to_string(),
            );
        }
        let val = value.as_str().ok_or_else(|| {
            format!(
                "HZ_PRECONDITION_FAILED: effect.execute process.spawn spec.env[{key}] must be a string"
            )
        })?;
        if val.len() > 8 * 1024 || val.contains('\0') {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute process.spawn spec.env[{key}] value invalid"
            ));
        }
        let key_up = key.to_ascii_uppercase();
        let allowed = key_up.starts_with("HZ_")
            || key_up == "LANG"
            || key_up == "LC_ALL"
            || key_up == "TERM";
        if !allowed {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute process.spawn spec.env refuses key {key} (HZ_/LANG/TERM only; ruling 1221)"
            ));
        }
        // Refuse common secret-shaped HZ_ keys even if prefixed.
        if key_up.contains("SECRET")
            || key_up.contains("TOKEN")
            || key_up.contains("PASSWORD")
            || key_up.contains("API_KEY")
            || key_up.contains("PRIVATE")
            || key_up == "HZ_ANCHOR_KEY"
        {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: effect.execute process.spawn spec.env refuses secret-shaped key {key}"
            ));
        }
        // Override existing same key (sandbox wrap may have set HZ_SANDBOX_*).
        if let Some(slot) = spawn_spec.env.iter_mut().find(|(k, _)| k == key) {
            slot.1 = val.to_string();
        } else {
            spawn_spec.env.push((key.clone(), val.to_string()));
        }
    }
    Ok(())
}

/// P0-1 / rulings **1217**/**1220**: `process.spawn` under EXTENDED — OwnerLog
/// argv spawn. Default waits (1217). `spec.wait:false` detaches with stdin +
/// log-drained stdout/stderr and a `spawnId` registry (**1220**) toward
/// code_mode framed IPC. FS-mutate argv stays on `shell.exec`. Never shell-net
/// `enforced`.
fn execute_process_spawn(
    params: &Value,
    ledger: &mut HermeticEffectLedger,
    effect_id: &str,
) -> Result<Value, String> {
    let sandbox_root = string_param(params, "sandboxRoot")?;
    let wait = dispatch_spec(params)?
        .get("wait")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let argv = process_spawn_argv_from_spec(params)?;
    process_spawn_preflight_argv(&argv, wait)?;
    let (root, resolved_cwd) = process_spawn_resolve_cwd(params, &sandbox_root)?;
    let (mut spawn_spec, sandbox_wrapped, sandbox_wrap_reason, sandbox_exec_path) =
        shell_exec_spawn(&argv, &root, &resolved_cwd, None)?;
    // Ruling **1221**: optional spec.env for detach (code_mode frame key / sandbox
    // hints). Wait path ignores env — use shell.exec for one-shot scrubbed argv.
    if !wait {
        merge_process_spawn_detach_env(&mut spawn_spec, params)?;
        return execute_process_spawn_detach(
            ledger,
            effect_id,
            &root,
            &resolved_cwd,
            spawn_spec,
            sandbox_wrapped,
            sandbox_wrap_reason,
            sandbox_exec_path,
        );
    }
    let out = run_hardened_process(
        &spawn_spec,
        shell_exec_timeout_for_call(params),
        DRAIN_AFTER_EXIT,
        "effect.execute process.spawn",
    )?;
    let stdout_second = reread_captured_stream(&out.stdout);
    let stderr_second = reread_captured_stream(&out.stderr);
    let stdout_obs = crate::effect_evidence::observe_captured_stream_digest_with_second(
        &out.stdout,
        stdout_second.as_deref(),
    );
    let stderr_obs = crate::effect_evidence::observe_captured_stream_digest_with_second(
        &out.stderr,
        stderr_second.as_deref(),
    );
    let result_digest_stable =
        crate::effect_evidence::shell_exec_result_digest_stable(&stdout_obs, &stderr_obs);
    let phases = ledger.record_hermetic(effect_id);
    let verdict = reconcile(
        &phases,
        Some(HERMETIC_OBSERVE_RECEIPT_ID),
        Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
        Some(result_digest_stable),
        None,
        None,
    );
    let mut result = json!({
        "verdict": verdict.as_str(),
        "effectId": effect_id,
        "phases": ["allow", "execute", "observe"],
        "kind": "process.spawn",
        "admission": "process-spawned",
        "wait": true,
        "exitCode": out.exit_code,
        "resultDigestStable": result_digest_stable,
        "shellCwd": resolved_cwd.to_string_lossy(),
        "stdoutTruncated": out.stdout_truncated,
        "stderrTruncated": out.stderr_truncated,
        "sandboxExecWrapped": sandbox_wrapped,
        "sandboxExecWrapReason": sandbox_wrap_reason,
        "stdout": String::from_utf8_lossy(&out.stdout),
        "stderr": String::from_utf8_lossy(&out.stderr),
        "stdoutDoubleObserved": stdout_second.is_some(),
        "stderrDoubleObserved": stderr_second.is_some(),
    });
    if stdout_obs.observation_stable {
        if let Some(d) = stdout_obs.digest {
            result["stdoutDigest"] = json!(d);
        }
    }
    if stderr_obs.observation_stable {
        if let Some(d) = stderr_obs.digest {
            result["stderrDigest"] = json!(d);
        }
    }
    if let Some(path) = sandbox_exec_path {
        result["sandboxExecPath"] = json!(path);
    }
    Ok(result)
}

/// Ruling **1220**: detach `process.spawn` — keep stdin, drain stdout/stderr to a log.
#[allow(clippy::too_many_arguments)]
fn execute_process_spawn_detach(
    ledger: &mut HermeticEffectLedger,
    effect_id: &str,
    root: &Path,
    resolved_cwd: &Path,
    spawn_spec: SpawnSpec,
    sandbox_wrapped: bool,
    sandbox_wrap_reason: String,
    sandbox_exec_path: Option<String>,
) -> Result<Value, String> {
    let spawn_id = uuid::Uuid::new_v4().to_string();
    let short_id: String = spawn_id.chars().take(8).collect();
    let stamp = process_spawn_stamp_dir(root);
    fs::create_dir_all(&stamp).map_err(|e| {
        format!("HZ_PRECONDITION_FAILED: effect.execute process.spawn could not create session dir: {e}")
    })?;
    let log_path = stamp.join(format!("{short_id}.log"));
    fs::write(&log_path, []).map_err(|e| {
        format!("HZ_PRECONDITION_FAILED: effect.execute process.spawn could not create log: {e}")
    })?;
    let mut cmd = Command::new(&spawn_spec.program);
    cmd.args(&spawn_spec.args);
    cmd.current_dir(&spawn_spec.cwd);
    cmd.env_clear();
    for (k, v) in &spawn_spec.env {
        cmd.env(k, v);
    }
    cmd.stdin(Stdio::piped());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    let mut child = cmd.spawn().map_err(|e| {
        format!("HZ_PRECONDITION_FAILED: effect.execute process.spawn detach spawn failed: {e}")
    })?;
    let pid = child.id();
    let stdin = child.stdin.take().ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: effect.execute process.spawn detach missing stdin pipe".to_string()
    })?;
    let log_for_out = log_path.clone();
    let log_for_err = log_path.clone();
    if let Some(stdout) = child.stdout.take() {
        thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut file = match fs::OpenOptions::new().append(true).open(&log_for_out) {
                Ok(f) => f,
                Err(_) => return,
            };
            let mut line = String::new();
            while reader.read_line(&mut line).ok().unwrap_or(0) > 0 {
                let _ = file.write_all(line.as_bytes());
                let _ = file.flush();
                line.clear();
            }
        });
    }
    if let Some(stderr) = child.stderr.take() {
        thread::spawn(move || {
            let mut reader = BufReader::new(stderr);
            let mut file = match fs::OpenOptions::new().append(true).open(&log_for_err) {
                Ok(f) => f,
                Err(_) => return,
            };
            let mut line = String::new();
            while reader.read_line(&mut line).ok().unwrap_or(0) > 0 {
                let _ = file.write_all(line.as_bytes());
                let _ = file.flush();
                line.clear();
            }
        });
    }
    {
        let mut map = match PROCESS_SPAWN_SESSIONS.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        map.insert(
            short_id.clone(),
            ProcessSpawnPersistentSession {
                child,
                stdin,
                log_path: log_path.clone(),
            },
        );
    }
    let phases = ledger.record_hermetic(effect_id);
    let verdict = reconcile(
        &phases,
        Some(HERMETIC_OBSERVE_RECEIPT_ID),
        Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
        Some(true),
        None,
        None,
    );
    let mut result = json!({
        "verdict": verdict.as_str(),
        "effectId": effect_id,
        "phases": ["allow", "execute", "observe"],
        "kind": "process.spawn",
        "admission": "process-spawned-detach",
        "wait": false,
        "spawnId": short_id,
        "pid": pid,
        "logPath": log_path.to_string_lossy(),
        "shellCwd": resolved_cwd.to_string_lossy(),
        "sandboxExecWrapped": sandbox_wrapped,
        "sandboxExecWrapReason": sandbox_wrap_reason,
        "resultDigestStable": true,
    });
    if let Some(path) = sandbox_exec_path {
        result["sandboxExecPath"] = json!(path);
    }
    Ok(result)
}

/// Ruling **1220**: write stdin of a detached process.spawn session.
fn execute_process_spawn_write(
    params: &Value,
    ledger: &mut HermeticEffectLedger,
    effect_id: &str,
) -> Result<Value, String> {
    let spec = dispatch_spec(params)?;
    let spawn_id = spec
        .get("spawnId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: effect.execute process.spawn.write requires non-empty spec.spawnId"
                .to_string()
        })?;
    let input = spec.get("input").and_then(Value::as_str).unwrap_or("");
    if input.contains('\0') {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute process.spawn.write input must not contain NUL"
                .to_string(),
        );
    }
    if input.len() > 64 * 1024 {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute process.spawn.write input exceeds 64 KiB"
                .to_string(),
        );
    }
    let log_path = {
        let mut map = match PROCESS_SPAWN_SESSIONS.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        let session = map.get_mut(spawn_id).ok_or_else(|| {
            format!(
                "HZ_PRECONDITION_FAILED: effect.execute process.spawn.write unknown spawnId {spawn_id}"
            )
        })?;
        if !input.is_empty() {
            session.stdin.write_all(input.as_bytes()).map_err(|e| {
                format!("HZ_PRECONDITION_FAILED: effect.execute process.spawn.write failed: {e}")
            })?;
            session.stdin.flush().map_err(|e| {
                format!(
                    "HZ_PRECONDITION_FAILED: effect.execute process.spawn.write flush failed: {e}"
                )
            })?;
        }
        session.log_path.clone()
    };
    thread::sleep(Duration::from_millis(80));
    let output = fs::read_to_string(&log_path).unwrap_or_default();
    let phases = ledger.record_hermetic(effect_id);
    let verdict = reconcile(
        &phases,
        Some(HERMETIC_OBSERVE_RECEIPT_ID),
        Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
        Some(true),
        None,
        None,
    );
    Ok(json!({
        "verdict": verdict.as_str(),
        "effectId": effect_id,
        "phases": ["allow", "execute", "observe"],
        "kind": "process.spawn.write",
        "admission": "process-spawn-wrote",
        "spawnId": spawn_id,
        "output": output,
        "resultDigestStable": true,
    }))
}

/// Ruling **1222**: read drained log of a detached process.spawn session.
fn execute_process_spawn_read(
    params: &Value,
    ledger: &mut HermeticEffectLedger,
    effect_id: &str,
) -> Result<Value, String> {
    let spec = dispatch_spec(params)?;
    let spawn_id = spec
        .get("spawnId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: effect.execute process.spawn.read requires non-empty spec.spawnId"
                .to_string()
        })?;
    let since = spec
        .get("sinceOffset")
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let log_path = {
        let map = match PROCESS_SPAWN_SESSIONS.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        let session = map.get(spawn_id).ok_or_else(|| {
            format!(
                "HZ_PRECONDITION_FAILED: effect.execute process.spawn.read unknown spawnId {spawn_id}"
            )
        })?;
        session.log_path.clone()
    };
    let body = fs::read_to_string(&log_path).unwrap_or_default();
    let offset = since.min(body.len());
    let output = body[offset..].to_string();
    let next_offset = body.len();
    let phases = ledger.record_hermetic(effect_id);
    let verdict = reconcile(
        &phases,
        Some(HERMETIC_OBSERVE_RECEIPT_ID),
        Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
        Some(true),
        None,
        None,
    );
    Ok(json!({
        "verdict": verdict.as_str(),
        "effectId": effect_id,
        "phases": ["allow", "execute", "observe"],
        "kind": "process.spawn.read",
        "admission": "process-spawn-read",
        "spawnId": spawn_id,
        "output": output,
        "sinceOffset": offset,
        "nextOffset": next_offset,
        "resultDigestStable": true,
    }))
}

/// Ruling **1220**: close/kill a detached process.spawn session.
fn execute_process_spawn_close(
    params: &Value,
    ledger: &mut HermeticEffectLedger,
    effect_id: &str,
) -> Result<Value, String> {
    let spec = dispatch_spec(params)?;
    let spawn_id = spec
        .get("spawnId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: effect.execute process.spawn.close requires non-empty spec.spawnId"
                .to_string()
        })?;
    let mut session = {
        let mut map = match PROCESS_SPAWN_SESSIONS.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        map.remove(spawn_id).ok_or_else(|| {
            format!(
                "HZ_PRECONDITION_FAILED: effect.execute process.spawn.close unknown spawnId {spawn_id}"
            )
        })?
    };
    let _ = session.child.kill();
    let _ = session.child.wait();
    let phases = ledger.record_hermetic(effect_id);
    let verdict = reconcile(
        &phases,
        Some(HERMETIC_OBSERVE_RECEIPT_ID),
        Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
        Some(true),
        None,
        None,
    );
    Ok(json!({
        "verdict": verdict.as_str(),
        "effectId": effect_id,
        "phases": ["allow", "execute", "observe"],
        "kind": "process.spawn.close",
        "admission": "process-spawn-closed",
        "spawnId": spawn_id,
        "resultDigestStable": true,
    }))
}

/// P0-1 / ruling **1106**: detached preview.start under EXTENDED. Spawns
/// `bash -lc <command>` in a new session, redirects stdout/stderr to a log
/// under kernel state, returns pid without waiting. Likely-net refused; never
/// shell-net enforced. Ambient Bun spawnOwned stays refused under EffectHost-on.
fn execute_preview_start(
    params: &Value,
    ledger: &mut HermeticEffectLedger,
    effect_id: &str,
) -> Result<Value, String> {
    let sandbox_root = string_param(params, "sandboxRoot")?;
    let spec = dispatch_spec(params)?;
    let command = spec
        .get("command")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: effect.execute preview.start requires non-empty spec.command"
                .to_string()
        })?;
    if command.contains('\0') {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute preview.start command must not contain NUL"
                .to_string(),
        );
    }
    let root = Path::new(&sandbox_root);
    let resolved_root = crate::guard::lexical_resolve(root).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: effect.execute preview.start sandboxRoot could not be resolved"
            .to_string()
    })?;
    let cwd_raw = spec.get("cwd").and_then(Value::as_str);
    let resolved_cwd = match cwd_raw {
        None => resolved_root.clone(),
        Some(raw) => {
            let candidate = candidate_read_path(root, raw);
            if !crate::guard::path_contained_in(root, &candidate) {
                return Err(
                    "HZ_PRECONDITION_FAILED: effect.execute preview.start cwd must resolve inside sandboxRoot"
                        .to_string(),
                );
            }
            crate::guard::lexical_resolve(&candidate).ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: effect.execute preview.start cwd could not be resolved"
                    .to_string()
            })?
        }
    };
    let argv = vec!["bash".to_string(), "-lc".to_string(), command.to_string()];
    let side_effect = crate::effect_evidence::classify_shell_argv_side_effect(&argv);
    if matches!(
        side_effect,
        crate::effect_evidence::ShellSideEffectClass::LikelyNet
    ) {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: effect.execute preview.start refuses unobserved {} argv before spawn (never shell-net enforced)",
            crate::effect_evidence::shell_side_effect_class_label(side_effect)
        ));
    }
    let preview_id = uuid::Uuid::new_v4().to_string();
    let short_id: String = preview_id.chars().take(8).collect();
    let stamp = preview_stamp_dir(&resolved_root);
    fs::create_dir_all(&stamp).map_err(|e| {
        format!("HZ_PRECONDITION_FAILED: effect.execute preview.start could not create session dir: {e}")
    })?;
    let log_path = stamp.join(format!("{short_id}.log"));
    // Touch the log so Bun can watch it immediately.
    fs::write(&log_path, []).map_err(|e| {
        format!("HZ_PRECONDITION_FAILED: effect.execute preview.start could not create log: {e}")
    })?;
    let mut cmd = Command::new("bash");
    cmd.args(["-lc", command]);
    cmd.current_dir(&resolved_cwd);
    cmd.env_clear();
    cmd.env("PATH", shell_exec_path());
    cmd.env("HOME", resolved_cwd.to_string_lossy().as_ref());
    cmd.env("LANG", "C.UTF-8");
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    let mut child = cmd.spawn().map_err(|e| {
        format!("HZ_PRECONDITION_FAILED: effect.execute preview.start spawn failed: {e}")
    })?;
    let pid = child.id();
    // Drain pipes into the log with flush so URL lines appear without full-buffer delay.
    let log_for_out = log_path.clone();
    let log_for_err = log_path.clone();
    if let Some(stdout) = child.stdout.take() {
        thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut file = match fs::OpenOptions::new().append(true).open(&log_for_out) {
                Ok(f) => f,
                Err(_) => return,
            };
            let mut line = String::new();
            while reader.read_line(&mut line).ok().unwrap_or(0) > 0 {
                let _ = file.write_all(line.as_bytes());
                let _ = file.flush();
                line.clear();
            }
        });
    }
    if let Some(stderr) = child.stderr.take() {
        thread::spawn(move || {
            let mut reader = BufReader::new(stderr);
            let mut file = match fs::OpenOptions::new().append(true).open(&log_for_err) {
                Ok(f) => f,
                Err(_) => return,
            };
            let mut line = String::new();
            while reader.read_line(&mut line).ok().unwrap_or(0) > 0 {
                let _ = file.write_all(line.as_bytes());
                let _ = file.flush();
                line.clear();
            }
        });
    }
    {
        let mut map = match PREVIEW_PERSISTENT_SESSIONS.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        map.insert(
            short_id.clone(),
            PreviewPersistentSession {
                child,
                log_path: log_path.clone(),
            },
        );
    }
    let phases = ledger.record_hermetic(effect_id);
    let verdict = reconcile(
        &phases,
        Some(HERMETIC_OBSERVE_RECEIPT_ID),
        Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
        Some(true),
        None,
        None,
    );
    Ok(json!({
        "verdict": verdict.as_str(),
        "effectId": effect_id,
        "phases": ["allow", "execute", "observe"],
        "kind": "preview.start",
        "admission": "preview-started",
        "previewId": short_id,
        "pid": pid,
        "logPath": log_path.to_string_lossy(),
        "command": command,
        "shellCwd": resolved_cwd.to_string_lossy(),
        "resultDigestStable": true,
    }))
}

/// P0-1 / ruling **1106**: preview.stop under EXTENDED — kill persisted session.
fn execute_preview_stop(
    params: &Value,
    ledger: &mut HermeticEffectLedger,
    effect_id: &str,
) -> Result<Value, String> {
    let spec = dispatch_spec(params)?;
    let preview_id = spec
        .get("previewId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: effect.execute preview.stop requires non-empty spec.previewId"
                .to_string()
        })?;
    let mut map = match PREVIEW_PERSISTENT_SESSIONS.lock() {
        Ok(g) => g,
        Err(e) => e.into_inner(),
    };
    let Some(mut session) = map.remove(preview_id) else {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: effect.execute preview.stop unknown previewId {preview_id}"
        ));
    };
    #[cfg(unix)]
    {
        let pid = session.child.id() as i32;
        unsafe {
            let _ = libc::kill(-pid, libc::SIGTERM);
        }
        thread::sleep(Duration::from_millis(200));
        unsafe {
            let _ = libc::kill(-pid, libc::SIGKILL);
        }
    }
    let _ = session.child.kill();
    let _ = session.child.wait();
    let _ = fs::remove_file(&session.log_path);
    let phases = ledger.record_hermetic(effect_id);
    let verdict = reconcile(
        &phases,
        Some(HERMETIC_OBSERVE_RECEIPT_ID),
        Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
        Some(true),
        None,
        None,
    );
    Ok(json!({
        "verdict": verdict.as_str(),
        "effectId": effect_id,
        "phases": ["allow", "execute", "observe"],
        "kind": "preview.stop",
        "admission": "preview-stopped",
        "previewId": preview_id,
        "resultDigestStable": true,
    }))
}

/// Writer half for interactive shell_session input (**1116**–**1119**).
enum ShellSessionStdin {
    Pipe(ChildStdin),
    /// PTY master (native posix_openpt or util-linux `script` child stdin).
    #[allow(dead_code)]
    Pty(fs::File),
}

impl Write for ShellSessionStdin {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            Self::Pipe(p) => p.write(buf),
            Self::Pty(f) => f.write(buf),
        }
    }
    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Self::Pipe(p) => p.flush(),
            Self::Pty(f) => f.flush(),
        }
    }
}

/// Persisted interactive shell_session under EXTENDED (**1116**/**1118**/**1119**).
/// Prefer native posix_openpt PTY; else util-linux `script`; else piped bash -lc.
/// Never shell-net enforced.
struct ShellSessionPersistent {
    child: Child,
    stdin: ShellSessionStdin,
    log_path: PathBuf,
}

/// Ruling **1119**: open a posix_openpt master/slave pair (Linux/Unix).
#[cfg(unix)]
fn open_posix_pty_pair() -> Result<(std::os::fd::OwnedFd, std::os::fd::OwnedFd), String> {
    use std::ffi::CStr;
    use std::os::fd::{FromRawFd, OwnedFd};
    unsafe {
        let master = libc::posix_openpt(libc::O_RDWR | libc::O_NOCTTY);
        if master < 0 {
            return Err(format!(
                "posix_openpt failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        if libc::grantpt(master) != 0 {
            let e = std::io::Error::last_os_error();
            libc::close(master);
            return Err(format!("grantpt failed: {e}"));
        }
        if libc::unlockpt(master) != 0 {
            let e = std::io::Error::last_os_error();
            libc::close(master);
            return Err(format!("unlockpt failed: {e}"));
        }
        let slave_path = {
            #[cfg(target_os = "linux")]
            {
                let mut name = [0 as libc::c_char; 128];
                if libc::ptsname_r(master, name.as_mut_ptr(), name.len()) != 0 {
                    let e = std::io::Error::last_os_error();
                    libc::close(master);
                    return Err(format!("ptsname_r failed: {e}"));
                }
                CStr::from_ptr(name.as_ptr()).to_owned()
            }
            #[cfg(not(target_os = "linux"))]
            {
                static PTSNAME_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
                let _guard = PTSNAME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
                let ptr = libc::ptsname(master);
                if ptr.is_null() {
                    let e = std::io::Error::last_os_error();
                    libc::close(master);
                    return Err(format!("ptsname failed: {e}"));
                }
                CStr::from_ptr(ptr).to_owned()
            }
        };
        let slave = libc::open(slave_path.as_ptr(), libc::O_RDWR | libc::O_NOCTTY);
        if slave < 0 {
            let e = std::io::Error::last_os_error();
            libc::close(master);
            return Err(format!("open pty slave failed: {e}"));
        }
        Ok((OwnedFd::from_raw_fd(master), OwnedFd::from_raw_fd(slave)))
    }
}

fn drain_to_log(mut reader: impl Read + Send + 'static, log_path: PathBuf) {
    thread::spawn(move || {
        let mut file = match fs::OpenOptions::new().append(true).open(&log_path) {
            Ok(f) => f,
            Err(_) => return,
        };
        let mut buf = [0u8; 4096];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let _ = file.write_all(&buf[..n]);
                    let _ = file.flush();
                }
                Err(_) => break,
            }
        }
    });
}

static SHELL_SESSION_PERSISTENT: LazyLock<Mutex<HashMap<String, ShellSessionPersistent>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/* ----------------------- PTY daemon proxy (1318) ----------------------- */

fn pty_daemon_enabled() -> bool {
    std::env::var("HZ_PTY_DAEMON").map(|v| v.trim() == "1").unwrap_or(false)
}

fn pty_daemon_state_dir(sandbox_root: Option<&Path>) -> Option<PathBuf> {
    if let Ok(dir) = std::env::var("HZ_PTY_DAEMON_STATE_DIR") {
        let trimmed = dir.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    sandbox_root.and_then(|root| shell_session_stamp_dir(root).parent().map(Path::to_path_buf))
}

fn pty_daemon_secret(state_dir: &Path) -> Result<String, String> {
    let path = state_dir.join("pty-daemon.secret");
    if let Ok(existing) = std::fs::read_to_string(&path) {
        let trimmed = existing.trim().to_string();
        if !trimmed.is_empty() {
            return Ok(trimmed);
        }
    }
    let secret = uuid::Uuid::new_v4().simple().to_string();
    crate::permm::write_new(&path, secret.as_bytes())
        .map_err(|e| format!("HZ_PRECONDITION_FAILED: cannot persist pty-daemon secret: {e}"))?;
    Ok(secret)
}

#[cfg(unix)]
fn ensure_pty_daemon(state_dir: &Path) -> Result<PathBuf, String> {
    use std::os::unix::net::UnixStream;
    use std::os::unix::process::CommandExt;
    let socket = state_dir.join("pty-daemon.sock");
    if UnixStream::connect(&socket).is_ok() {
        return Ok(socket);
    }
    let secret = pty_daemon_secret(state_dir)?;
    let bin = match std::env::var("HZ_PTY_DAEMON_BIN") {
        Ok(v) if !v.trim().is_empty() => PathBuf::from(v.trim()),
        _ => std::env::current_exe()
            .map_err(|e| format!("HZ_PRECONDITION_FAILED: cannot locate current exe for pty-daemon: {e}"))?
            .with_file_name("hz-pty-daemon"),
    };
    if !bin.exists() {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: effect.execute shell_session via pty-daemon: daemon binary missing at {} (set HZ_PTY_DAEMON_BIN)",
            bin.display()
        ));
    }
    let mut cmd = Command::new(&bin);
    cmd.arg("--state-dir")
        .arg(state_dir)
        .env("HZ_PTY_DAEMON_SECRET", &secret)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    cmd.spawn()
        .map_err(|e| format!("HZ_PRECONDITION_FAILED: cannot spawn hz-pty-daemon: {e}"))?;
    for _ in 0..30 {
        if UnixStream::connect(&socket).is_ok() {
            return Ok(socket);
        }
        thread::sleep(Duration::from_millis(100));
    }
    Err(
        "HZ_PRECONDITION_FAILED: effect.execute shell_session via pty-daemon: daemon socket never came up"
            .to_string(),
    )
}

#[cfg(windows)]
fn pty_daemon_pipe_name(state_dir: &Path) -> Option<String> {
    let text = std::fs::read_to_string(state_dir.join("pty-daemon.json")).ok()?;
    let v: Value = serde_json::from_str(&text).ok()?;
    v.get("pipe").and_then(Value::as_str).map(str::to_string)
}

#[cfg(windows)]
fn pty_daemon_connect(pipe_name: &str) -> Result<std::fs::File, String> {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::FromRawHandle;
    let wide: Vec<u16> = std::ffi::OsString::from(pipe_name)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    loop {
        let handle = unsafe {
            windows_sys::Win32::Storage::FileSystem::CreateFileW(
                wide.as_ptr(),
                0x8000_0000 | 0x4000_0000, // GENERIC_READ | GENERIC_WRITE
                0,
                std::ptr::null_mut(),
                windows_sys::Win32::Storage::FileSystem::OPEN_EXISTING,
                0,
                std::ptr::null_mut(),
            )
        };
        if !handle.is_null() && handle != windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE {
            return Ok(unsafe { std::fs::File::from_raw_handle(handle as _) });
        }
        // 231 = ERROR_PIPE_BUSY: server instance exists but busy; retry.
        match std::io::Error::last_os_error().raw_os_error() {
            Some(231) => {
                thread::sleep(Duration::from_millis(50));
                continue;
            }
            _ => {
                return Err(format!(
                    "connect failed: {}",
                    std::io::Error::last_os_error()
                ))
            }
        }
    }
}

#[cfg(windows)]
fn ensure_pty_daemon(state_dir: &Path) -> Result<PathBuf, String> {
    // Returns the state dir (pipe name is discovered from pty-daemon.json).
    if let Some(pipe) = pty_daemon_pipe_name(state_dir) {
        if let Ok(file) = pty_daemon_connect(&pipe) {
            drop(file);
            return Ok(state_dir.to_path_buf());
        }
    }
    let secret = pty_daemon_secret(state_dir)?;
    let bin = match std::env::var("HZ_PTY_DAEMON_BIN") {
        Ok(v) if !v.trim().is_empty() => PathBuf::from(v.trim()),
        _ => std::env::current_exe()
            .map_err(|e| format!("HZ_PRECONDITION_FAILED: cannot locate current exe for pty-daemon: {e}"))?
            .with_file_name("hz-pty-daemon.exe"),
    };
    if !bin.exists() {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: effect.execute shell_session via pty-daemon: daemon binary missing at {} (set HZ_PTY_DAEMON_BIN)",
            bin.display()
        ));
    }
    Command::new(&bin)
        .arg("--state-dir")
        .arg(state_dir)
        .env("HZ_PTY_DAEMON_SECRET", &secret)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("HZ_PRECONDITION_FAILED: cannot spawn hz-pty-daemon: {e}"))?;
    for _ in 0..30 {
        if let Some(pipe) = pty_daemon_pipe_name(state_dir) {
            if let Ok(file) = pty_daemon_connect(&pipe) {
                drop(file);
                return Ok(state_dir.to_path_buf());
            }
        }
        thread::sleep(Duration::from_millis(100));
    }
    Err(
        "HZ_PRECONDITION_FAILED: effect.execute shell_session via pty-daemon: daemon pipe never came up"
            .to_string(),
    )
}

#[cfg(not(any(unix, windows)))]
fn ensure_pty_daemon(_state_dir: &Path) -> Result<PathBuf, String> {
    Err(
        "HZ_PRECONDITION_FAILED: effect.execute shell_session via pty-daemon requires unix socket or win32 named pipe"
            .to_string(),
    )
}

#[cfg(unix)]
fn pty_daemon_rpc(
    state_dir: &Path,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    use std::io::{BufRead, BufReader, Write as _};
    use std::os::unix::net::UnixStream;
    let socket = ensure_pty_daemon(state_dir)?;
    let secret = pty_daemon_secret(state_dir)?;
    let mut stream = UnixStream::connect(&socket)
        .map_err(|e| format!("HZ_PRECONDITION_FAILED: pty-daemon connect failed: {e}"))?;
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .map_err(|e| format!("HZ_PRECONDITION_FAILED: pty-daemon timeout setup failed: {e}"))?;
    let mut reader = BufReader::new(
        stream
            .try_clone()
            .map_err(|e| format!("HZ_PRECONDITION_FAILED: pty-daemon clone failed: {e}"))?,
    );
    writeln!(
        stream,
        "{}",
        json!({ "id": 1, "method": "hello", "params": { "secret": secret } })
    )
    .map_err(|e| format!("HZ_PRECONDITION_FAILED: pty-daemon hello failed: {e}"))?;
    let mut line = String::new();
    reader
        .read_line(&mut line)
        .map_err(|e| format!("HZ_PRECONDITION_FAILED: pty-daemon hello read failed: {e}"))?;
    let hello: Value = serde_json::from_str(line.trim())
        .map_err(|e| format!("HZ_PRECONDITION_FAILED: pty-daemon hello bad reply: {e}"))?;
    if hello.get("error").is_some() {
        return Err("HZ_PRECONDITION_FAILED: pty-daemon hello unauthorized".to_string());
    }
    writeln!(stream, "{}", json!({ "id": 2, "method": method, "params": params }))
        .map_err(|e| format!("HZ_PRECONDITION_FAILED: pty-daemon {method} send failed: {e}"))?;
    line.clear();
    reader
        .read_line(&mut line)
        .map_err(|e| format!("HZ_PRECONDITION_FAILED: pty-daemon {method} read failed: {e}"))?;
    let reply: Value = serde_json::from_str(line.trim())
        .map_err(|e| format!("HZ_PRECONDITION_FAILED: pty-daemon {method} bad reply: {e}"))?;
    if let Some(err) = reply.get("error").and_then(Value::as_str) {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: effect.execute shell_session.{method} via pty-daemon: {err}"
        ));
    }
    reply
        .get("result")
        .cloned()
        .ok_or_else(|| "HZ_PRECONDITION_FAILED: pty-daemon reply missing result".to_string())
}

#[cfg(windows)]
fn read_win32_pipe_line_timeout(
    stream: &mut std::fs::File,
    carry: &mut Vec<u8>,
    timeout: Duration,
    max_bytes: usize,
) -> Result<String, String> {
    use std::io::Read as _;
    use std::os::windows::io::AsRawHandle;
    let handle = stream.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE;
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(pos) = carry.iter().position(|&b| b == b'\n') {
            let line_bytes: Vec<u8> = carry.drain(..=pos).collect();
            return String::from_utf8(line_bytes).map_err(|e| format!("invalid utf-8: {e}"));
        }
        if carry.len() > max_bytes {
            return Err(format!("reply exceeds {max_bytes} byte cap"));
        }
        let mut avail: u32 = 0;
        let ok = unsafe {
            windows_sys::Win32::System::Pipes::PeekNamedPipe(
                handle,
                std::ptr::null_mut(),
                0,
                std::ptr::null_mut(),
                &mut avail,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            let err = std::io::Error::last_os_error();
            if !carry.is_empty() && matches!(err.raw_os_error(), Some(109) | Some(233)) {
                let line_bytes = std::mem::take(carry);
                return String::from_utf8(line_bytes).map_err(|e| format!("invalid utf-8: {e}"));
            }
            return Err(format!("pipe peek failed: {err}"));
        }
        if avail > 0 {
            let to_read = (avail as usize).min(4096);
            let mut buf = vec![0u8; to_read];
            let n = stream
                .read(&mut buf)
                .map_err(|e| format!("pipe read failed: {e}"))?;
            if n == 0 {
                if carry.is_empty() {
                    return Err("pipe closed before reply".to_string());
                }
                let line_bytes = std::mem::take(carry);
                return String::from_utf8(line_bytes).map_err(|e| format!("invalid utf-8: {e}"));
            }
            carry.extend_from_slice(&buf[..n]);
            continue;
        }
        if Instant::now() >= deadline {
            return Err(format!("read timed out after {}ms", timeout.as_millis()));
        }
        thread::sleep(Duration::from_millis(5));
    }
}

#[cfg(windows)]
fn pty_daemon_rpc(state_dir: &Path, method: &str, params: Value) -> Result<Value, String> {
    use std::io::Write as _;
    const RPC_READ_TIMEOUT: Duration = Duration::from_secs(10);
    const RPC_MAX_LINE_BYTES: usize = 2 * 1024 * 1024;
    ensure_pty_daemon(state_dir)?;
    let secret = pty_daemon_secret(state_dir)?;
    let pipe = pty_daemon_pipe_name(state_dir).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: pty-daemon pipe name undiscoverable (pty-daemon.json)".to_string()
    })?;
    let mut stream = pty_daemon_connect(&pipe)
        .map_err(|e| format!("HZ_PRECONDITION_FAILED: pty-daemon connect failed: {e}"))?;
    let mut carry = Vec::new();
    writeln!(
        stream,
        "{}",
        json!({ "id": 1, "method": "hello", "params": { "secret": secret } })
    )
    .map_err(|e| format!("HZ_PRECONDITION_FAILED: pty-daemon hello failed: {e}"))?;
    let _ = stream.flush();
    let line = read_win32_pipe_line_timeout(&mut stream, &mut carry, RPC_READ_TIMEOUT, RPC_MAX_LINE_BYTES)
        .map_err(|e| format!("HZ_PRECONDITION_FAILED: pty-daemon hello read failed: {e}"))?;
    let hello: Value = serde_json::from_str(line.trim())
        .map_err(|e| format!("HZ_PRECONDITION_FAILED: pty-daemon hello bad reply: {e}"))?;
    if hello.get("error").is_some() {
        return Err("HZ_PRECONDITION_FAILED: pty-daemon hello unauthorized".to_string());
    }
    writeln!(stream, "{}", json!({ "id": 2, "method": method, "params": params }))
        .map_err(|e| format!("HZ_PRECONDITION_FAILED: pty-daemon {method} send failed: {e}"))?;
    let _ = stream.flush();
    let line = read_win32_pipe_line_timeout(&mut stream, &mut carry, RPC_READ_TIMEOUT, RPC_MAX_LINE_BYTES)
        .map_err(|e| format!("HZ_PRECONDITION_FAILED: pty-daemon {method} read failed: {e}"))?;
    let reply: Value = serde_json::from_str(line.trim())
        .map_err(|e| format!("HZ_PRECONDITION_FAILED: pty-daemon {method} bad reply: {e}"))?;
    if let Some(err) = reply.get("error").and_then(Value::as_str) {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: effect.execute shell_session.{method} via pty-daemon: {err}"
        ));
    }
    reply
        .get("result")
        .cloned()
        .ok_or_else(|| "HZ_PRECONDITION_FAILED: pty-daemon reply missing result".to_string())
}

#[cfg(not(any(unix, windows)))]
fn pty_daemon_rpc(_state_dir: &Path, _method: &str, _params: Value) -> Result<Value, String> {
    Err(
        "HZ_PRECONDITION_FAILED: effect.execute shell_session via pty-daemon requires unix socket or win32 named pipe"
            .to_string(),
    )
}

/// Minimal standard-alphabet base64 decode for daemon ring reads (1318).
fn b64_decode(text: &str) -> Vec<u8> {
    fn val(c: u8) -> u32 {
        match c {
            b'A'..=b'Z' => (c - b'A') as u32,
            b'a'..=b'z' => (c - b'a' + 26) as u32,
            b'0'..=b'9' => (c - b'0' + 52) as u32,
            b'+' => 62,
            b'/' => 63,
            _ => 0,
        }
    }
    let bytes: Vec<u8> = text.bytes().filter(|b| *b != b'=').collect();
    let mut out = Vec::new();
    for chunk in bytes.chunks(4) {
        let mut n: u32 = 0;
        for (i, c) in chunk.iter().enumerate() {
            n |= val(*c) << (18 - 6 * i);
        }
        out.push((n >> 16) as u8);
        if chunk.len() > 2 {
            out.push((n >> 8) as u8);
        }
        if chunk.len() > 3 {
            out.push(n as u8);
        }
    }
    out
}

fn pty_daemon_read_output(state_dir: &Path, session_id: &str) -> Result<String, String> {
    let read = pty_daemon_rpc(
        state_dir,
        "read",
        json!({ "sessionId": session_id, "afterOffset": 0 }),
    )?;
    let encoded = read.get("dataB64").and_then(Value::as_str).unwrap_or("");
    Ok(String::from_utf8_lossy(&b64_decode(encoded)).to_string())
}

fn shell_session_stamp_dir(sandbox_root: &Path) -> PathBuf {
    let legacy = sandbox_root.join(".hzcode");
    if legacy.is_dir() {
        return legacy.join("kernel").join("shell-sessions");
    }
    sandbox_root
        .join(".hz")
        .join("state")
        .join("kernel")
        .join("shell-sessions")
}

/// P0-1 / rulings **1116**/**1118**/**1119**/**1210**: shell_session.start under EXTENDED.
/// Prefer native posix_openpt (**1119**, unix only), else util-linux `script` (**1118**),
/// else piped bash -lc (**1116**). Windows has no ConPTY/posix_openpt OwnerLog — piped
/// only (**1210**). `HZ_NO_PTY=1` or `HZ_PTY_BACKEND=pipe` forces piped.
/// `HZ_PTY_BACKEND=script` skips native. Likely-net refused; never shell-net enforced.
fn execute_shell_session_start(
    params: &Value,
    ledger: &mut HermeticEffectLedger,
    effect_id: &str,
) -> Result<Value, String> {
    let sandbox_root = string_param(params, "sandboxRoot")?;
    let spec = dispatch_spec(params)?;
    let command = spec
        .get("command")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: effect.execute shell_session.start requires non-empty spec.command"
                .to_string()
        })?;
    if command.contains('\0') {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute shell_session.start command must not contain NUL"
                .to_string(),
        );
    }
    let root = Path::new(&sandbox_root);
    let resolved_root = crate::guard::lexical_resolve(root).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: effect.execute shell_session.start sandboxRoot could not be resolved"
            .to_string()
    })?;
    let cwd_raw = spec.get("cwd").and_then(Value::as_str);
    let resolved_cwd = match cwd_raw {
        None => resolved_root.clone(),
        Some(raw) => {
            let candidate = candidate_read_path(root, raw);
            if !crate::guard::path_contained_in(root, &candidate) {
                return Err(
                    "HZ_PRECONDITION_FAILED: effect.execute shell_session.start cwd must resolve inside sandboxRoot"
                        .to_string(),
                );
            }
            crate::guard::lexical_resolve(&candidate).ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: effect.execute shell_session.start cwd could not be resolved"
                    .to_string()
            })?
        }
    };
    let argv = vec!["bash".to_string(), "-lc".to_string(), command.to_string()];
    let side_effect = crate::effect_evidence::classify_shell_argv_side_effect(&argv);
    if matches!(
        side_effect,
        crate::effect_evidence::ShellSideEffectClass::LikelyNet
    ) {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: effect.execute shell_session.start refuses unobserved {} argv before spawn (never shell-net enforced)",
            crate::effect_evidence::shell_side_effect_class_label(side_effect)
        ));
    }
    {
        let map = match SHELL_SESSION_PERSISTENT.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        if map.len() >= 4 {
            return Err(
                "HZ_PRECONDITION_FAILED: effect.execute shell_session.start session limit reached (4)"
                    .to_string(),
            );
        }
    }
    let session_id = uuid::Uuid::new_v4().to_string();
    let short_id: String = session_id.chars().take(8).collect();
    let stamp = shell_session_stamp_dir(&resolved_root);
    fs::create_dir_all(&stamp).map_err(|e| {
        format!("HZ_PRECONDITION_FAILED: effect.execute shell_session.start could not create session dir: {e}")
    })?;
    let log_path = stamp.join(format!("{short_id}.log"));
    fs::write(&log_path, []).map_err(|e| {
        format!("HZ_PRECONDITION_FAILED: effect.execute shell_session.start could not create log: {e}")
    })?;

    let no_pty = std::env::var("HZ_NO_PTY")
        .map(|v| v.trim() == "1")
        .unwrap_or(false);
    let backend_pref = std::env::var("HZ_PTY_BACKEND")
        .ok()
        .map(|v| v.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let force_pipe = no_pty || backend_pref.as_deref() == Some("pipe");
    let prefer_script = backend_pref.as_deref() == Some("script");
    // Ruling **1120**: optional cols/rows for native PTY winsize (default 80x24).
    let cols = clamp_pty_dim(spec.get("cols").and_then(Value::as_u64), 80);
    let rows = clamp_pty_dim(spec.get("rows").and_then(Value::as_u64), 24);

    // Ruling **1318**: daemon proxy — the session lives in hz-pty-daemon
    // and survives this kernel process.
    if pty_daemon_enabled() {
        let state_dir = pty_daemon_state_dir(Some(&resolved_root)).ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: effect.execute shell_session.start via pty-daemon: no daemon state dir"
                .to_string()
        })?;
        let created = pty_daemon_rpc(
            &state_dir,
            "create",
            json!({
                "sessionId": short_id,
                "command": command,
                "cwd": resolved_cwd.to_string_lossy(),
                "cols": cols,
                "rows": rows,
            }),
        )?;
        thread::sleep(Duration::from_millis(80));
        let output = pty_daemon_read_output(&state_dir, &short_id).unwrap_or_default();
        let backend = created.get("backend").and_then(Value::as_str).unwrap_or("").to_string();
        let phases = ledger.record_hermetic(effect_id);
        let verdict = reconcile(
            &phases,
            Some(HERMETIC_OBSERVE_RECEIPT_ID),
            Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
            Some(true),
            None,
            Some(true),
        );
        return Ok(json!({
            "verdict": verdict.as_str(),
            "effectId": effect_id,
            "phases": ["allow", "execute", "observe"],
            "kind": "shell_session.start",
            "admission": "shell-session-started",
            "sessionId": short_id,
            "pid": created.get("pid"),
            "logPath": state_dir.join("pty-sessions").join(format!("{short_id}.log")).to_string_lossy(),
            "command": command,
            "output": output,
            "pty": backend == "posix_openpt" || backend == "conpty",
            "ptyBackend": backend,
            "ptyDaemon": true,
            "cols": cols,
            "rows": rows,
            "winsizeApplied": backend == "posix_openpt" || backend == "conpty",
            "sigwinchSent": false,
            "shellCwd": resolved_cwd.to_string_lossy(),
            "resultDigestStable": true,
        }));
    }
    let (child, stdin, pty, pty_backend, sigwinch_sent) = spawn_shell_session_child(
        command,
        &resolved_cwd,
        &log_path,
        force_pipe,
        prefer_script,
        cols,
        rows,
    )?;
    let pid = child.id();
    let winsize_applied = pty_backend == json!("posix_openpt");
    {
        let mut map = match SHELL_SESSION_PERSISTENT.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        map.insert(
            short_id.clone(),
            ShellSessionPersistent {
                child,
                stdin,
                log_path: log_path.clone(),
            },
        );
    }
    // Brief settle so initial prompt/output can land.
    thread::sleep(Duration::from_millis(50));
    let output = fs::read_to_string(&log_path).unwrap_or_default();
    let phases = ledger.record_hermetic(effect_id);
    let verdict = reconcile(
        &phases,
        Some(HERMETIC_OBSERVE_RECEIPT_ID),
        Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
        Some(true),
        None,
        None,
    );
    Ok(json!({
        "verdict": verdict.as_str(),
        "effectId": effect_id,
        "phases": ["allow", "execute", "observe"],
        "kind": "shell_session.start",
        "admission": "shell-session-started",
        "sessionId": short_id,
        "pid": pid,
        "logPath": log_path.to_string_lossy(),
        "command": command,
        "output": output,
        "pty": pty,
        "ptyBackend": pty_backend,
        "cols": cols,
        "rows": rows,
        "winsizeApplied": winsize_applied,
        "sigwinchSent": sigwinch_sent,
        "shellCwd": resolved_cwd.to_string_lossy(),
        "resultDigestStable": true,
    }))
}

fn shell_session_base_command(command: &str, resolved_cwd: &Path) -> Command {
    let mut cmd = Command::new("bash");
    cmd.args(["-lc", command]);
    cmd.current_dir(resolved_cwd);
    cmd.env_clear();
    cmd.env("PATH", shell_exec_path());
    cmd.env("HOME", resolved_cwd.to_string_lossy().as_ref());
    cmd.env("LANG", "C.UTF-8");
    cmd.env("PAGER", "cat");
    cmd.env("GIT_PAGER", "cat");
    cmd
}

fn spawn_shell_session_piped(
    command: &str,
    resolved_cwd: &Path,
    log_path: &Path,
    script_path: Option<PathBuf>,
) -> Result<(Child, ShellSessionStdin, bool, Value), String> {
    let use_script = script_path.is_some();
    let mut cmd = if let Some(script) = script_path.as_ref() {
        let mut c = Command::new(script);
        c.args(["-qec", command, "/dev/null"]);
        c.current_dir(resolved_cwd);
        c.env_clear();
        c.env("PATH", shell_exec_path());
        c.env("HOME", resolved_cwd.to_string_lossy().as_ref());
        c.env("LANG", "C.UTF-8");
        c.env("PAGER", "cat");
        c.env("GIT_PAGER", "cat");
        c
    } else {
        shell_session_base_command(command, resolved_cwd)
    };
    cmd.stdin(Stdio::piped());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    let mut spawned = cmd.spawn().map_err(|e| {
        format!("HZ_PRECONDITION_FAILED: effect.execute shell_session.start spawn failed: {e}")
    })?;
    let pipe_stdin = spawned.stdin.take().ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: effect.execute shell_session.start stdin pipe missing".to_string()
    })?;
    if let Some(stdout) = spawned.stdout.take() {
        drain_to_log(stdout, log_path.to_path_buf());
    }
    if let Some(stderr) = spawned.stderr.take() {
        drain_to_log(stderr, log_path.to_path_buf());
    }
    let (pty, backend) = if use_script {
        (true, json!("script"))
    } else {
        (false, Value::Null)
    };
    Ok((spawned, ShellSessionStdin::Pipe(pipe_stdin), pty, backend))
}

/// Ruling **1210**: winsize clamp is platform-shared; native PTY apply stays unix-only.
fn clamp_pty_dim(raw: Option<u64>, default: u16) -> u16 {
    let n = raw.unwrap_or(u64::from(default));
    if n == 0 {
        return default;
    }
    u16::try_from(n.min(512)).unwrap_or(default)
}

#[cfg(unix)]
fn apply_pty_winsize(master_fd: std::os::fd::RawFd, cols: u16, rows: u16) -> Result<(), String> {
    let mut ws = libc::winsize {
        ws_row: rows,
        ws_col: cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    let rc = unsafe { libc::ioctl(master_fd, libc::TIOCSWINSZ, &mut ws as *mut _) };
    if rc == -1 {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: effect.execute shell_session.start TIOCSWINSZ failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(())
}

/// SIGWINCH the child's process group, tolerating the start race:
/// the child calls `setsid()` in pre_exec, but the parent can reach
/// `kill(-pid)` before that completes (ESRCH) — under load (parallel
/// test hosts) that window can exceed 250ms, hence 200 x 10ms with
/// immediate exit on first success. Other errors stop retrying.
#[cfg(unix)]
fn sigwinch_process_group(pid: i32) -> bool {
    if pid <= 0 {
        return false;
    }
    for attempt in 0..200 {
        let rc = unsafe { libc::kill(-pid, libc::SIGWINCH) };
        if rc == 0 {
            return true;
        }
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() != Some(libc::ESRCH) {
            return false;
        }
        if attempt + 1 < 200 {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
    false
}

#[cfg(unix)]
fn spawn_shell_session_native_pty(
    command: &str,
    resolved_cwd: &Path,
    log_path: &Path,
    cols: u16,
    rows: u16,
) -> Result<(Child, ShellSessionStdin, bool, Value, bool), String> {
    use std::os::fd::{AsRawFd, FromRawFd, IntoRawFd};
    use std::os::unix::process::CommandExt;
    let (master, slave) = open_posix_pty_pair()?;
    let slave_fd = slave.as_raw_fd();
    let in_fd = unsafe { libc::dup(slave_fd) };
    let out_fd = unsafe { libc::dup(slave_fd) };
    let err_fd = unsafe { libc::dup(slave_fd) };
    if in_fd < 0 || out_fd < 0 || err_fd < 0 {
        return Err("HZ_PRECONDITION_FAILED: effect.execute shell_session.start dup pty slave failed".to_string());
    }
    let mut cmd = shell_session_base_command(command, resolved_cwd);
    cmd.env("TERM", "xterm");
    unsafe {
        cmd.stdin(Stdio::from_raw_fd(in_fd));
        cmd.stdout(Stdio::from_raw_fd(out_fd));
        cmd.stderr(Stdio::from_raw_fd(err_fd));
        cmd.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            if libc::ioctl(0, libc::TIOCSCTTY as _, 0) == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let spawned = cmd.spawn().map_err(|e| {
        format!("HZ_PRECONDITION_FAILED: effect.execute shell_session.start native pty spawn failed: {e}")
    })?;
    drop(slave);
    let master_fd = master.into_raw_fd();
    // Ruling **1120**: apply winsize on the native PTY master before draining.
    apply_pty_winsize(master_fd, cols, rows)?;
    // Ruling **1128**: SIGWINCH the new process group after start winsize
    // (same notify path as resize **1124**).
    let pid = spawned.id() as i32;
    let sigwinch_sent = sigwinch_process_group(pid);
    let master_read = unsafe { fs::File::from_raw_fd(libc::dup(master_fd)) };
    let master_write = unsafe { fs::File::from_raw_fd(master_fd) };
    drain_to_log(master_read, log_path.to_path_buf());
    Ok((
        spawned,
        ShellSessionStdin::Pty(master_write),
        true,
        json!("posix_openpt"),
        sigwinch_sent,
    ))
}

#[cfg(not(unix))]
#[allow(dead_code)]
fn spawn_shell_session_native_pty(
    _command: &str,
    _resolved_cwd: &Path,
    _log_path: &Path,
    _cols: u16,
    _rows: u16,
) -> Result<(Child, ShellSessionStdin, bool, Value, bool), String> {
    Err(
        "HZ_PRECONDITION_FAILED: effect.execute shell_session.start native PTY requires unix posix_openpt"
            .to_string(),
    )
}

#[allow(unused_variables)]
fn spawn_shell_session_child(
    command: &str,
    resolved_cwd: &Path,
    log_path: &Path,
    force_pipe: bool,
    prefer_script: bool,
    cols: u16,
    rows: u16,
) -> Result<(Child, ShellSessionStdin, bool, Value, bool), String> {
    // Ruling **1210**: Windows has no ConPTY/posix_openpt OwnerLog — always piped.
    #[cfg(not(unix))]
    let force_pipe = true;
    #[cfg(not(unix))]
    let _ = (prefer_script, cols, rows);
    if force_pipe {
        let (c, s, p, b) = spawn_shell_session_piped(command, resolved_cwd, log_path, None)?;
        return Ok((c, s, p, b, false));
    }
    #[cfg(unix)]
    if !prefer_script {
        if let Ok(native) =
            spawn_shell_session_native_pty(command, resolved_cwd, log_path, cols, rows)
        {
            return Ok(native);
        }
    }
    let script = which_in_path("script");
    if script.is_some() {
        let (c, s, p, b) = spawn_shell_session_piped(command, resolved_cwd, log_path, script)?;
        return Ok((c, s, p, b, false));
    }
    let (c, s, p, b) = spawn_shell_session_piped(command, resolved_cwd, log_path, None)?;
    Ok((c, s, p, b, false))
}

/// P0-1 / ruling **1116**: shell_session.write — feed stdin of a kernel session.
fn execute_shell_session_write(
    params: &Value,
    ledger: &mut HermeticEffectLedger,
    effect_id: &str,
) -> Result<Value, String> {
    let spec = dispatch_spec(params)?;
    let session_id = spec
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: effect.execute shell_session.write requires non-empty spec.sessionId"
                .to_string()
        })?;
    let input = spec
        .get("input")
        .and_then(Value::as_str)
        .unwrap_or("");
    if input.contains('\0') {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute shell_session.write input must not contain NUL"
                .to_string(),
        );
    }
    if input.len() > 64 * 1024 {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute shell_session.write input exceeds 64 KiB"
                .to_string(),
        );
    }
    if pty_daemon_enabled() {
        let root = optional_string_param(params, "sandboxRoot")?.map(PathBuf::from);
        let state_dir = pty_daemon_state_dir(root.as_deref()).ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: effect.execute shell_session.write via pty-daemon: no daemon state dir"
                .to_string()
        })?;
        if !input.is_empty() {
            pty_daemon_rpc(
                &state_dir,
                "write",
                json!({ "sessionId": session_id, "text": input }),
            )?;
        }
        thread::sleep(Duration::from_millis(80));
        let output = pty_daemon_read_output(&state_dir, session_id)?;
        let phases = ledger.record_hermetic(effect_id);
        let verdict = reconcile(
            &phases,
            Some(HERMETIC_OBSERVE_RECEIPT_ID),
            Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
            Some(true),
            None,
            Some(true),
        );
        return Ok(json!({
            "verdict": verdict.as_str(),
            "effectId": effect_id,
            "phases": ["allow", "execute", "observe"],
            "kind": "shell_session.write",
            "admission": "shell-session-wrote",
            "sessionId": session_id,
            "output": output,
            "ptyDaemon": true,
            "resultDigestStable": true,
        }));
    }
    let log_path = {
        let mut map = match SHELL_SESSION_PERSISTENT.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        let session = map.get_mut(session_id).ok_or_else(|| {
            format!(
                "HZ_PRECONDITION_FAILED: effect.execute shell_session.write unknown sessionId {session_id}"
            )
        })?;
        if !input.is_empty() {
            session.stdin.write_all(input.as_bytes()).map_err(|e| {
                format!("HZ_PRECONDITION_FAILED: effect.execute shell_session.write failed: {e}")
            })?;
            session.stdin.flush().map_err(|e| {
                format!("HZ_PRECONDITION_FAILED: effect.execute shell_session.write flush failed: {e}")
            })?;
        }
        session.log_path.clone()
    };
    thread::sleep(Duration::from_millis(80));
    let output = fs::read_to_string(&log_path).unwrap_or_default();
    let phases = ledger.record_hermetic(effect_id);
    let verdict = reconcile(
        &phases,
        Some(HERMETIC_OBSERVE_RECEIPT_ID),
        Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
        Some(true),
        None,
        None,
    );
    Ok(json!({
        "verdict": verdict.as_str(),
        "effectId": effect_id,
        "phases": ["allow", "execute", "observe"],
        "kind": "shell_session.write",
        "admission": "shell-session-wrote",
        "sessionId": session_id,
        "output": output,
        "resultDigestStable": true,
    }))
}

/// P0-1 / ruling **1122**: shell_session.resize — TIOCSWINSZ on native PTY master.
fn execute_shell_session_resize(
    params: &Value,
    ledger: &mut HermeticEffectLedger,
    effect_id: &str,
) -> Result<Value, String> {
    let spec = dispatch_spec(params)?;
    let session_id = spec
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: effect.execute shell_session.resize requires non-empty spec.sessionId"
                .to_string()
        })?;
    let cols = clamp_pty_dim(spec.get("cols").and_then(Value::as_u64), 80);
    let rows = clamp_pty_dim(spec.get("rows").and_then(Value::as_u64), 24);
    if pty_daemon_enabled() {
        let root = optional_string_param(params, "sandboxRoot")?.map(PathBuf::from);
        let state_dir = pty_daemon_state_dir(root.as_deref()).ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: effect.execute shell_session.resize via pty-daemon: no daemon state dir"
                .to_string()
        })?;
        let resized = pty_daemon_rpc(
            &state_dir,
            "resize",
            json!({ "sessionId": session_id, "cols": cols, "rows": rows }),
        )?;
        let phases = ledger.record_hermetic(effect_id);
        let verdict = reconcile(
            &phases,
            Some(HERMETIC_OBSERVE_RECEIPT_ID),
            Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
            Some(true),
            None,
            Some(true),
        );
        return Ok(json!({
            "verdict": verdict.as_str(),
            "effectId": effect_id,
            "phases": ["allow", "execute", "observe"],
            "kind": "shell_session.resize",
            "admission": "shell-session-resized",
            "sessionId": session_id,
            "cols": cols,
            "rows": rows,
            "winsizeApplied": true,
            "sigwinchSent": resized.get("sigwinchSent").and_then(Value::as_bool).unwrap_or(false),
            "ptyDaemon": true,
            "resultDigestStable": true,
        }));
    }
    {
        let mut map = match SHELL_SESSION_PERSISTENT.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        let session = map.get_mut(session_id).ok_or_else(|| {
            format!(
                "HZ_PRECONDITION_FAILED: effect.execute shell_session.resize unknown sessionId {session_id}"
            )
        })?;
        #[allow(unused_mut, unused_variables)]
        let mut sigwinch_sent = false;
        match &session.stdin {
            ShellSessionStdin::Pty(file) => {
                #[cfg(unix)]
                {
                    use std::os::fd::AsRawFd;
                    apply_pty_winsize(file.as_raw_fd(), cols, rows)?;
                    // Ruling **1124**: notify the session process group so
                    // interactive programs re-read the PTY size.
                    let pid = session.child.id() as i32;
                    if pid > 0 {
                        let rc = unsafe { libc::kill(-pid, libc::SIGWINCH) };
                        sigwinch_sent = rc == 0;
                    }
                }
                #[cfg(not(unix))]
                {
                    let _ = file;
                    return Err(
                        "HZ_PRECONDITION_FAILED: effect.execute shell_session.resize requires unix native PTY"
                            .to_string(),
                    );
                }
            }
            ShellSessionStdin::Pipe(_) => {
                return Err(
                    "HZ_PRECONDITION_FAILED: effect.execute shell_session.resize requires native posix_openpt backend (script/piped cannot TIOCSWINSZ)"
                        .to_string(),
                );
            }
        }
        #[allow(unreachable_code)]
        let phases = ledger.record_hermetic(effect_id);
        let verdict = reconcile(
            &phases,
            Some(HERMETIC_OBSERVE_RECEIPT_ID),
            Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
            Some(true),
            None,
            None,
        );
        Ok(json!({
            "verdict": verdict.as_str(),
            "effectId": effect_id,
            "phases": ["allow", "execute", "observe"],
            "kind": "shell_session.resize",
            "admission": "shell-session-resized",
            "sessionId": session_id,
            "cols": cols,
            "rows": rows,
            "winsizeApplied": true,
            "sigwinchSent": sigwinch_sent,
            "resultDigestStable": true,
        }))
    }
}

/// P0-1 / ruling **1116**: shell_session.close — kill persisted interactive session.
fn execute_shell_session_close(
    params: &Value,
    ledger: &mut HermeticEffectLedger,
    effect_id: &str,
) -> Result<Value, String> {
    let spec = dispatch_spec(params)?;
    let session_id = spec
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: effect.execute shell_session.close requires non-empty spec.sessionId"
                .to_string()
        })?;
    if pty_daemon_enabled() {
        let root = optional_string_param(params, "sandboxRoot")?.map(PathBuf::from);
        let state_dir = pty_daemon_state_dir(root.as_deref()).ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: effect.execute shell_session.close via pty-daemon: no daemon state dir"
                .to_string()
        })?;
        pty_daemon_rpc(&state_dir, "close", json!({ "sessionId": session_id }))?;
        let phases = ledger.record_hermetic(effect_id);
        let verdict = reconcile(
            &phases,
            Some(HERMETIC_OBSERVE_RECEIPT_ID),
            Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
            Some(true),
            None,
            Some(true),
        );
        return Ok(json!({
            "verdict": verdict.as_str(),
            "effectId": effect_id,
            "phases": ["allow", "execute", "observe"],
            "kind": "shell_session.close",
            "admission": "shell-session-closed",
            "sessionId": session_id,
            "ptyDaemon": true,
            "resultDigestStable": true,
        }));
    }
    let mut map = match SHELL_SESSION_PERSISTENT.lock() {
        Ok(g) => g,
        Err(e) => e.into_inner(),
    };
    let Some(mut session) = map.remove(session_id) else {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: effect.execute shell_session.close unknown sessionId {session_id}"
        ));
    };
    drop(session.stdin);
    #[cfg(unix)]
    {
        let pid = session.child.id() as i32;
        unsafe {
            let _ = libc::kill(-pid, libc::SIGTERM);
        }
        thread::sleep(Duration::from_millis(200));
        unsafe {
            let _ = libc::kill(-pid, libc::SIGKILL);
        }
    }
    let _ = session.child.kill();
    let _ = session.child.wait();
    let _ = fs::remove_file(&session.log_path);
    let phases = ledger.record_hermetic(effect_id);
    let verdict = reconcile(
        &phases,
        Some(HERMETIC_OBSERVE_RECEIPT_ID),
        Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
        Some(true),
        None,
        None,
    );
    Ok(json!({
        "verdict": verdict.as_str(),
        "effectId": effect_id,
        "phases": ["allow", "execute", "observe"],
        "kind": "shell_session.close",
        "admission": "shell-session-closed",
        "sessionId": session_id,
        "resultDigestStable": true,
    }))
}

/// P0-1 opt-in (`HZ_EFFECT_HOST_KERNEL_EXTENDED=1`): sandboxed `hook.exec`
/// routed through `shell_exec_spawn` (`hz-sandbox-exec`) + `run_hardened_process`
/// with independent stream double-observation. Optional `spec.stdin` feeds the
/// hooks.json JSON-line protocol (**984**). Likely-net argv still refused;
/// ArbitraryFs/Unknown are allowed under sandbox (stream observation only —
/// never claims FS postimages or shell-net `enforced`).
fn execute_hook_exec(
    params: &Value,
    ledger: &mut HermeticEffectLedger,
    effect_id: &str,
) -> Result<Value, String> {
    let sandbox_root = string_param(params, "sandboxRoot")?;
    let spec_obj = dispatch_spec(params)?;
    let argv = shell_argv_from_spec(params)?;
    let cwd_raw = shell_cwd_from_spec(params)?;
    let stdin_bytes = hook_stdin_from_spec(params)?;
    let root = Path::new(&sandbox_root);
    let resolved_cwd = match cwd_raw {
        None => crate::guard::lexical_resolve(root).ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: effect.execute hook.exec sandboxRoot could not be resolved"
                .to_string()
        })?,
        Some(ref raw) => {
            let candidate = candidate_read_path(root, raw);
            if !crate::guard::path_contained_in(root, &candidate) {
                return Err(
                    "HZ_PRECONDITION_FAILED: effect.execute hook.exec cwd must resolve inside sandboxRoot"
                        .to_string(),
                );
            }
            crate::guard::lexical_resolve(&candidate).ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: effect.execute hook.exec cwd could not be resolved"
                    .to_string()
            })?
        }
    };
    if argv[0].contains('\0') {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute hook.exec program must not contain NUL"
                .to_string(),
        );
    }
    let side_effect = crate::effect_evidence::classify_shell_argv_side_effect(&argv);
    // Hooks are Guard-admitted spawn actions under hz-sandbox-exec. Stream-only
    // and sandboxed ArbitraryFs/Unknown (bash/node/path scripts) are admitted;
    // LikelyNet still refused — never shell-net enforced (**984**).
    if matches!(
        side_effect,
        crate::effect_evidence::ShellSideEffectClass::LikelyNet
    ) {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: effect.execute hook.exec refuses unobserved {} argv before spawn (never shell-net enforced)",
            crate::effect_evidence::shell_side_effect_class_label(side_effect)
        ));
    }
    let (spawn_spec, sandbox_wrapped, sandbox_wrap_reason, sandbox_exec_path) =
        shell_exec_spawn(&argv, root, &resolved_cwd, stdin_bytes)?;
    let proc_out = run_hardened_process(
        &spawn_spec,
        shell_exec_timeout(),
        DRAIN_AFTER_EXIT,
        "effect.execute hook.exec",
    )?;
    let stdout_second = reread_captured_stream(&proc_out.stdout);
    let stderr_second = reread_captured_stream(&proc_out.stderr);
    let stdout_obs = crate::effect_evidence::observe_captured_stream_digest_with_second(
        &proc_out.stdout,
        stdout_second.as_deref(),
    );
    let stderr_obs = crate::effect_evidence::observe_captured_stream_digest_with_second(
        &proc_out.stderr,
        stderr_second.as_deref(),
    );
    let result_digest_stable =
        crate::effect_evidence::shell_exec_result_digest_stable(&stdout_obs, &stderr_obs);
    let phases = ledger.record_hermetic(effect_id);
    let verdict = reconcile(
        &phases,
        Some(HERMETIC_OBSERVE_RECEIPT_ID),
        Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
        Some(result_digest_stable),
        None,
        None,
    );
    let mut out = json!({
        "verdict": verdict.as_str(),
        "effectId": effect_id,
        "phases": ["allow", "execute", "observe"],
        "kind": "hook.exec",
        "exitCode": proc_out.exit_code,
        "resultDigestStable": result_digest_stable,
        "shellCwd": resolved_cwd.to_string_lossy(),
        "stdoutTruncated": proc_out.stdout_truncated,
        "stderrTruncated": proc_out.stderr_truncated,
        "sandboxExecWrapped": sandbox_wrapped,
        "sandboxExecWrapReason": sandbox_wrap_reason,
        "stdout": String::from_utf8_lossy(&proc_out.stdout),
        "stderr": String::from_utf8_lossy(&proc_out.stderr),
        "stdoutDoubleObserved": stdout_second.is_some(),
        "stderrDoubleObserved": stderr_second.is_some(),
    });
    if let Some(point) = spec_obj.get("point").and_then(Value::as_str) {
        out["point"] = json!(point);
    }
    if let Some(index) = spec_obj.get("index").and_then(Value::as_u64) {
        out["index"] = json!(index);
    }
    if stdout_obs.observation_stable {
        if let Some(d) = stdout_obs.digest {
            out["stdoutDigest"] = json!(d);
        }
    }
    if stderr_obs.observation_stable {
        if let Some(d) = stderr_obs.digest {
            out["stderrDigest"] = json!(d);
        }
    }
    if let Some(path) = sandbox_exec_path {
        out["sandboxExecPath"] = json!(path);
    }
    Ok(out)
}

/// JSON-RPC `effect.execute` — fail-closed except hermetic pure/echo/fs.read/fs.write/fs.edit/shell.exec (sandboxed).
pub fn execute_params(params: &Value, ledger: &mut HermeticEffectLedger) -> Result<Value, String> {
    let effect_id = string_param(params, "effectId")?;
    let kind = dispatch_kind(params)?;
    // P0-1 (ruling 914): mcp.invoke is a known, deliberately unsupported kernel
    // dispatch by default. Opt-in `HZ_EFFECT_HOST_KERNEL_EXTENDED=1` enables
    // metadata-admitted OwnerLog settlement.
    if kind.eq_ignore_ascii_case("mcp.invoke") {
        if kernel_extended_enabled() {
            return execute_mcp_invoke(params, ledger, &effect_id);
        }
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute does not execute \"mcp.invoke\": MCP tool calls are ambient Bun effects and are NOT kernel OwnerLog-admitted (ruling 914); the product refuses mutating MCP calls under EffectHost-on".to_string(),
        );
    }
    // P0-1 (ruling 918): hook.exec is likewise refused by default. Opt-in
    // `HZ_EFFECT_HOST_KERNEL_EXTENDED=1` enables sandboxed `hz-sandbox-exec`
    // hook execution.
    if kind.eq_ignore_ascii_case("hook.exec") {
        if kernel_extended_enabled() {
            return execute_hook_exec(params, ledger, &effect_id);
        }
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute does not execute \"hook.exec\": hook processes are admitted as spawn actions by the runtime (ruling 909) and are NOT kernel OwnerLog-admitted (ruling 918)".to_string(),
        );
    }
    // P0-1 / rulings **1217**/**1220**: process.spawn under EXTENDED — wait or
    // detach+write+close toward code_mode framed IPC.
    if kind.eq_ignore_ascii_case("process.spawn") {
        if kernel_extended_enabled() {
            return execute_process_spawn(params, ledger, &effect_id);
        }
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute does not execute \"process.spawn\": process spawns are ambient Bun until HZ_EFFECT_HOST_KERNEL_EXTENDED=1 (ruling 1217)".to_string(),
        );
    }
    if kind.eq_ignore_ascii_case("process.spawn.write") {
        if kernel_extended_enabled() {
            return execute_process_spawn_write(params, ledger, &effect_id);
        }
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute does not execute \"process.spawn.write\": needs HZ_EFFECT_HOST_KERNEL_EXTENDED=1 (ruling 1220)".to_string(),
        );
    }
    if kind.eq_ignore_ascii_case("process.spawn.read") {
        if kernel_extended_enabled() {
            return execute_process_spawn_read(params, ledger, &effect_id);
        }
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute does not execute \"process.spawn.read\": needs HZ_EFFECT_HOST_KERNEL_EXTENDED=1 (ruling 1222)".to_string(),
        );
    }
    if kind.eq_ignore_ascii_case("process.spawn.close") {
        if kernel_extended_enabled() {
            return execute_process_spawn_close(params, ledger, &effect_id);
        }
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute does not execute \"process.spawn.close\": needs HZ_EFFECT_HOST_KERNEL_EXTENDED=1 (ruling 1220)".to_string(),
        );
    }
    // P0-1 / ruling **1106**: preview.start|stop under EXTENDED — detached OwnerLog
    // spawn (not ambient Bun spawnOwned). Status stays Bun registry-only.
    if kind.eq_ignore_ascii_case("preview.start") {
        if kernel_extended_enabled() {
            return execute_preview_start(params, ledger, &effect_id);
        }
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute does not execute \"preview.start\": preview spawns are ambient Bun until HZ_EFFECT_HOST_KERNEL_EXTENDED=1 (ruling 1106)".to_string(),
        );
    }
    if kind.eq_ignore_ascii_case("preview.stop") {
        if kernel_extended_enabled() {
            return execute_preview_stop(params, ledger, &effect_id);
        }
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute does not execute \"preview.stop\": preview stop is Bun registry until HZ_EFFECT_HOST_KERNEL_EXTENDED=1 (ruling 1106)".to_string(),
        );
    }
    // P0-1 / ruling **1116**: shell_session.start|write|close under EXTENDED —
    // piped interactive OwnerLog (not PTY; not ambient Bun spawnOwned).
    if kind.eq_ignore_ascii_case("shell_session.start") {
        if kernel_extended_enabled() {
            return execute_shell_session_start(params, ledger, &effect_id);
        }
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute does not execute \"shell_session.start\": interactive sessions are ambient Bun until HZ_EFFECT_HOST_KERNEL_EXTENDED=1 (ruling 1116)".to_string(),
        );
    }
    if kind.eq_ignore_ascii_case("shell_session.write") {
        if kernel_extended_enabled() {
            return execute_shell_session_write(params, ledger, &effect_id);
        }
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute does not execute \"shell_session.write\": interactive write is ambient Bun until HZ_EFFECT_HOST_KERNEL_EXTENDED=1 (ruling 1116)".to_string(),
        );
    }
    if kind.eq_ignore_ascii_case("shell_session.resize") {
        if kernel_extended_enabled() {
            return execute_shell_session_resize(params, ledger, &effect_id);
        }
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute does not execute \"shell_session.resize\": interactive resize needs HZ_EFFECT_HOST_KERNEL_EXTENDED=1 (ruling 1122)".to_string(),
        );
    }
    if kind.eq_ignore_ascii_case("shell_session.close") {
        if kernel_extended_enabled() {
            return execute_shell_session_close(params, ledger, &effect_id);
        }
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute does not execute \"shell_session.close\": use registry close or HZ_EFFECT_HOST_KERNEL_EXTENDED=1 (ruling 1116)".to_string(),
        );
    }
    if is_mutating_execute_kind(kind) {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: effect.execute for dispatch kind {:?} is not implemented in the kernel; TypeScript owns real tool execution",
            kind
        ));
    }
    if kind.eq_ignore_ascii_case("fs.read") {
        return execute_fs_read(params, ledger, &effect_id);
    }
    if kind.eq_ignore_ascii_case("sqlite.exec") {
        if optional_string_param(params, "sandboxRoot")?.is_none() {
            return Err(
                "HZ_PRECONDITION_FAILED: effect.execute for dispatch kind \"sqlite.exec\" is not implemented in the kernel; TypeScript owns real tool execution".to_string(),
            );
        }
        return execute_sqlite_exec(params, ledger, &effect_id);
    }
    if kind.eq_ignore_ascii_case("fs.write") {
        if optional_string_param(params, "sandboxRoot")?.is_none() {
            return Err(
                "HZ_PRECONDITION_FAILED: effect.execute for dispatch kind \"fs.write\" is not implemented in the kernel; TypeScript owns real tool execution".to_string(),
            );
        }
        return execute_fs_write(params, ledger, &effect_id);
    }
    if kind.eq_ignore_ascii_case("fs.batch") {
        if optional_string_param(params, "sandboxRoot")?.is_none() {
            return Err(
                "HZ_PRECONDITION_FAILED: effect.execute for dispatch kind \"fs.batch\" is not implemented in the kernel; TypeScript owns real tool execution".to_string(),
            );
        }
        return execute_fs_batch(params, ledger, &effect_id);
    }
    if kind.eq_ignore_ascii_case("fs.edit") {
        if optional_string_param(params, "sandboxRoot")?.is_none() {
            return Err(
                "HZ_PRECONDITION_FAILED: effect.execute for dispatch kind \"fs.edit\" is not implemented in the kernel; TypeScript owns real tool execution".to_string(),
            );
        }
        return execute_fs_edit(params, ledger, &effect_id);
    }
    if kind.eq_ignore_ascii_case("fs.delete") {
        if optional_string_param(params, "sandboxRoot")?.is_none() {
            return Err(
                "HZ_PRECONDITION_FAILED: effect.execute for dispatch kind \"fs.delete\" is not implemented in the kernel; TypeScript owns real tool execution".to_string(),
            );
        }
        return execute_fs_delete(params, ledger, &effect_id);
    }
    if kind.eq_ignore_ascii_case("fs.rename") {
        if optional_string_param(params, "sandboxRoot")?.is_none() {
            return Err(
                "HZ_PRECONDITION_FAILED: effect.execute for dispatch kind \"fs.rename\" is not implemented in the kernel; TypeScript owns real tool execution".to_string(),
            );
        }
        return execute_fs_rename(params, ledger, &effect_id);
    }
    if kind.eq_ignore_ascii_case("shell.exec") {
        if optional_string_param(params, "sandboxRoot")?.is_none() {
            return Err(
                "HZ_PRECONDITION_FAILED: effect.execute for dispatch kind \"shell.exec\" is not implemented in the kernel; TypeScript owns real tool execution".to_string(),
            );
        }
        return execute_shell_exec(params, ledger, &effect_id);
    }
    if kind.eq_ignore_ascii_case("git.commit") {
        if optional_string_param(params, "sandboxRoot")?.is_none() {
            return Err(
                "HZ_PRECONDITION_FAILED: effect.execute for dispatch kind \"git.commit\" is not implemented in the kernel; TypeScript owns real tool execution".to_string(),
            );
        }
        return execute_git_commit(params, ledger, &effect_id);
    }
    if !is_hermetic_execute_kind(kind) {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: effect.execute dispatch kind {:?} is unknown; only hermetic pure/echo/test/fs.read/fs.write/fs.edit/fs.delete/fs.rename/fs.batch/shell.exec/git.commit (with sandboxRoot) are supported",
            kind
        ));
    }
    if optional_string_param(params, "sandboxRoot")?.is_some() {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute sandboxRoot is only valid for fs.read, fs.write, fs.edit, fs.delete, fs.rename, fs.batch, shell.exec, and git.commit"
                .to_string(),
        );
    }
    let phases = ledger.record_hermetic(&effect_id);
    let verdict = reconcile(
        &phases,
        Some(HERMETIC_OBSERVE_RECEIPT_ID),
        Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
        None,
        None,
        None,
    );
    let mut out = json!({
        "verdict": verdict.as_str(),
        "effectId": effect_id,
        "phases": ["allow", "execute", "observe"],
    });
    if kind.eq_ignore_ascii_case("echo") {
        let echo = params
            .get("dispatch")
            .and_then(|d| d.get("spec"))
            .and_then(|s| s.get("echo"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        out["echo"] = json!(echo);
    }
    Ok(out)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EffectPhase {
    Allow,
    Execute,
    Observe,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EffectVerdict {
    Settled,
    Unknown,
}

impl EffectVerdict {
    pub fn as_str(self) -> &'static str {
        match self {
            EffectVerdict::Settled => "settled",
            EffectVerdict::Unknown => "unknown",
        }
    }
}

/// Settled only when allow, execute, and observe (with receipt id + seq) are present,
/// and optional observe evidence flags do not force `unknown` (docs/28 **257**, **260**, **279**).
pub fn reconcile(
    phases: &[EffectPhase],
    receipt_id: Option<&str>,
    receipt_seq: Option<u64>,
    result_digest_stable: Option<bool>,
    postimage_missing: Option<bool>,
    postimage_observation_stable: Option<bool>,
) -> EffectVerdict {
    let has_allow = phases.contains(&EffectPhase::Allow);
    let has_execute = phases.contains(&EffectPhase::Execute);
    let has_observe = phases.contains(&EffectPhase::Observe);
    if !(has_allow && has_execute && has_observe) {
        return EffectVerdict::Unknown;
    }
    let lifecycle_ok = matches!(
        (receipt_id, receipt_seq),
        (Some(id), Some(_)) if !id.is_empty()
    );
    if !lifecycle_ok {
        return EffectVerdict::Unknown;
    }
    if crate::effect_evidence::evidence_forces_unknown(
        result_digest_stable,
        postimage_missing,
        postimage_observation_stable,
    ) {
        return EffectVerdict::Unknown;
    }
    EffectVerdict::Settled
}

fn parse_optional_bool(params: &Value, key: &str) -> Result<Option<bool>, String> {
    match params.get(key) {
        None => Ok(None),
        Some(v) => v
            .as_bool()
            .ok_or_else(|| format!("effect.reconcile.{key} must be a boolean when present"))
            .map(Some),
    }
}

fn parse_phase(raw: &str) -> Option<EffectPhase> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "allow" => Some(EffectPhase::Allow),
        "execute" => Some(EffectPhase::Execute),
        "observe" => Some(EffectPhase::Observe),
        _ => None,
    }
}

/// JSON-RPC `effect.reconcile` params → `{ verdict }`.
pub fn reconcile_params(params: &Value) -> Result<Value, String> {
    let phases_val = params
        .get("phases")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "effect.reconcile.phases must be an array".to_string())?;
    let mut phases = Vec::with_capacity(phases_val.len());
    for (i, item) in phases_val.iter().enumerate() {
        let s = item
            .as_str()
            .ok_or_else(|| format!("effect.reconcile.phases[{i}] must be a string"))?;
        let phase = parse_phase(s)
            .ok_or_else(|| format!("effect.reconcile.phases[{i}] unknown phase {s}"))?;
        phases.push(phase);
    }
    let receipt_id = params.get("receiptId").and_then(|v| v.as_str());
    let receipt_seq = params.get("receiptSeq").and_then(|v| v.as_u64());
    let result_digest_stable = parse_optional_bool(params, "resultDigestStable")?;
    let postimage_missing = parse_optional_bool(params, "postimageMissing")?;
    let postimage_observation_stable = parse_optional_bool(params, "postimageObservationStable")?;
    let verdict = reconcile(
        &phases,
        receipt_id,
        receipt_seq,
        result_digest_stable,
        postimage_missing,
        postimage_observation_stable,
    );
    Ok(json!({ "verdict": verdict.as_str() }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn win_capability_sid_mints_persists_and_stabilizes() {
        let root = std::env::temp_dir().join(format!(
            "hz-win-cap-sid-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let first = win_capability_sid_for_root(&root).unwrap();
        let parts: Vec<&str> = first.strip_prefix("S-1-5-21-").unwrap().split('-').collect();
        assert_eq!(parts.len(), 4, "{first}");
        for part in &parts {
            part.parse::<u32>().unwrap();
        }
        let second = win_capability_sid_for_root(&root).unwrap();
        assert_eq!(first, second);
        let args = win_capability_args(&root, true).unwrap();
        assert_eq!(args[0], "--capability-sid");
        assert_eq!(args[1], first);
        assert_eq!(args[2], "--allow-acl-path");
        assert_eq!(args[3], root.to_string_lossy().into_owned());
        // Deny-path selection: env list + profile ssh keys, existing only.
        let secret = root.join("secret.txt");
        std::fs::write(&secret, b"x").unwrap();
        let ssh_dir = root.join(".ssh");
        std::fs::create_dir_all(&ssh_dir).unwrap();
        std::fs::write(ssh_dir.join("id_rsa"), b"k").unwrap();
        let picked = win_deny_acl_paths_from(
            Some(&format!("{};{};C:\\nope\\missing.txt", secret.display(), "  ")),
            Some(&root),
        );
        assert_eq!(picked, vec![secret.to_string_lossy().into_owned(), ssh_dir.join("id_rsa").to_string_lossy().into_owned()]);
        assert!(win_capability_args(&root, false).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(windows)]
    #[test]
    fn win_capability_sid_reaches_sandbox_exec_spawn_args() {
        let root = std::env::temp_dir().join(format!(
            "hz-win-cap-spawn-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let prior = std::env::var("HZ_WIN_CAPABILITY_SID").ok();
        std::env::set_var("HZ_WIN_CAPABILITY_SID", "1");
        let argv = vec!["cmd.exe".to_string(), "/c".to_string(), "echo".to_string()];
        let spawned = shell_exec_spawn(&argv, &root, &root, None);
        match prior {
            Some(v) => std::env::set_var("HZ_WIN_CAPABILITY_SID", v),
            None => std::env::remove_var("HZ_WIN_CAPABILITY_SID"),
        }
        let (spec, wrapped, _, _) = spawned.unwrap();
        assert!(wrapped, "sandbox-exec helper must resolve in this test env");
        assert_eq!(spec.args[0], "--capability-sid");
        assert!(win_capability_sid_shape_valid(&spec.args[1]), "{}", spec.args[1]);
        let sep = spec.args.iter().position(|a| a == "--").expect("-- separator");
        assert!(spec.args[2..sep].contains(&"--allow-acl-path".to_string()));
        assert_eq!(spec.args[sep + 1], "cmd.exe");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn settled_when_full_lifecycle() {
        let phases = [
            EffectPhase::Allow,
            EffectPhase::Execute,
            EffectPhase::Observe,
        ];
        assert_eq!(
            reconcile(&phases, Some("rcp-1"), Some(3), None, None, None),
            EffectVerdict::Settled
        );
    }

    #[test]
    fn unknown_without_observe() {
        let phases = [EffectPhase::Allow, EffectPhase::Execute];
        assert_eq!(
            reconcile(&phases, None, None, None, None, None),
            EffectVerdict::Unknown
        );
    }

    #[test]
    fn unknown_observe_without_receipt() {
        let phases = [
            EffectPhase::Allow,
            EffectPhase::Execute,
            EffectPhase::Observe,
        ];
        assert_eq!(
            reconcile(&phases, Some(""), Some(1), None, None, None),
            EffectVerdict::Unknown
        );
    }

    #[test]
    fn unknown_when_result_digest_unstable() {
        let phases = [
            EffectPhase::Allow,
            EffectPhase::Execute,
            EffectPhase::Observe,
        ];
        assert_eq!(
            reconcile(&phases, Some("r1"), Some(1), Some(false), None, None),
            EffectVerdict::Unknown
        );
        assert_eq!(
            reconcile(&phases, Some("r1"), Some(1), Some(true), None, None),
            EffectVerdict::Settled
        );
    }

    #[test]
    fn unknown_when_postimage_missing() {
        let phases = [
            EffectPhase::Allow,
            EffectPhase::Execute,
            EffectPhase::Observe,
        ];
        assert_eq!(
            reconcile(&phases, Some("r1"), Some(1), None, Some(true), None),
            EffectVerdict::Unknown
        );
        assert_eq!(
            reconcile(&phases, Some("r1"), Some(1), None, Some(false), None),
            EffectVerdict::Settled
        );
    }

    #[test]
    fn unknown_when_postimage_observation_unstable() {
        let phases = [
            EffectPhase::Allow,
            EffectPhase::Execute,
            EffectPhase::Observe,
        ];
        assert_eq!(
            reconcile(&phases, Some("r1"), Some(1), None, None, Some(false)),
            EffectVerdict::Unknown
        );
        assert_eq!(
            reconcile(&phases, Some("r1"), Some(1), None, None, Some(true)),
            EffectVerdict::Settled
        );
    }

    #[test]
    fn params_round_trip() {
        let out = reconcile_params(&json!({
            "phases": ["allow", "execute", "observe"],
            "receiptId": "r1",
            "receiptSeq": 2
        }))
        .unwrap();
        assert_eq!(out["verdict"], "settled");
    }

    #[test]
    fn params_evidence_flags_fail_closed() {
        let out = reconcile_params(&json!({
            "phases": ["allow", "execute", "observe"],
            "receiptId": "r1",
            "receiptSeq": 2,
            "resultDigestStable": false
        }))
        .unwrap();
        assert_eq!(out["verdict"], "unknown");

        let out = reconcile_params(&json!({
            "phases": ["allow", "execute", "observe"],
            "receiptId": "r1",
            "receiptSeq": 2,
            "postimageMissing": true
        }))
        .unwrap();
        assert_eq!(out["verdict"], "unknown");
    }

    #[test]
    fn params_rejects_non_bool_evidence() {
        let err = reconcile_params(&json!({
            "phases": ["allow", "execute", "observe"],
            "receiptId": "r1",
            "receiptSeq": 2,
            "resultDigestStable": "no"
        }))
        .unwrap_err();
        assert!(err.contains("resultDigestStable"));
    }

    #[test]
    fn execute_pure_settles_hermetic() {
        let mut ledger = HermeticEffectLedger::default();
        let out = execute_params(
            &json!({
                "effectId": "eff-hermetic-1",
                "dispatch": { "kind": "pure" }
            }),
            &mut ledger,
        )
        .unwrap();
        assert_eq!(out["verdict"], "settled");
        assert_eq!(out["effectId"], "eff-hermetic-1");
    }

    #[test]
    fn execute_echo_returns_spec() {
        let mut ledger = HermeticEffectLedger::default();
        let out = execute_params(
            &json!({
                "effectId": "eff-echo",
                "dispatch": { "kind": "echo", "spec": { "echo": "hz" } }
            }),
            &mut ledger,
        )
        .unwrap();
        assert_eq!(out["echo"], "hz");
    }

    #[test]
    fn execute_refuses_mutating_kind() {
        let mut ledger = HermeticEffectLedger::default();
        let err = execute_params(
            &json!({
                "effectId": "eff-mut",
                "dispatch": { "kind": "fs.write", "spec": { "path": "x" } }
            }),
            &mut ledger,
        )
        .unwrap_err();
        assert!(err.contains("HZ_PRECONDITION_FAILED"), "{}", err);
        assert!(err.contains("fs.write"), "{}", err);
        assert!(err.contains("TypeScript"), "{}", err);
    }

    #[test]
    fn execute_fs_write_in_sandbox_returns_postimage_digest() {
        let sandbox = std::env::temp_dir().join(format!("hz-eff-write-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sandbox);
        std::fs::create_dir_all(&sandbox).unwrap();
        let expected = crate::canon::sha256_bytes(b"hz-write");

        let mut ledger = HermeticEffectLedger::default();
        let out = execute_params(
            &json!({
                "effectId": "eff-write",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "fs.write", "spec": { "path": "out.bin", "text": "hz-write" } }
            }),
            &mut ledger,
        )
        .unwrap();
        assert_eq!(out["verdict"], "settled");
        assert_eq!(out["contentDigest"], expected);
        assert_eq!(out["postimageObservationStable"], true);
        assert_eq!(out["resultDigestStable"], true);
        assert!(out.get("resultDigest").and_then(|v| v.as_str()).is_some());
        let on_disk = std::fs::read(sandbox.join("out.bin")).unwrap();
        assert_eq!(on_disk, b"hz-write");
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(unix)]
    fn execute_fs_write_refuses_symlink_leaf_before_resolve() {
        use std::os::unix::fs::symlink;

        let sandbox = std::env::temp_dir().join(format!(
            "hz-eff-write-symlink-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let _ = std::fs::remove_dir_all(&sandbox);
        std::fs::create_dir_all(&sandbox).unwrap();
        std::fs::write(sandbox.join("real.txt"), b"real").unwrap();
        symlink("real.txt", sandbox.join("alias.txt")).unwrap();
        let mut ledger = HermeticEffectLedger::default();
        let err = execute_params(
            &json!({
                "effectId": "eff-write-symlink",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "fs.write",
                    "spec": { "path": "alias.txt", "text": "hijack" }
                }
            }),
            &mut ledger,
        )
        .unwrap_err();
        assert!(err.contains("symlink") || err.contains("O_NOFOLLOW"), "{err}");
        assert_eq!(std::fs::read(sandbox.join("real.txt")).unwrap(), b"real");
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn execute_fs_write_rejects_escape() {
        let sandbox = std::env::temp_dir().join(format!("hz-eff-write-esc-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sandbox);
        std::fs::create_dir_all(&sandbox).unwrap();
        let mut ledger = HermeticEffectLedger::default();
        let err = execute_params(
            &json!({
                "effectId": "eff-write-esc",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "fs.write", "spec": { "path": "../outside", "text": "x" } }
            }),
            &mut ledger,
        )
        .unwrap_err();
        assert!(err.contains("sandboxRoot"), "{}", err);
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn execute_fs_read_in_sandbox_returns_digest() {
        let sandbox = std::env::temp_dir().join(format!("hz-eff-read-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sandbox);
        std::fs::create_dir_all(&sandbox).unwrap();
        let file = sandbox.join("probe.txt");
        std::fs::write(&file, b"hz-read").unwrap();
        let expected = crate::canon::sha256_bytes(b"hz-read");

        let mut ledger = HermeticEffectLedger::default();
        let out = execute_params(
            &json!({
                "effectId": "eff-read",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "fs.read", "spec": { "path": "probe.txt" } }
            }),
            &mut ledger,
        )
        .unwrap();
        assert_eq!(out["verdict"], "settled");
        assert_eq!(out["contentDigest"], expected);
        assert_eq!(out["postimageObservationStable"], true);
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn execute_fs_read_missing_postimage_missing_unknown() {
        let sandbox = std::env::temp_dir().join(format!("hz-eff-read-miss-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sandbox);
        std::fs::create_dir_all(&sandbox).unwrap();
        let mut ledger = HermeticEffectLedger::default();
        let out = execute_params(
            &json!({
                "effectId": "eff-read-miss",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "fs.read", "spec": { "path": "nope.txt" } }
            }),
            &mut ledger,
        )
        .unwrap();
        assert_eq!(out["verdict"], "unknown");
        assert_eq!(out["postimageMissing"], true);
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn execute_fs_edit_in_sandbox_returns_postimage_digest() {
        let sandbox = std::env::temp_dir().join(format!("hz-eff-edit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sandbox);
        std::fs::create_dir_all(&sandbox).unwrap();
        std::fs::write(sandbox.join("src.txt"), b"alpha-beta-gamma").unwrap();
        let expected = crate::canon::sha256_bytes(b"alpha-OMEGA-gamma");

        let mut ledger = HermeticEffectLedger::default();
        let out = execute_params(
            &json!({
                "effectId": "eff-edit",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "fs.edit",
                    "spec": { "path": "src.txt", "oldString": "beta", "newString": "OMEGA" }
                }
            }),
            &mut ledger,
        )
        .unwrap();
        assert_eq!(out["verdict"], "settled");
        assert_eq!(out["contentDigest"], expected);
        assert_eq!(out["postimageObservationStable"], true);
        let on_disk = std::fs::read_to_string(sandbox.join("src.txt")).unwrap();
        assert_eq!(on_disk, "alpha-OMEGA-gamma");
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn execute_fs_edit_fails_when_old_missing() {
        let sandbox = std::env::temp_dir().join(format!("hz-eff-edit-miss-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sandbox);
        std::fs::create_dir_all(&sandbox).unwrap();
        std::fs::write(sandbox.join("src.txt"), b"hello").unwrap();
        let mut ledger = HermeticEffectLedger::default();
        let err = execute_params(
            &json!({
                "effectId": "eff-edit-miss",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "fs.edit",
                    "spec": { "path": "src.txt", "oldString": "nope", "newString": "x" }
                }
            }),
            &mut ledger,
        )
        .unwrap_err();
        assert!(err.contains("oldString not found"), "{}", err);
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(unix)]
    fn execute_shell_exec_refuses_unobserved_mutators_before_spawn() {
        let sandbox =
            std::env::temp_dir().join(format!("hz-eff-shell-unobs-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sandbox);
        std::fs::create_dir_all(&sandbox).unwrap();
        std::fs::write(sandbox.join("note.txt"), b"keep").unwrap();
        let mut ledger = HermeticEffectLedger::default();
        // `ln -s` is reduced (**997**); use a still-unobserved mutator for ArbitraryFs.
        let err = execute_params(
            &json!({
                "effectId": "eff-sed",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "shell.exec", "spec": { "argv": ["sed", "-i", "s/a/b/", "note.txt"] } }
            }),
            &mut ledger,
        )
        .unwrap_err();
        assert!(err.contains("arbitrary_fs"), "{err}");
        assert_eq!(
            std::fs::read(sandbox.join("note.txt")).unwrap(),
            b"keep",
            "unobserved sed must not mutate"
        );
        let net = execute_params(
            &json!({
                "effectId": "eff-curl",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "shell.exec", "spec": { "argv": ["curl", "--version"] } }
            }),
            &mut ledger,
        )
        .unwrap_err();
        assert!(net.contains("likely_net"), "{net}");
        // Ruling **1244**: date is stream-only (was Unknown under **968**).
        let date_ok = execute_params(
            &json!({
                "effectId": "eff-date",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "shell.exec", "spec": { "argv": ["date", "+%Y"] } }
            }),
            &mut ledger,
        )
        .expect("date stream-only must run");
        assert_eq!(date_ok["exitCode"], json!(0));
        let unknown = execute_params(
            &json!({
                "effectId": "eff-unknown",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "shell.exec", "spec": { "argv": ["weirdtool123"] } }
            }),
            &mut ledger,
        )
        .unwrap_err();
        assert!(unknown.contains("unknown"), "{unknown}");
        // Ruling **1242**: base64 -o is ArbitraryFs; digest printers are stream-only.
        let b64 = execute_params(
            &json!({
                "effectId": "eff-b64-o",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "shell.exec", "spec": {
                    "argv": ["base64", "-d", "-o", "out.bin"],
                    "stdin": "YQ==\n"
                } }
            }),
            &mut ledger,
        )
        .unwrap_err();
        assert!(b64.contains("arbitrary_fs"), "{b64}");
        assert!(!sandbox.join("out.bin").exists());
        let digest = execute_params(
            &json!({
                "effectId": "eff-sha256",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "shell.exec", "spec": { "argv": ["sha256sum", "note.txt"] } }
            }),
            &mut ledger,
        )
        .expect("sha256sum stream-only must run");
        assert_eq!(digest["exitCode"], json!(0));
        // Ruling **1243**: uname/stat are stream-only; xxd -r refused.
        let uname = execute_params(
            &json!({
                "effectId": "eff-uname",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "shell.exec", "spec": { "argv": ["uname", "-s"] } }
            }),
            &mut ledger,
        )
        .expect("uname stream-only must run");
        assert_eq!(uname["exitCode"], json!(0));
        let xxd_r = execute_params(
            &json!({
                "effectId": "eff-xxd-r",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "shell.exec", "spec": { "argv": ["xxd", "-r", "note.txt"] } }
            }),
            &mut ledger,
        )
        .unwrap_err();
        assert!(xxd_r.contains("arbitrary_fs"), "{xxd_r}");
        // Ruling **1245**: df/printenv stream-only.
        let df = execute_params(
            &json!({
                "effectId": "eff-df",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "shell.exec", "spec": { "argv": ["df", "-P", "."] } }
            }),
            &mut ledger,
        )
        .expect("df stream-only must run");
        assert_eq!(df["exitCode"], json!(0));
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(unix)]
    fn execute_shell_exec_refuses_cp_through_symlink_to_outside() {
        use std::os::unix::fs::symlink;

        let sandbox =
            std::env::temp_dir().join(format!("hz-eff-shell-symlink-{}", std::process::id()));
        let outside =
            std::env::temp_dir().join(format!("hz-eff-shell-outside-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sandbox);
        let _ = std::fs::remove_dir_all(&outside);
        std::fs::create_dir_all(&sandbox).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(sandbox.join("note.txt"), b"src").unwrap();
        let secret = outside.join("secret.txt");
        std::fs::write(&secret, b"secret").unwrap();
        symlink(&secret, sandbox.join("alias.txt")).unwrap();
        let mut ledger = HermeticEffectLedger::default();
        let err = execute_params(
            &json!({
                "effectId": "eff-cp-symlink",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "shell.exec", "spec": { "argv": ["cp", "note.txt", "alias.txt"] } }
            }),
            &mut ledger,
        )
        .unwrap_err();
        assert!(
            err.contains("sandboxRoot") || err.contains("symlink"),
            "{err}"
        );
        assert_eq!(std::fs::read(&secret).unwrap(), b"secret");
        std::fs::write(sandbox.join("copy.txt"), b"old").unwrap();
        let copied = execute_params(
            &json!({
                "effectId": "eff-cp-inside",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "shell.exec", "spec": { "argv": ["cp", "note.txt", "copy.txt"] } }
            }),
            &mut ledger,
        )
        .expect("in-sandbox cp");
        assert_eq!(copied["exitCode"], 0);
        assert_eq!(std::fs::read(sandbox.join("copy.txt")).unwrap(), b"src");
        let _ = std::fs::remove_dir_all(&sandbox);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    #[cfg(unix)]
    fn execute_shell_exec_cp_misses_symlink_swap_after_preflight() {
        let sandbox =
            std::env::temp_dir().join(format!("hz-eff-shell-swap-{}", std::process::id()));
        let outside =
            std::env::temp_dir().join(format!("hz-eff-shell-swap-out-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sandbox);
        let _ = std::fs::remove_dir_all(&outside);
        std::fs::create_dir_all(&sandbox).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(sandbox.join("note.txt"), b"src").unwrap();
        let dest = sandbox.join("copy.txt");
        std::fs::write(&dest, b"old").unwrap();
        let secret = outside.join("secret.txt");
        std::fs::write(&secret, b"secret").unwrap();
        *REDUCED_SHELL_SWAP_TO_SYMLINK.lock().unwrap() = Some((dest.clone(), secret.clone()));
        let mut ledger = HermeticEffectLedger::default();
        let result = execute_params(
            &json!({
                "effectId": "eff-cp-swap",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "shell.exec", "spec": { "argv": ["cp", "note.txt", "copy.txt"] } }
            }),
            &mut ledger,
        );
        *REDUCED_SHELL_SWAP_TO_SYMLINK.lock().unwrap() = None;
        assert!(result.is_err(), "cp followed the swapped symlink: {result:?}");
        assert_eq!(std::fs::read(&secret).unwrap(), b"secret");
        let _ = std::fs::remove_dir_all(&sandbox);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    #[cfg(unix)]
    fn execute_shell_exec_touch_follows_symlink_swap_after_preflight() {
        let sandbox =
            std::env::temp_dir().join(format!("hz-eff-touch-swap-{}", std::process::id()));
        let outside =
            std::env::temp_dir().join(format!("hz-eff-touch-out-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sandbox);
        let _ = std::fs::remove_dir_all(&outside);
        std::fs::create_dir_all(&sandbox).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let dest = sandbox.join("copy.txt");
        std::fs::write(&dest, b"old").unwrap();
        let secret = outside.join("secret.txt");
        std::fs::write(&secret, b"secret").unwrap();
        let before = std::fs::metadata(&secret).unwrap().modified().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        *REDUCED_SHELL_SWAP_TO_SYMLINK.lock().unwrap() = Some((dest.clone(), secret.clone()));
        let mut ledger = HermeticEffectLedger::default();
        let _ = execute_params(
            &json!({
                "effectId": "eff-touch-swap",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "shell.exec", "spec": { "argv": ["touch", "copy.txt"] } }
            }),
            &mut ledger,
        );
        *REDUCED_SHELL_SWAP_TO_SYMLINK.lock().unwrap() = None;
        let after = std::fs::metadata(&secret).unwrap().modified().unwrap();
        assert_eq!(std::fs::read(&secret).unwrap(), b"secret");
        assert_eq!(before, after, "touch followed the swapped symlink");
        std::fs::write(sandbox.join("plain.txt"), b"keep").unwrap();
        let plain = execute_params(
            &json!({
                "effectId": "eff-touch-plain",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "shell.exec", "spec": { "argv": ["touch", "plain.txt"] } }
            }),
            &mut ledger,
        )
        .expect("in-sandbox touch");
        assert_eq!(plain["exitCode"], 0);
        assert_eq!(std::fs::read(sandbox.join("plain.txt")).unwrap(), b"keep");
        let _ = std::fs::remove_dir_all(&sandbox);
        let _ = std::fs::remove_dir_all(&outside);
    }

    static SHELL_ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    #[cfg(unix)]
    fn execute_shell_exec_in_sandbox_returns_digests() {
        let _guard = SHELL_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let sandbox = std::env::temp_dir().join(format!("hz-eff-shell-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sandbox);
        std::fs::create_dir_all(&sandbox).unwrap();
        let expected_out = crate::canon::sha256_bytes(b"hello\n");

        let mut ledger = HermeticEffectLedger::default();
        let out = execute_params(
            &json!({
                "effectId": "eff-shell",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "shell.exec", "spec": { "argv": ["echo", "hello"] } }
            }),
            &mut ledger,
        )
        .unwrap();
        assert_eq!(out["verdict"], "settled");
        assert_eq!(out["exitCode"], 0);
        assert_eq!(out["stdoutDigest"], expected_out);
        assert_eq!(out["resultDigestStable"], true);
        assert!(
            out.get("sandboxExecWrapReason")
                .and_then(|v| v.as_str())
                .is_some(),
            "{out}"
        );
        assert!(out["sandboxExecWrapped"].is_boolean());
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    static SANDBOX_ENV_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn execute_shell_exec_refuses_bare_argv_when_require_wrap_and_helper_missing() {
        let _env_guard = SANDBOX_ENV_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _guard = SHELL_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let sandbox =
            std::env::temp_dir().join(format!("hz-eff-shell-req-wrap-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sandbox);
        std::fs::create_dir_all(&sandbox).unwrap();
        let prev_require = std::env::var("HZ_SANDBOX_REQUIRE").ok();
        let prev_bin = std::env::var("HZ_SANDBOX_EXEC_BIN").ok();
        std::env::set_var("HZ_SANDBOX_REQUIRE", "1");
        std::env::set_var(
            "HZ_SANDBOX_EXEC_BIN",
            "/nonexistent/hz-sandbox-exec-missing",
        );
        let mut ledger = HermeticEffectLedger::default();
        let err = execute_params(
            &json!({
                "effectId": "eff-shell-req-wrap",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "shell.exec", "spec": { "argv": ["true"] } }
            }),
            &mut ledger,
        )
        .unwrap_err();
        match prev_require {
            Some(v) => std::env::set_var("HZ_SANDBOX_REQUIRE", v),
            None => std::env::remove_var("HZ_SANDBOX_REQUIRE"),
        }
        match prev_bin {
            Some(v) => std::env::set_var("HZ_SANDBOX_EXEC_BIN", v),
            None => std::env::remove_var("HZ_SANDBOX_EXEC_BIN"),
        }
        assert!(err.contains("HZ_SANDBOX_REQUIRE=1"), "{err}");
        assert!(err.contains("never shell-net enforced"), "{err}");
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(unix)]
    fn execute_shell_exec_sandbox_wrap_honesty_fields() {
        let _env_guard = SANDBOX_ENV_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let sandbox =
            std::env::temp_dir().join(format!("hz-eff-shell-wrap-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sandbox);
        std::fs::create_dir_all(&sandbox).unwrap();
        let mut ledger = HermeticEffectLedger::default();
        let out = execute_params(
            &json!({
                "effectId": "eff-shell-wrap",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "shell.exec", "spec": { "argv": ["true"] } }
            }),
            &mut ledger,
        )
        .unwrap();
        let wrapped = out["sandboxExecWrapped"].as_bool().unwrap_or(false);
        let reason = out["sandboxExecWrapReason"].as_str().unwrap_or("");
        assert!(reason.contains("never shell-net enforced"));
        if wrapped {
            assert!(reason.contains("hz-sandbox-exec"));
            assert!(out
                .get("sandboxExecPath")
                .and_then(|v| v.as_str())
                .is_some());
        } else {
            assert!(reason.contains("not found") || reason.contains("bare argv"));
        }
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn execute_shell_exec_unknown_when_result_digest_unstable() {
        let phases = vec![
            EffectPhase::Allow,
            EffectPhase::Execute,
            EffectPhase::Observe,
        ];
        let verdict = reconcile(
            &phases,
            Some(HERMETIC_OBSERVE_RECEIPT_ID),
            Some(HERMETIC_OBSERVE_RECEIPT_SEQ),
            Some(false),
            None,
            None,
        );
        assert_eq!(verdict, EffectVerdict::Unknown);
    }

    #[test]
    fn execute_shell_exec_without_sandbox_refused() {
        let mut ledger = HermeticEffectLedger::default();
        let err = execute_params(
            &json!({
                "effectId": "eff-shell-open",
                "dispatch": { "kind": "shell.exec", "spec": { "argv": ["true"] } }
            }),
            &mut ledger,
        )
        .unwrap_err();
        assert!(err.contains("shell.exec"), "{}", err);
        assert!(err.contains("TypeScript"), "{}", err);
    }

    #[test]
    fn execute_shell_exec_cwd_escape_refused() {
        let sandbox = std::env::temp_dir().join(format!("hz-eff-shell-cwd-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sandbox);
        std::fs::create_dir_all(&sandbox).unwrap();
        let mut ledger = HermeticEffectLedger::default();
        let err = execute_params(
            &json!({
                "effectId": "eff-shell-cwd",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "shell.exec",
                    "spec": { "argv": ["pwd"], "cwd": "../" }
                }
            }),
            &mut ledger,
        )
        .unwrap_err();
        assert!(err.contains("sandboxRoot"), "{}", err);
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn execute_fs_read_rejects_escape() {
        let sandbox = std::env::temp_dir().join(format!("hz-eff-read-esc-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sandbox);
        std::fs::create_dir_all(&sandbox).unwrap();
        let mut ledger = HermeticEffectLedger::default();
        let err = execute_params(
            &json!({
                "effectId": "eff-read-esc",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "fs.read", "spec": { "path": "../outside" } }
            }),
            &mut ledger,
        )
        .unwrap_err();
        assert!(err.contains("sandboxRoot"), "{}", err);
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn execute_fs_batch_exact_writes_all_or_nothing_happy_path() {
        let sandbox = std::env::temp_dir().join(format!("hz-eff-batch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sandbox);
        std::fs::create_dir_all(&sandbox).unwrap();
        std::fs::write(sandbox.join("exist.txt"), b"old").unwrap();
        let pin = crate::canon::sha256_bytes(b"old");
        let mut ledger = HermeticEffectLedger::default();
        let out = execute_params(
            &json!({
                "effectId": "eff-batch",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "fs.batch",
                    "spec": {
                        "ops": [
                            {
                                "kind": "fs.write",
                                "path": "new.txt",
                                "text": "one",
                                "expectedPreimageDigest": null
                            },
                            {
                                "kind": "fs.write",
                                "path": "exist.txt",
                                "text": "two",
                                "expectedPreimageDigest": pin
                            }
                        ]
                    }
                }
            }),
            &mut ledger,
        )
        .unwrap();
        assert_eq!(out["verdict"], "settled");
        assert_eq!(out["batchOpCount"], 2);
        assert_eq!(std::fs::read(sandbox.join("new.txt")).unwrap(), b"one");
        assert_eq!(std::fs::read(sandbox.join("exist.txt")).unwrap(), b"two");
        assert_eq!(out["postimageObservationStable"], true);
        assert_eq!(out["resultDigestStable"], true);
        let paths = out["writePaths"].as_array().expect("writePaths");
        assert_eq!(paths.len(), 2);
        let digests = out["contentDigests"].as_array().expect("contentDigests");
        assert_eq!(digests.len(), 2);
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn execute_fs_batch_refuses_unknown_op_kind() {
        let sandbox = std::env::temp_dir().join(format!("hz-eff-batch-mix-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sandbox);
        std::fs::create_dir_all(&sandbox).unwrap();
        let mut ledger = HermeticEffectLedger::default();
        let err = execute_params(
            &json!({
                "effectId": "eff-batch-mix",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "fs.batch",
                    "spec": {
                        "ops": [
                            { "kind": "fs.write", "path": "a.txt", "text": "x" },
                            { "kind": "fs.fuzzy", "path": "a.txt" }
                        ]
                    }
                }
            }),
            &mut ledger,
        )
        .unwrap_err();
        assert!(err.contains("fs.batch"), "{}", err);
        assert!(
            err.contains("fs.write") || err.contains("exact") || err.contains("fs.fuzzy"),
            "{}",
            err
        );
        assert!(!sandbox.join("a.txt").exists());
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn execute_fs_batch_write_and_delete_ops() {
        let sandbox = std::env::temp_dir().join(format!("hz-eff-batch-del-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sandbox);
        std::fs::create_dir_all(&sandbox).unwrap();
        std::fs::write(sandbox.join("gone.txt"), b"bye").unwrap();
        let mut ledger = HermeticEffectLedger::default();
        let out = execute_params(
            &json!({
                "effectId": "eff-batch-del",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "fs.batch",
                    "spec": {
                        "ops": [
                            { "kind": "fs.write", "path": "keep.txt", "text": "fresh" },
                            { "kind": "fs.delete", "path": "gone.txt" }
                        ]
                    }
                }
            }),
            &mut ledger,
        )
        .unwrap();
        assert_eq!(out["verdict"], "settled", "{out}");
        assert_eq!(out["deleteCount"], 1, "{out}");
        assert_eq!(std::fs::read(sandbox.join("keep.txt")).unwrap(), b"fresh");
        assert!(!sandbox.join("gone.txt").exists());
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(unix)]
    fn execute_fs_batch_refuses_symlink_write_preimage() {
        use std::os::unix::fs::symlink;

        let sandbox = std::env::temp_dir().join(format!(
            "hz-eff-batch-symlink-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&sandbox);
        std::fs::create_dir_all(&sandbox).unwrap();
        std::fs::write(sandbox.join("real.txt"), b"real").unwrap();
        symlink("real.txt", sandbox.join("alias.txt")).unwrap();
        let mut ledger = HermeticEffectLedger::default();
        let err = execute_params(
            &json!({
                "effectId": "eff-batch-symlink",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "fs.batch",
                    "spec": {
                        "ops": [
                            { "kind": "fs.write", "path": "alias.txt", "text": "hijack" }
                        ]
                    }
                }
            }),
            &mut ledger,
        )
        .unwrap_err();
        assert!(
            err.contains("symlink") || err.contains("O_NOFOLLOW") || err.contains("identity"),
            "{err}"
        );
        assert_eq!(std::fs::read(sandbox.join("real.txt")).unwrap(), b"real");
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn execute_fs_batch_write_and_rename_ops() {
        let sandbox = std::env::temp_dir().join(format!("hz-eff-batch-ren-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sandbox);
        std::fs::create_dir_all(&sandbox).unwrap();
        std::fs::write(sandbox.join("src.txt"), b"move-me").unwrap();
        let mut ledger = HermeticEffectLedger::default();
        let out = execute_params(
            &json!({
                "effectId": "eff-batch-ren",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "fs.batch",
                    "spec": {
                        "ops": [
                            { "kind": "fs.write", "path": "extra.txt", "text": "fresh" },
                            { "kind": "fs.rename", "from": "src.txt", "to": "dst.txt" }
                        ]
                    }
                }
            }),
            &mut ledger,
        )
        .unwrap();
        assert_eq!(out["verdict"], "settled", "{out}");
        assert_eq!(out["batchOpCount"], 2, "{out}");
        assert_eq!(out["renameCount"], 1, "{out}");
        assert_eq!(std::fs::read(sandbox.join("extra.txt")).unwrap(), b"fresh");
        assert!(!sandbox.join("src.txt").exists());
        assert_eq!(std::fs::read(sandbox.join("dst.txt")).unwrap(), b"move-me");
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn execute_fs_batch_exact_write_and_edit_ops() {
        let sandbox =
            std::env::temp_dir().join(format!("hz-eff-batch-edit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sandbox);
        std::fs::create_dir_all(&sandbox).unwrap();
        std::fs::write(sandbox.join("edit.txt"), b"alpha beta gamma").unwrap();
        let mut ledger = HermeticEffectLedger::default();
        let out = execute_params(
            &json!({
                "effectId": "eff-batch-edit",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "fs.batch",
                    "spec": {
                        "ops": [
                            { "kind": "fs.write", "path": "new.txt", "text": "fresh" },
                            {
                                "kind": "fs.edit",
                                "path": "edit.txt",
                                "oldString": "beta",
                                "newString": "OMEGA"
                            }
                        ]
                    }
                }
            }),
            &mut ledger,
        )
        .unwrap();
        assert_eq!(out["verdict"], "settled", "{out}");
        assert_eq!(out["batchOpCount"], 2, "{out}");
        assert_eq!(std::fs::read(sandbox.join("new.txt")).unwrap(), b"fresh");
        assert_eq!(
            std::fs::read(sandbox.join("edit.txt")).unwrap(),
            b"alpha OMEGA gamma"
        );
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn execute_fs_batch_sequential_same_path_edits() {
        let sandbox =
            std::env::temp_dir().join(format!("hz-eff-batch-seq-edit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sandbox);
        std::fs::create_dir_all(&sandbox).unwrap();
        std::fs::write(sandbox.join("multi.txt"), b"alpha\nmiddle\nbeta\n").unwrap();
        let mut ledger = HermeticEffectLedger::default();
        let out = execute_params(
            &json!({
                "effectId": "eff-batch-seq",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "fs.batch",
                    "spec": {
                        "ops": [
                            {
                                "kind": "fs.edit",
                                "path": "multi.txt",
                                "oldString": "alpha",
                                "newString": "ALPHA"
                            },
                            {
                                "kind": "fs.edit",
                                "path": "multi.txt",
                                "oldString": "beta",
                                "newString": "BETA"
                            },
                            { "kind": "fs.write", "path": "extra.txt", "text": "z\n" }
                        ]
                    }
                }
            }),
            &mut ledger,
        )
        .unwrap();
        assert_eq!(out["verdict"], "settled", "{out}");
        // Collapsed to unique paths: multi.txt + extra.txt.
        assert_eq!(out["batchOpCount"], 2, "{out}");
        assert_eq!(
            std::fs::read(sandbox.join("multi.txt")).unwrap(),
            b"ALPHA\nmiddle\nBETA\n"
        );
        assert_eq!(std::fs::read(sandbox.join("extra.txt")).unwrap(), b"z\n");
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn execute_fs_batch_refuses_stale_preimage_before_any_write() {
        let sandbox =
            std::env::temp_dir().join(format!("hz-eff-batch-stale-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sandbox);
        std::fs::create_dir_all(&sandbox).unwrap();
        std::fs::write(sandbox.join("a.txt"), b"A").unwrap();
        std::fs::write(sandbox.join("b.txt"), b"B").unwrap();
        let mut ledger = HermeticEffectLedger::default();
        let err = execute_params(
            &json!({
                "effectId": "eff-batch-stale",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "fs.batch",
                    "spec": {
                        "ops": [
                            {
                                "kind": "fs.write",
                                "path": "a.txt",
                                "text": "A2",
                                "expectedPreimageDigest": crate::canon::sha256_bytes(b"A")
                            },
                            {
                                "kind": "fs.write",
                                "path": "b.txt",
                                "text": "B2",
                                "expectedPreimageDigest": "0000000000000000000000000000000000000000000000000000000000000000"
                            }
                        ]
                    }
                }
            }),
            &mut ledger,
        )
        .unwrap_err();
        assert!(err.contains("preimage"), "{}", err);
        assert_eq!(std::fs::read(sandbox.join("a.txt")).unwrap(), b"A");
        assert_eq!(std::fs::read(sandbox.join("b.txt")).unwrap(), b"B");
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn observe_rename_recovery_rejects_destination_not_matching_source_preimage() {
        let sandbox =
            std::env::temp_dir().join(format!("hz-eff-rename-pin-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&sandbox).unwrap();
        let from = sandbox.join("old.txt");
        let to = sandbox.join("new.txt");
        let original = b"source-intent";
        let expected = crate::canon::sha256_bytes(original);
        std::fs::write(&from, original).unwrap();
        std::fs::rename(&from, &to).unwrap();
        std::fs::write(&to, b"replacement-after-rename").unwrap();

        let direct = json!({
            "effectId": "rename-pin-direct",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "fs.rename", "spec": {
                "from": "old.txt",
                "to": "new.txt",
                "expectedPreimageDigest": expected
            } }
        });
        let direct_refused = observe_intended_fs_rename_settlement(&direct).unwrap_err();
        assert!(
            direct_refused.contains("preimage") || direct_refused.contains("destination"),
            "{direct_refused}"
        );
        let mut unpinned = direct.clone();
        unpinned["dispatch"]["spec"]
            .as_object_mut()
            .unwrap()
            .remove("expectedPreimageDigest");
        let missing_pin = observe_intended_fs_rename_settlement(&unpinned).unwrap_err();
        assert!(
            missing_pin.contains("expectedPreimageDigest"),
            "{missing_pin}"
        );
        let batch = json!({
            "effectId": "rename-pin-batch",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "fs.batch", "spec": { "ops": [{
                "kind": "fs.rename",
                "from": "old.txt",
                "to": "new.txt",
                "expectedPreimageDigest": expected
            }] } }
        });
        let batch_refused = observe_intended_fs_batch_settlement(&batch).unwrap_err();
        assert!(
            batch_refused.contains("preimage") || batch_refused.contains("destination"),
            "{batch_refused}"
        );
        assert!(!from.exists(), "refusal must not restore the rename source");
        assert_eq!(std::fs::read(&to).unwrap(), b"replacement-after-rename");
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn observe_intended_fs_rename_settlement_proves_disk_state() {
        let sandbox =
            std::env::temp_dir().join(format!("hz-eff-observe-rename-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sandbox);
        std::fs::create_dir_all(&sandbox).unwrap();
        std::fs::write(sandbox.join("old.txt"), b"renamed-bytes").unwrap();
        std::fs::rename(sandbox.join("old.txt"), sandbox.join("new.txt")).unwrap();
        let params = json!({
            "effectId": "rename-observe",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "fs.rename", "spec": { "from": "old.txt", "to": "new.txt", "expectedPreimageDigest": crate::canon::sha256_bytes(b"renamed-bytes") } }
        });
        let observed = observe_intended_fs_rename_settlement(&params).unwrap();
        assert_eq!(observed["verdict"], json!("settled"));
        assert_eq!(
            observed["contentDigest"],
            json!(crate::canon::sha256_bytes(b"renamed-bytes"))
        );
        assert_eq!(observed["resultDigestStable"], json!(true));
        assert!(observed["renameFromPath"]
            .as_str()
            .unwrap()
            .replace('\\', "/")
            .ends_with("old.txt"));
        assert!(observed["renameToPath"]
            .as_str()
            .unwrap()
            .replace('\\', "/")
            .ends_with("new.txt"));
        // A source that is still present must not prove a rename.
        std::fs::write(sandbox.join("old.txt"), b"still-here").unwrap();
        let refused = observe_intended_fs_rename_settlement(&params).unwrap_err();
        assert!(
            refused.contains("source") || refused.contains("absent"),
            "{refused}"
        );
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[cfg(unix)]
    #[test]
    fn observe_intended_shell_exec_settlement_replays_readonly_intent() {
        let sandbox =
            std::env::temp_dir().join(format!("hz-eff-observe-shell-{}", std::process::id()));
        let _ = fs::remove_dir_all(&sandbox);
        fs::create_dir_all(&sandbox).unwrap();
        // `echo` is explicitly classified as stream-only and emits deterministic output.
        let argv = vec!["echo".to_string(), "observe-settle".to_string()];

        let observation = replay_readonly_shell_for_observation(&argv, &sandbox).unwrap();
        let expected = crate::canon::sha256_hex(&crate::canon::canonical_json(&json!({
            "exitCode": observation["exitCode"],
            "stdoutDigest": observation["stdoutDigest"],
            "stderrDigest": observation["stderrDigest"],
        })));
        let params = json!({
            "effectId": "shell-observe",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "shell.exec", "spec": {
                "argv": argv,
                "readOnlyReplay": true,
                "expectedResultDigest": expected
            } }
        });
        let settled = observe_intended_shell_exec_settlement(&params).unwrap();
        assert_eq!(settled["verdict"], json!("settled"), "{settled}");
        assert_eq!(settled["replayed"], json!(true));
        assert_eq!(settled["exitCode"], observation["exitCode"]);

        // Without the explicit read-only assertion the observer refuses.
        let unsafe_params = json!({
            "effectId": "shell-observe-unsafe",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "shell.exec", "spec": {
                "argv": argv,
                "expectedResultDigest": expected
            } }
        });
        let refused = observe_intended_shell_exec_settlement(&unsafe_params).unwrap_err();
        assert!(refused.contains("readOnlyReplay"), "{refused}");

        // A wrong expected digest fails closed too.
        let wrong = json!({
            "effectId": "shell-observe-wrong",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "shell.exec", "spec": {
                "argv": argv,
                "readOnlyReplay": true,
                "expectedResultDigest": "0".repeat(64)
            } }
        });
        let refused = observe_intended_shell_exec_settlement(&wrong).unwrap_err();
        assert!(refused.contains("digest"), "{refused}");

        // Arbitrary FS (not reduced) is refused even with a caller assertion.
        let mutating = json!({
            "effectId": "shell-observe-mutating",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "shell.exec", "spec": {
                "argv": ["rm", "-rf", "x.txt"],
                "readOnlyReplay": true,
                "expectedResultDigest": expected
            } }
        });
        let refused = observe_intended_shell_exec_settlement(&mutating).unwrap_err();
        assert!(
            refused.contains("mutating") || refused.contains("arbitrary_fs"),
            "{refused}"
        );
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn observe_intended_shell_exec_settlement_reduced_mkdir_via_postimage() {
        let sandbox = std::env::temp_dir().join(format!(
            "hz-eff-observe-shell-mkdir-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let _ = fs::remove_dir_all(&sandbox);
        fs::create_dir_all(sandbox.join("already")).unwrap();
        // Simulate post-execute state: mkdir -p already created the leaf.
        fs::create_dir_all(sandbox.join("already/new/leaf")).unwrap();
        let params = json!({
            "effectId": "shell-observe-mkdir",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "shell.exec", "spec": {
                "argv": ["mkdir", "-p", "already/new/leaf"]
            } }
        });
        let settled = observe_intended_shell_exec_settlement(&params).unwrap();
        assert_eq!(settled["verdict"], json!("settled"), "{settled}");
        assert_eq!(settled["reducedFsPostimageReplay"], json!(true));
        assert_eq!(settled["exitCode"], json!(0));
        assert!(settled["resultDigestStable"].as_bool().unwrap());
        let rows = settled["shellPostimages"].as_array().unwrap();
        assert!(rows.len() >= 2, "{rows:?}");
        // Missing directory fails closed (no re-mutate).
        let _ = fs::remove_dir_all(sandbox.join("already/new"));
        let refused = observe_intended_shell_exec_settlement(&params).unwrap_err();
        assert!(
            refused.contains("unstable") || refused.contains("postimage") || refused.contains("absent") || refused.contains("present"),
            "{refused}"
        );
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn observe_intended_shell_exec_settlement_reduced_touch_via_postimage() {
        let sandbox = std::env::temp_dir().join(format!(
            "hz-eff-observe-shell-touch-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let _ = fs::remove_dir_all(&sandbox);
        fs::create_dir_all(&sandbox).unwrap();
        // Simulate post-execute state: touch already created the leaf.
        fs::write(sandbox.join("note.txt"), b"").unwrap();
        let params = json!({
            "effectId": "shell-observe-touch",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "shell.exec", "spec": {
                "argv": ["touch", "note.txt"]
            } }
        });
        let settled = observe_intended_shell_exec_settlement(&params).unwrap();
        assert_eq!(settled["verdict"], json!("settled"), "{settled}");
        assert_eq!(settled["reducedFsPostimageReplay"], json!(true));
        assert_eq!(settled["exitCode"], json!(0));
        assert!(settled["resultDigestStable"].as_bool().unwrap());
        let rows = settled["shellPostimages"].as_array().unwrap();
        assert!(!rows.is_empty(), "{rows:?}");
        // Missing file fails closed (no re-mutate).
        let _ = fs::remove_file(sandbox.join("note.txt"));
        let refused = observe_intended_shell_exec_settlement(&params).unwrap_err();
        assert!(
            refused.contains("unstable")
                || refused.contains("postimage")
                || refused.contains("absent")
                || refused.contains("present"),
            "{refused}"
        );
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn observe_intended_shell_exec_settlement_reduced_chmod_via_postimage() {
        let sandbox = std::env::temp_dir().join(format!(
            "hz-eff-observe-shell-chmod-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let _ = fs::remove_dir_all(&sandbox);
        fs::create_dir_all(&sandbox).unwrap();
        // Simulate post-execute state: chmod already applied to an existing leaf.
        let leaf = sandbox.join("mode.txt");
        fs::write(&leaf, b"x").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(&leaf).unwrap().permissions();
            perms.set_mode(0o644);
            fs::set_permissions(&leaf, perms).unwrap();
        }
        let params = json!({
            "effectId": "shell-observe-chmod",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "shell.exec", "spec": {
                "argv": ["chmod", "644", "mode.txt"]
            } }
        });
        let settled = observe_intended_shell_exec_settlement(&params).unwrap();
        assert_eq!(settled["verdict"], json!("settled"), "{settled}");
        assert_eq!(settled["reducedFsPostimageReplay"], json!(true));
        assert_eq!(settled["exitCode"], json!(0));
        assert!(settled["resultDigestStable"].as_bool().unwrap());
        let rows = settled["shellPostimages"].as_array().unwrap();
        assert!(!rows.is_empty(), "{rows:?}");
        // Missing file fails closed (no re-mutate).
        let _ = fs::remove_file(&leaf);
        let refused = observe_intended_shell_exec_settlement(&params).unwrap_err();
        assert!(
            refused.contains("unstable")
                || refused.contains("postimage")
                || refused.contains("absent")
                || refused.contains("present"),
            "{refused}"
        );
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn observe_intended_shell_exec_settlement_reduced_rm_via_postimage() {
        let sandbox = std::env::temp_dir().join(format!(
            "hz-eff-observe-shell-rm-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let _ = fs::remove_dir_all(&sandbox);
        fs::create_dir_all(&sandbox).unwrap();
        // Simulate post-execute state: rm already deleted the leaf (absent proof).
        let params = json!({
            "effectId": "shell-observe-rm",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "shell.exec", "spec": {
                "argv": ["rm", "-f", "gone.txt"]
            } }
        });
        let settled = observe_intended_shell_exec_settlement(&params).unwrap();
        assert_eq!(settled["verdict"], json!("settled"), "{settled}");
        assert_eq!(settled["reducedFsPostimageReplay"], json!(true));
        assert_eq!(settled["exitCode"], json!(0));
        assert!(settled["resultDigestStable"].as_bool().unwrap());
        let rows = settled["shellPostimages"].as_array().unwrap();
        assert!(!rows.is_empty(), "{rows:?}");
        // Reappearing leaf fails closed (no re-mutate).
        fs::write(sandbox.join("gone.txt"), b"resurrected").unwrap();
        let refused = observe_intended_shell_exec_settlement(&params).unwrap_err();
        assert!(
            refused.contains("unstable")
                || refused.contains("postimage")
                || refused.contains("absent")
                || refused.contains("present"),
            "{refused}"
        );
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn observe_intended_shell_exec_settlement_reduced_rmdir_via_postimage() {
        let sandbox = std::env::temp_dir().join(format!(
            "hz-eff-observe-shell-rmdir-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let _ = fs::remove_dir_all(&sandbox);
        fs::create_dir_all(&sandbox).unwrap();
        // Simulate post-execute state: rmdir already removed the empty dir.
        let params = json!({
            "effectId": "shell-observe-rmdir",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "shell.exec", "spec": {
                "argv": ["rmdir", "empty-dir"]
            } }
        });
        let settled = observe_intended_shell_exec_settlement(&params).unwrap();
        assert_eq!(settled["verdict"], json!("settled"), "{settled}");
        assert_eq!(settled["reducedFsPostimageReplay"], json!(true));
        assert_eq!(settled["exitCode"], json!(0));
        assert!(settled["resultDigestStable"].as_bool().unwrap());
        let rows = settled["shellPostimages"].as_array().unwrap();
        assert!(!rows.is_empty(), "{rows:?}");
        // Reappearing directory fails closed (no re-mutate).
        fs::create_dir_all(sandbox.join("empty-dir")).unwrap();
        let refused = observe_intended_shell_exec_settlement(&params).unwrap_err();
        assert!(
            refused.contains("unstable")
                || refused.contains("postimage")
                || refused.contains("absent")
                || refused.contains("present"),
            "{refused}"
        );
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn observe_intended_shell_exec_settlement_reduced_truncate_via_postimage() {
        let sandbox = std::env::temp_dir().join(format!(
            "hz-eff-observe-shell-truncate-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let _ = fs::remove_dir_all(&sandbox);
        fs::create_dir_all(&sandbox).unwrap();
        // Simulate post-execute state: truncate already zeroed the leaf.
        let leaf = sandbox.join("sized.txt");
        fs::write(&leaf, b"").unwrap();
        let params = json!({
            "effectId": "shell-observe-truncate",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "shell.exec", "spec": {
                "argv": ["truncate", "-s", "0", "sized.txt"]
            } }
        });
        let settled = observe_intended_shell_exec_settlement(&params).unwrap();
        assert_eq!(settled["verdict"], json!("settled"), "{settled}");
        assert_eq!(settled["reducedFsPostimageReplay"], json!(true));
        assert_eq!(settled["exitCode"], json!(0));
        assert!(settled["resultDigestStable"].as_bool().unwrap());
        let rows = settled["shellPostimages"].as_array().unwrap();
        assert!(!rows.is_empty(), "{rows:?}");
        // Missing file fails closed (no re-mutate).
        let _ = fs::remove_file(&leaf);
        let refused = observe_intended_shell_exec_settlement(&params).unwrap_err();
        assert!(
            refused.contains("unstable")
                || refused.contains("postimage")
                || refused.contains("absent")
                || refused.contains("present"),
            "{refused}"
        );
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn observe_intended_shell_exec_settlement_reduced_tee_via_postimage() {
        let sandbox = std::env::temp_dir().join(format!(
            "hz-eff-observe-shell-tee-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let _ = fs::remove_dir_all(&sandbox);
        fs::create_dir_all(&sandbox).unwrap();
        // Simulate post-execute state: tee already wrote the leaf (**1234**).
        let leaf = sandbox.join("out.txt");
        fs::write(&leaf, b"payload-tee\n").unwrap();
        let params = json!({
            "effectId": "shell-observe-tee",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "shell.exec", "spec": {
                "argv": ["tee", "out.txt"]
            } }
        });
        let settled = observe_intended_shell_exec_settlement(&params).unwrap();
        assert_eq!(settled["verdict"], json!("settled"), "{settled}");
        assert_eq!(settled["reducedFsPostimageReplay"], json!(true));
        assert_eq!(settled["exitCode"], json!(0));
        assert!(settled["resultDigestStable"].as_bool().unwrap());
        let rows = settled["shellPostimages"].as_array().unwrap();
        assert_eq!(rows.len(), 1, "{rows:?}");
        assert_eq!(rows[0]["via"], json!("shell.tee"));
        assert_eq!(rows[0]["state"], json!("present"));
        // Missing file fails closed (no re-mutate).
        let _ = fs::remove_file(&leaf);
        let refused = observe_intended_shell_exec_settlement(&params).unwrap_err();
        assert!(
            refused.contains("unstable")
                || refused.contains("postimage")
                || refused.contains("absent")
                || refused.contains("present"),
            "{refused}"
        );
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn observe_intended_shell_exec_settlement_reduced_tee_multi_via_postimage() {
        let sandbox = std::env::temp_dir().join(format!(
            "hz-eff-observe-shell-tee-m-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let _ = fs::remove_dir_all(&sandbox);
        fs::create_dir_all(&sandbox).unwrap();
        // Simulate post-execute multi-path tee (**1238**).
        fs::write(sandbox.join("a.txt"), b"multi\n").unwrap();
        fs::write(sandbox.join("b.txt"), b"multi\n").unwrap();
        let params = json!({
            "effectId": "shell-observe-tee-multi",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "shell.exec", "spec": {
                "argv": ["tee", "a.txt", "b.txt"]
            } }
        });
        let settled = observe_intended_shell_exec_settlement(&params).unwrap();
        assert_eq!(settled["verdict"], json!("settled"), "{settled}");
        assert_eq!(settled["reducedFsPostimageReplay"], json!(true));
        let rows = settled["shellPostimages"].as_array().unwrap();
        assert_eq!(rows.len(), 2, "{rows:?}");
        assert!(rows.iter().all(|r| r["via"] == json!("shell.tee")));
        let _ = fs::remove_file(sandbox.join("b.txt"));
        let refused = observe_intended_shell_exec_settlement(&params).unwrap_err();
        assert!(
            refused.contains("unstable")
                || refused.contains("postimage")
                || refused.contains("absent")
                || refused.contains("present"),
            "{refused}"
        );
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn observe_intended_shell_exec_settlement_reduced_tee_append_via_postimage() {
        let sandbox = std::env::temp_dir().join(format!(
            "hz-eff-observe-shell-tee-a-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let _ = fs::remove_dir_all(&sandbox);
        fs::create_dir_all(&sandbox).unwrap();
        // Simulate post-execute state: tee -a already appended (**1237**).
        let leaf = sandbox.join("out.txt");
        fs::write(&leaf, b"prior\nmore\n").unwrap();
        let params = json!({
            "effectId": "shell-observe-tee-a",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "shell.exec", "spec": {
                "argv": ["tee", "-a", "out.txt"]
            } }
        });
        let settled = observe_intended_shell_exec_settlement(&params).unwrap();
        assert_eq!(settled["verdict"], json!("settled"), "{settled}");
        assert_eq!(settled["reducedFsPostimageReplay"], json!(true));
        assert_eq!(settled["exitCode"], json!(0));
        assert!(settled["resultDigestStable"].as_bool().unwrap());
        let rows = settled["shellPostimages"].as_array().unwrap();
        assert_eq!(rows.len(), 1, "{rows:?}");
        assert_eq!(rows[0]["via"], json!("shell.tee_append"));
        assert_eq!(rows[0]["state"], json!("present"));
        let _ = fs::remove_file(&leaf);
        let refused = observe_intended_shell_exec_settlement(&params).unwrap_err();
        assert!(
            refused.contains("unstable")
                || refused.contains("postimage")
                || refused.contains("absent")
                || refused.contains("present"),
            "{refused}"
        );
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn observe_intended_shell_exec_settlement_reduced_tee_ignore_interrupts_via_postimage() {
        let sandbox = std::env::temp_dir().join(format!(
            "hz-eff-observe-shell-tee-i-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let _ = fs::remove_dir_all(&sandbox);
        fs::create_dir_all(&sandbox).unwrap();
        // Ruling **1247**: tee -i / -ai share Tee / TeeAppend postimage settle.
        let leaf = sandbox.join("out.txt");
        fs::write(&leaf, b"payload-tee-i\n").unwrap();
        let params = json!({
            "effectId": "shell-observe-tee-i",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "shell.exec", "spec": {
                "argv": ["tee", "-i", "out.txt"]
            } }
        });
        let settled = observe_intended_shell_exec_settlement(&params).unwrap();
        assert_eq!(settled["verdict"], json!("settled"), "{settled}");
        assert_eq!(settled["reducedFsPostimageReplay"], json!(true));
        let rows = settled["shellPostimages"].as_array().unwrap();
        assert_eq!(rows.len(), 1, "{rows:?}");
        assert_eq!(rows[0]["via"], json!("shell.tee"));

        fs::write(&leaf, b"prior\nmore\n").unwrap();
        let params_ai = json!({
            "effectId": "shell-observe-tee-ai",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "shell.exec", "spec": {
                "argv": ["tee", "-ai", "out.txt"]
            } }
        });
        let settled_ai = observe_intended_shell_exec_settlement(&params_ai).unwrap();
        assert_eq!(settled_ai["verdict"], json!("settled"), "{settled_ai}");
        let rows_ai = settled_ai["shellPostimages"].as_array().unwrap();
        assert_eq!(rows_ai[0]["via"], json!("shell.tee_append"));
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn observe_intended_shell_exec_settlement_reduced_sponge_via_postimage() {
        let sandbox = std::env::temp_dir().join(format!(
            "hz-eff-observe-shell-sponge-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let _ = fs::remove_dir_all(&sandbox);
        fs::create_dir_all(&sandbox).unwrap();
        // Ruling **1259**: sponge postimage settle (present leaf).
        let leaf = sandbox.join("out.txt");
        fs::write(&leaf, b"absorbed\n").unwrap();
        let params = json!({
            "effectId": "shell-observe-sponge",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "shell.exec", "spec": {
                "argv": ["sponge", "out.txt"]
            } }
        });
        let settled = observe_intended_shell_exec_settlement(&params).unwrap();
        assert_eq!(settled["verdict"], json!("settled"), "{settled}");
        assert_eq!(settled["reducedFsPostimageReplay"], json!(true));
        let rows = settled["shellPostimages"].as_array().unwrap();
        assert_eq!(rows.len(), 1, "{rows:?}");
        assert_eq!(rows[0]["via"], json!("shell.sponge"));
        let _ = fs::remove_file(&leaf);
        let refused = observe_intended_shell_exec_settlement(&params).unwrap_err();
        assert!(
            refused.contains("unstable")
                || refused.contains("postimage")
                || refused.contains("absent")
                || refused.contains("present"),
            "{refused}"
        );
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn observe_intended_shell_exec_settlement_reduced_ln_via_postimage() {
        let sandbox = std::env::temp_dir().join(format!(
            "hz-eff-observe-shell-ln-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let _ = fs::remove_dir_all(&sandbox);
        fs::create_dir_all(&sandbox).unwrap();
        // Simulate post-execute state: hardlink already created.
        fs::write(sandbox.join("tgt.txt"), b"payload").unwrap();
        fs::hard_link(sandbox.join("tgt.txt"), sandbox.join("link.txt")).unwrap();
        let params = json!({
            "effectId": "shell-observe-ln",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "shell.exec", "spec": {
                "argv": ["ln", "tgt.txt", "link.txt"]
            } }
        });
        let settled = observe_intended_shell_exec_settlement(&params).unwrap();
        assert_eq!(settled["verdict"], json!("settled"), "{settled}");
        assert_eq!(settled["reducedFsPostimageReplay"], json!(true));
        assert_eq!(settled["exitCode"], json!(0));
        assert!(settled["resultDigestStable"].as_bool().unwrap());
        let rows = settled["shellPostimages"].as_array().unwrap();
        assert!(!rows.is_empty(), "{rows:?}");
        // Missing link fails closed (no re-mutate).
        let _ = fs::remove_file(sandbox.join("link.txt"));
        let refused = observe_intended_shell_exec_settlement(&params).unwrap_err();
        assert!(
            refused.contains("unstable")
                || refused.contains("postimage")
                || refused.contains("absent")
                || refused.contains("present"),
            "{refused}"
        );
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn observe_intended_shell_exec_settlement_reduced_cp_via_postimage() {
        let sandbox = std::env::temp_dir().join(format!(
            "hz-eff-observe-shell-cp-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let _ = fs::remove_dir_all(&sandbox);
        fs::create_dir_all(&sandbox).unwrap();
        // Simulate post-execute state: cp already copied src→dst.
        fs::write(sandbox.join("src.txt"), b"payload").unwrap();
        fs::write(sandbox.join("dst.txt"), b"payload").unwrap();
        let params = json!({
            "effectId": "shell-observe-cp",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "shell.exec", "spec": {
                "argv": ["cp", "src.txt", "dst.txt"]
            } }
        });
        let settled = observe_intended_shell_exec_settlement(&params).unwrap();
        assert_eq!(settled["verdict"], json!("settled"), "{settled}");
        assert_eq!(settled["reducedFsPostimageReplay"], json!(true));
        assert_eq!(settled["exitCode"], json!(0));
        assert!(settled["resultDigestStable"].as_bool().unwrap());
        let rows = settled["shellPostimages"].as_array().unwrap();
        assert!(!rows.is_empty(), "{rows:?}");
        // Missing dest fails closed (no re-mutate).
        let _ = fs::remove_file(sandbox.join("dst.txt"));
        let refused = observe_intended_shell_exec_settlement(&params).unwrap_err();
        assert!(
            refused.contains("unstable")
                || refused.contains("postimage")
                || refused.contains("absent")
                || refused.contains("present"),
            "{refused}"
        );
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn observe_intended_shell_exec_settlement_reduced_mv_via_postimage() {
        let sandbox = std::env::temp_dir().join(format!(
            "hz-eff-observe-shell-mv-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let _ = fs::remove_dir_all(&sandbox);
        fs::create_dir_all(&sandbox).unwrap();
        // Simulate post-execute state: mv already moved src→dst (src absent).
        fs::write(sandbox.join("dst.txt"), b"payload").unwrap();
        let params = json!({
            "effectId": "shell-observe-mv",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "shell.exec", "spec": {
                "argv": ["mv", "src.txt", "dst.txt"]
            } }
        });
        let settled = observe_intended_shell_exec_settlement(&params).unwrap();
        assert_eq!(settled["verdict"], json!("settled"), "{settled}");
        assert_eq!(settled["reducedFsPostimageReplay"], json!(true));
        assert_eq!(settled["exitCode"], json!(0));
        assert!(settled["resultDigestStable"].as_bool().unwrap());
        let rows = settled["shellPostimages"].as_array().unwrap();
        assert!(rows.len() >= 2, "{rows:?}");
        // Reappearing src fails closed (no re-mutate).
        fs::write(sandbox.join("src.txt"), b"resurrected").unwrap();
        let refused = observe_intended_shell_exec_settlement(&params).unwrap_err();
        assert!(
            refused.contains("unstable")
                || refused.contains("postimage")
                || refused.contains("absent")
                || refused.contains("present"),
            "{refused}"
        );
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn observe_intended_shell_exec_settlement_reduced_install_via_postimage() {
        let sandbox = std::env::temp_dir().join(format!(
            "hz-eff-observe-shell-install-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let _ = fs::remove_dir_all(&sandbox);
        fs::create_dir_all(&sandbox).unwrap();
        // Simulate post-execute state: install already copied src→dst.
        fs::write(sandbox.join("src.bin"), b"payload").unwrap();
        fs::write(sandbox.join("dst.bin"), b"payload").unwrap();
        let params = json!({
            "effectId": "shell-observe-install",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "shell.exec", "spec": {
                "argv": ["install", "src.bin", "dst.bin"]
            } }
        });
        let settled = observe_intended_shell_exec_settlement(&params).unwrap();
        assert_eq!(settled["verdict"], json!("settled"), "{settled}");
        assert_eq!(settled["reducedFsPostimageReplay"], json!(true));
        assert_eq!(settled["exitCode"], json!(0));
        assert!(settled["resultDigestStable"].as_bool().unwrap());
        let rows = settled["shellPostimages"].as_array().unwrap();
        assert!(!rows.is_empty(), "{rows:?}");
        // Missing dest fails closed (no re-mutate).
        let _ = fs::remove_file(sandbox.join("dst.bin"));
        let refused = observe_intended_shell_exec_settlement(&params).unwrap_err();
        assert!(
            refused.contains("unstable")
                || refused.contains("postimage")
                || refused.contains("absent")
                || refused.contains("present"),
            "{refused}"
        );
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(unix)]
    fn observe_intended_shell_exec_settlement_reduced_ln_s_via_postimage() {
        let sandbox = std::env::temp_dir().join(format!(
            "hz-eff-observe-shell-ln-s-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let _ = fs::remove_dir_all(&sandbox);
        fs::create_dir_all(&sandbox).unwrap();
        // Simulate post-execute state: symlink already created.
        fs::write(sandbox.join("tgt.txt"), b"payload").unwrap();
        std::os::unix::fs::symlink("tgt.txt", sandbox.join("link.txt")).unwrap();
        let params = json!({
            "effectId": "shell-observe-ln-s",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "shell.exec", "spec": {
                "argv": ["ln", "-s", "tgt.txt", "link.txt"]
            } }
        });
        let settled = observe_intended_shell_exec_settlement(&params).unwrap();
        assert_eq!(settled["verdict"], json!("settled"), "{settled}");
        assert_eq!(settled["reducedFsPostimageReplay"], json!(true));
        assert_eq!(settled["exitCode"], json!(0));
        assert!(settled["resultDigestStable"].as_bool().unwrap());
        let rows = settled["shellPostimages"].as_array().unwrap();
        assert!(!rows.is_empty(), "{rows:?}");
        // Missing link fails closed (no re-mutate).
        let _ = fs::remove_file(sandbox.join("link.txt"));
        let refused = observe_intended_shell_exec_settlement(&params).unwrap_err();
        assert!(
            refused.contains("unstable")
                || refused.contains("postimage")
                || refused.contains("absent")
                || refused.contains("present"),
            "{refused}"
        );
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn observe_intended_shell_exec_settlement_reduced_install_d_via_postimage() {
        let sandbox = std::env::temp_dir().join(format!(
            "hz-eff-observe-shell-install-d-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let _ = fs::remove_dir_all(&sandbox);
        fs::create_dir_all(sandbox.join("already")).unwrap();
        // Simulate post-execute state: install -d already created the leaf.
        fs::create_dir_all(sandbox.join("already/new/leaf")).unwrap();
        let params = json!({
            "effectId": "shell-observe-install-d",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "shell.exec", "spec": {
                "argv": ["install", "-d", "already/new/leaf"]
            } }
        });
        let settled = observe_intended_shell_exec_settlement(&params).unwrap();
        assert_eq!(settled["verdict"], json!("settled"), "{settled}");
        assert_eq!(settled["reducedFsPostimageReplay"], json!(true));
        assert_eq!(settled["exitCode"], json!(0));
        assert!(settled["resultDigestStable"].as_bool().unwrap());
        let rows = settled["shellPostimages"].as_array().unwrap();
        assert!(rows.len() >= 2, "{rows:?}");
        // Missing directory fails closed (no re-mutate).
        let _ = fs::remove_dir_all(sandbox.join("already/new"));
        let refused = observe_intended_shell_exec_settlement(&params).unwrap_err();
        assert!(
            refused.contains("unstable")
                || refused.contains("postimage")
                || refused.contains("absent")
                || refused.contains("present"),
            "{refused}"
        );
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn observe_intended_shell_exec_settlement_refuses_unknown_program_before_spawn() {
        let sandbox = std::env::temp_dir().join(format!(
            "hz-eff-observe-shell-unknown-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&sandbox);
        fs::create_dir_all(&sandbox).unwrap();
        let sentinel = sandbox.join("should-not-be-created");
        let exe = std::env::current_exe().unwrap();
        let argv = vec![
            exe.to_string_lossy().to_string(),
            "--exact".to_string(),
            "effect_host::tests::unknown_shell_observe_side_effect_probe".to_string(),
            "--nocapture".to_string(),
            "--".to_string(),
            sentinel.to_string_lossy().to_string(),
        ];
        assert_eq!(
            crate::effect_evidence::classify_shell_argv_side_effect(&argv),
            crate::effect_evidence::ShellSideEffectClass::Unknown
        );
        let params = json!({
            "effectId": "shell-observe-unknown",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "shell.exec", "spec": {
                "argv": argv,
                "readOnlyReplay": true,
                "expectedResultDigest": "0000000000000000000000000000000000000000000000000000000000000000"
            } }
        });

        let refused = observe_intended_shell_exec_settlement(&params).unwrap_err();
        assert!(
            !sentinel.exists(),
            "unknown executable was spawned during observe-settle: {refused}"
        );
        assert!(refused.contains("unknown"), "{refused}");
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn unknown_shell_observe_side_effect_probe() {
        let mut args = std::env::args();
        if args.find(|arg| arg == "--").is_some() {
            if let Some(sentinel) = args.next() {
                fs::write(sentinel, b"side effect").unwrap();
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn observe_intended_shell_exec_settlement_timeout_fails_closed() {
        let argv = vec!["sleep".to_string(), "5".to_string()];
        let sandbox = std::env::temp_dir().join(format!(
            "hz-eff-observe-shell-timeout-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&sandbox);
        fs::create_dir_all(&sandbox).unwrap();
        let params = json!({
            "effectId": "shell-timeout",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "shell.exec", "spec": {
                "argv": argv,
                "readOnlyReplay": true,
                "expectedResultDigest": "0".repeat(64)
            } }
        });
        std::env::set_var("HZ_SHELL_EXEC_TIMEOUT_MS", "1000");
        let result = observe_intended_shell_exec_settlement(&params);
        std::env::remove_var("HZ_SHELL_EXEC_TIMEOUT_MS");
        let _ = fs::remove_dir_all(&sandbox);
        let err = result.unwrap_err();
        assert!(err.contains("timed out"), "{err}");
    }

    #[test]
    fn observe_intended_fs_batch_settlement_proves_every_distinct_path() {
        let sandbox =
            std::env::temp_dir().join(format!("hz-eff-observe-batch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sandbox);
        std::fs::create_dir_all(&sandbox).unwrap();
        // Simulate a batch that already executed: two distinct exact writes.
        std::fs::write(sandbox.join("a.txt"), b"new-A").unwrap();
        std::fs::write(sandbox.join("c.txt"), b"new-C").unwrap();
        let params = json!({
            "effectId": "batch-observe",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "fs.batch", "spec": { "ops": [
                { "kind": "fs.write", "path": "a.txt", "text": "new-A" },
                { "kind": "fs.write", "path": "c.txt", "text": "new-C" }
            ] } }
        });
        let observed = observe_intended_fs_batch_settlement(&params).unwrap();
        assert_eq!(observed["verdict"], json!("settled"));
        assert_eq!(observed["batchOpCount"], json!(2));
        assert_eq!(observed["contentDigests"].as_array().unwrap().len(), 2);

        // One path drifted after execution: the batch must not settle.
        std::fs::write(sandbox.join("c.txt"), b"wrong").unwrap();
        let drifted = observe_intended_fs_batch_settlement(&params).unwrap_err();
        assert!(
            drifted.contains("digest") || drifted.contains("intent"),
            "{drifted}"
        );

        // edit → write on one path still refuses (final write cannot prove the
        // intermediate edit independently, and last-kind is write not edit).
        let edit_then_write = json!({
            "effectId": "batch-dup",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "fs.batch", "spec": { "ops": [
                { "kind": "fs.edit", "path": "a.txt", "oldString": "new-A", "newString": "other" },
                { "kind": "fs.write", "path": "a.txt", "text": "new-A" }
            ] } }
        });
        let refused = observe_intended_fs_batch_settlement(&edit_then_write).unwrap_err();
        assert!(refused.contains("duplicate"), "{refused}");

        // Two exact writes to the SAME path are independently observable: the
        // final bytes must match the last write's payload.
        let sequential = json!({
            "effectId": "batch-same-path",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "fs.batch", "spec": { "ops": [
                { "kind": "fs.write", "path": "a.txt", "text": "intermediate" },
                { "kind": "fs.write", "path": "a.txt", "text": "final" }
            ] } }
        });
        std::fs::write(sandbox.join("a.txt"), b"final").unwrap();
        let observed_same = observe_intended_fs_batch_settlement(&sequential).unwrap();
        assert_eq!(
            observed_same["verdict"],
            json!("settled"),
            "{observed_same}"
        );
        assert_eq!(observed_same["batchOpCount"], json!(2));

        // write → edit on one path settles when the final edit observer matches disk.
        let mixed = json!({
            "effectId": "batch-same-path-mixed",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "fs.batch", "spec": { "ops": [
                { "kind": "fs.write", "path": "a.txt", "text": "final" },
                { "kind": "fs.edit", "path": "a.txt", "oldString": "final", "newString": "else" }
            ] } }
        });
        std::fs::write(sandbox.join("a.txt"), b"else").unwrap();
        let settled_mixed = observe_intended_fs_batch_settlement(&mixed).unwrap();
        assert_eq!(settled_mixed["verdict"], json!("settled"), "{settled_mixed}");
        assert_eq!(settled_mixed["batchOpCount"], json!(2));

        // write → delete on one path is observable: final state is stably absent.
        let write_delete = json!({
            "effectId": "batch-write-delete",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "fs.batch", "spec": { "ops": [
                { "kind": "fs.write", "path": "c.txt", "text": "temporary" },
                { "kind": "fs.delete", "path": "c.txt" }
            ] } }
        });
        let _ = fs::remove_file(sandbox.join("c.txt"));
        let settled_delete = observe_intended_fs_batch_settlement(&write_delete).unwrap();
        assert_eq!(
            settled_delete["verdict"],
            json!("settled"),
            "{settled_delete}"
        );
        assert_eq!(settled_delete["batchOpCount"], json!(2));

        // edit → delete settles when the path is stably absent.
        std::fs::write(sandbox.join("a.txt"), b"seed").unwrap();
        let edit_delete = json!({
            "effectId": "batch-edit-delete",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "fs.batch", "spec": { "ops": [
                { "kind": "fs.edit", "path": "a.txt", "oldString": "seed", "newString": "gone" },
                { "kind": "fs.delete", "path": "a.txt" }
            ] } }
        });
        let _ = fs::remove_file(sandbox.join("a.txt"));
        let settled_edit_delete = observe_intended_fs_batch_settlement(&edit_delete).unwrap();
        assert_eq!(
            settled_edit_delete["verdict"],
            json!("settled"),
            "{settled_edit_delete}"
        );

        // delete → write leaves bytes on disk, so it must not be called settled.
        let delete_write = json!({
            "effectId": "batch-delete-write",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "fs.batch", "spec": { "ops": [
                { "kind": "fs.delete", "path": "c.txt" },
                { "kind": "fs.write", "path": "c.txt", "text": "restored" }
            ] } }
        });
        assert!(observe_intended_fs_batch_settlement(&delete_write).is_err());
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    /// P0-3 residual: same-path write→rename inside fs.batch is independently
    /// observable (the rename observer already proves both endpoints; only the
    /// group-level duplicate-path filter previously refused it).
    #[test]
    fn observe_intended_fs_batch_settlement_same_path_write_then_rename() {
        let sandbox = std::env::temp_dir().join(format!(
            "hz-eff-observe-batch-rename-{}",
            uuid::Uuid::new_v4()
        ));
        let _ = std::fs::remove_dir_all(&sandbox);
        std::fs::create_dir_all(&sandbox).unwrap();
        // Batch already executed: write a.txt, then rename a.txt -> b.txt.
        std::fs::write(sandbox.join("b.txt"), b"renamed-final").unwrap();
        let params = json!({
            "effectId": "batch-write-rename",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "fs.batch", "spec": { "ops": [
                { "kind": "fs.write",  "path": "a.txt", "text": "renamed-final" },
                { "kind": "fs.rename", "from": "a.txt", "to": "b.txt" }
            ] } }
        });
        let settled = observe_intended_fs_batch_settlement(&params).unwrap();
        assert_eq!(settled["verdict"], json!("settled"), "{settled}");
        assert_eq!(settled["batchOpCount"], json!(2));
        assert_eq!(settled["resultDigestStable"], json!(true));
        assert!(
            settled["contentDigests"]
                .as_array()
                .unwrap()
                .contains(&json!(crate::canon::sha256_bytes(b"renamed-final"))),
            "{settled}"
        );

        // Drift at the rename destination (postimage != last write intent) fails.
        std::fs::write(sandbox.join("b.txt"), b"tampered").unwrap();
        let drift = observe_intended_fs_batch_settlement(&params).unwrap_err();
        assert!(
            drift.contains("bytes") || drift.contains("digest") || drift.contains("intent"),
            "{drift}"
        );

        // A still-present rename source fails (endpoint not proved).
        std::fs::write(sandbox.join("b.txt"), b"renamed-final").unwrap();
        std::fs::write(sandbox.join("a.txt"), b"leftover").unwrap();
        let refused = observe_intended_fs_batch_settlement(&params).unwrap_err();
        assert!(
            refused.contains("absent") || refused.contains("source"),
            "{refused}"
        );
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[cfg(not(windows))]
    #[test]
    fn observe_intended_fs_batch_settlement_preserves_case_on_non_windows() {
        let sandbox = std::env::temp_dir().join(format!(
            "hz-eff-observe-batch-case-{}",
            uuid::Uuid::new_v4()
        ));
        let _ = std::fs::remove_dir_all(&sandbox);
        std::fs::create_dir_all(&sandbox).unwrap();
        std::fs::write(sandbox.join("Case.txt"), b"upper-payload").unwrap();
        std::fs::write(sandbox.join("case.txt"), b"lower-payload").unwrap();
        let params = json!({
            "effectId": "batch-case-distinct",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": { "kind": "fs.batch", "spec": { "ops": [
                { "kind": "fs.write", "path": "Case.txt", "text": "upper-payload" },
                { "kind": "fs.write", "path": "case.txt", "text": "lower-payload" }
            ] } }
        });
        let settled = observe_intended_fs_batch_settlement(&params).unwrap();
        assert_eq!(settled["verdict"], json!("settled"), "{settled}");
        assert_eq!(settled["batchOpCount"], json!(2));
        assert_eq!(settled["contentDigests"].as_array().unwrap().len(), 2);
        let _ = std::fs::remove_dir_all(&sandbox);
    }
}

#[cfg(test)]
mod process_hardening_tests {
    use super::*;

    #[test]
    fn drain_after_exit_is_one_second() {
        assert_eq!(DRAIN_AFTER_EXIT, Duration::from_secs(1));
    }

    #[cfg(unix)]
    #[test]
    fn unix_spawn_lock_serializes_concurrent_spawns() {
        let cwd = std::env::temp_dir();
        let handles: Vec<_> = (0..6)
            .map(|idx| {
                let cwd = cwd.clone();
                thread::spawn(move || {
                    let spec = SpawnSpec {
                        program: "/bin/sh".to_string(),
                        args: vec!["-c".to_string(), format!("printf 'worker-{idx}'")],
                        cwd,
                        env: vec![("PATH".to_string(), shell_exec_path())],
                        stdin: None,
                    };
                    let out = run_hardened_process(
                        &spec,
                        Duration::from_secs(5),
                        DRAIN_AFTER_EXIT,
                        "test concurrent spawn",
                    )
                    .expect("concurrent spawn must succeed");
                    assert_eq!(out.exit_code, 0);
                    assert_eq!(String::from_utf8_lossy(&out.stdout), format!("worker-{idx}"));
                })
            })
            .collect();
        for h in handles {
            h.join().expect("worker thread panicked");
        }
    }

    #[cfg(unix)]
    #[test]
    fn unix_waitid_wnowait_retains_zombie_before_killpg_and_reap() {
        use std::os::unix::process::CommandExt;

        let child = {
            let _guard = SPAWN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let mut cmd = Command::new("/bin/sh");
            cmd.args(["-c", "exit 42"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            unsafe {
                cmd.pre_exec(|| {
                    if libc::setpgid(0, 0) != 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
            cmd.spawn().expect("spawn short-lived child")
        };
        let pid = child.id() as libc::pid_t;
        drop(child);

        // Wait until zombie appears via WNOWAIT.
        let deadline = Instant::now() + Duration::from_secs(5);
        let (si_code, si_status) = loop {
            if let Some(res) = unix_proc::wait_child_zombie_nonblocking(pid).expect("waitid") {
                break res;
            }
            assert!(Instant::now() < deadline, "child did not exit in time");
            thread::sleep(Duration::from_millis(10));
        };
        assert_eq!(si_code, libc::CLD_EXITED);
        assert_eq!(si_status, 42);

        // Second WNOWAIT call MUST still observe the retained zombie (PID/PGID not yet recycled).
        let still_zombie = unix_proc::wait_child_zombie_nonblocking(pid)
            .expect("second waitid must succeed while zombie is retained");
        assert_eq!(still_zombie, Some((libc::CLD_EXITED, 42)));

        // Kill process group while zombie reserves PGID, then reap cleanly via waitpid.
        unix_proc::kill_process_group_while_zombie(pid);
        unix_proc::reap_pid(pid);

        // After waitpid reap, waitid must fail with ECHILD.
        let after_reap = unix_proc::wait_child_zombie_nonblocking(pid);
        assert!(
            after_reap.is_err(),
            "zombie should be reaped after waitpid, got {after_reap:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn unix_drain_after_exit_bounds_orphaned_grandchild_holding_stdout() {
        // Spawn a child that prints to stdout, launches a session-detached
        // grandchild (`setsid`) holding stdout open for 10s, and exits immediately.
        let spec = SpawnSpec {
            program: "/bin/sh".to_string(),
            args: vec![
                "-c".to_string(),
                "printf 'before-orphan'; setsid sh -c 'sleep 10' <&- 2>/dev/null &".to_string(),
            ],
            cwd: std::env::temp_dir(),
            env: vec![("PATH".to_string(), shell_exec_path())],
            stdin: None,
        };
        let started = Instant::now();
        let out = run_hardened_process(
            &spec,
            Duration::from_secs(5),
            DRAIN_AFTER_EXIT,
            "test orphan drain",
        )
        .expect("must not hang on orphaned grandchild holding stdout");
        let elapsed = started.elapsed();
        assert_eq!(out.exit_code, 0);
        assert_eq!(String::from_utf8_lossy(&out.stdout), "before-orphan");
        assert!(
            elapsed < Duration::from_secs(5),
            "drain_after_exit should bound wait well below 10s grandchild sleep; took {elapsed:?}"
        );
    }

    #[cfg(windows)]
    fn windows_test_env() -> Vec<(String, String)> {
        ["PATH", "SystemRoot", "TEMP", "TMP", "ComSpec"]
            .into_iter()
            .filter_map(|k| std::env::var(k).ok().map(|v| (k.to_string(), v)))
            .collect()
    }

    #[cfg(windows)]
    #[test]
    fn windows_job_object_atomic_spawn_and_kill_on_close() {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::WAIT_OBJECT_0;

        let spec = SpawnSpec {
            program: "cmd.exe".to_string(),
            args: vec![
                "/d".to_string(),
                "/c".to_string(),
                "ping -n 30 127.0.0.1 >nul".to_string(),
            ],
            cwd: std::env::temp_dir(),
            env: windows_test_env(),
            stdin: None,
        };
        let (mut spawned, _stdout, _stderr) =
            win_proc::spawn_in_job(&spec).expect("spawn_in_job must succeed");
        let job = spawned
            .job
            .take()
            .expect("child should be atomically born in a Job Object");

        let mut in_job: i32 = 0;
        let ok = unsafe {
            win_proc::IsProcessInJob(
                spawned.process.as_raw_handle(),
                job.handle(),
                &mut in_job,
            )
        };
        assert_ne!(ok, 0, "IsProcessInJob call must succeed");
        assert_ne!(
            in_job, 0,
            "child must be atomically assigned to the Job Object via PROC_THREAD_ATTRIBUTE_JOB_LIST"
        );

        // Dropping the Job Object handle must kill the child via JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.
        drop(job);
        let wait_rc = unsafe { win_proc::WaitForSingleObject(spawned.process.as_raw_handle(), 5_000) };
        assert_eq!(
            wait_rc, WAIT_OBJECT_0,
            "closing kill-on-close Job Object must terminate the child process"
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_exit_code_259_still_active_is_not_mistaken_for_running() {
        let spec = SpawnSpec {
            program: "cmd.exe".to_string(),
            args: vec![
                "/d".to_string(),
                "/c".to_string(),
                "echo ok-259 & exit /b 259".to_string(),
            ],
            cwd: std::env::temp_dir(),
            env: windows_test_env(),
            stdin: None,
        };
        let out = run_hardened_process(
            &spec,
            Duration::from_secs(10),
            DRAIN_AFTER_EXIT,
            "test exit 259",
        )
        .expect("process exiting with 259 (STILL_ACTIVE) must complete cleanly");
        assert_eq!(out.exit_code, 259);
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(stdout.contains("ok-259"), "stdout was: {stdout:?}");
    }
}

#[cfg(test)]
mod track1_hardening_tests {
    use super::*;
    use std::ffi::OsString;

    #[test]
    fn merge_shell_exec_path_splits_and_deduplicates_using_platform_rules() {
        let joined_parent = std::env::join_paths([
            PathBuf::from("/custom/tools/bin"),
            PathBuf::from("/usr/bin"),
            PathBuf::from("/custom/tools/bin"),
        ])
        .unwrap_or_else(|_| OsString::from("/custom/tools/bin:/usr/bin"));
        let merged = merge_shell_exec_path(Some("/home/tester"), Some(joined_parent.as_os_str()));
        let split: Vec<PathBuf> = std::env::split_paths(&merged).collect();
        assert!(split.contains(&PathBuf::from("/home/tester/.cargo/bin")));
        assert!(split.contains(&PathBuf::from("/custom/tools/bin")));
        let custom_count = split
            .iter()
            .filter(|p| *p == &PathBuf::from("/custom/tools/bin"))
            .count();
        assert_eq!(custom_count, 1, "PATH entries must be deduplicated");
    }
}

#[cfg(test)]
mod wave_c_track_c1_tests {
    use super::*;

    struct EnvVarGuard {
        key: &'static str,
        prev: Option<String>,
    }

    impl EnvVarGuard {
        fn set(key: &'static str, val: &str) -> Self {
            let prev = std::env::var(key).ok();
            std::env::set_var(key, val);
            Self { key, prev }
        }

        fn remove(key: &'static str) -> Self {
            let prev = std::env::var(key).ok();
            std::env::remove_var(key);
            Self { key, prev }
        }
    }

    impl Drop for EnvVarGuard {
        fn drop(&mut self) {
            match &self.prev {
                Some(v) => std::env::set_var(self.key, v),
                None => std::env::remove_var(self.key),
            }
        }
    }

    #[test]
    fn mcp_list_changed_recognizes_tools_resources_prompts() {
        assert_eq!(
            mcp_list_changed_kind(&json!({
                "jsonrpc": "2.0",
                "method": "notifications/tools/list_changed"
            })),
            Some("tools")
        );
        assert_eq!(
            mcp_list_changed_kind(&json!({
                "jsonrpc": "2.0",
                "method": "notifications/resources/list_changed"
            })),
            Some("resources")
        );
        assert_eq!(
            mcp_list_changed_kind(&json!({
                "jsonrpc": "2.0",
                "method": "notifications/prompts/list_changed"
            })),
            Some("prompts")
        );
        assert!(mcp_list_changed_kind(&json!({
            "jsonrpc": "2.0",
            "method": "notifications/progress"
        }))
        .is_none());
        assert!(mcp_frame_is_list_changed(&json!({
            "jsonrpc": "2.0",
            "method": "notifications/tools/list_changed"
        })));
    }

    #[cfg(unix)]
    fn which_bun_for_tests() -> String {
        if let Ok(p) = std::env::var("BUN_BIN") {
            if !p.is_empty() && Path::new(&p).is_file() {
                return p;
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            let candidate = Path::new(&home).join(".bun").join("bin").join("bun");
            if candidate.is_file() {
                return candidate.to_string_lossy().into_owned();
            }
        }
        for candidate in ["/usr/local/bin/bun", "/usr/bin/bun"] {
            if Path::new(candidate).is_file() {
                return candidate.to_string();
            }
        }
        #[cfg(windows)]
        if let Ok(profile) = std::env::var("USERPROFILE") {
            let candidate = Path::new(&profile).join(".bun").join("bin").join("bun.exe");
            if candidate.is_file() {
                return candidate.to_string_lossy().into_owned();
            }
        }
        // Fall back to PATH lookup (`bun` on PATH, any OS).
        if let Ok(output) = Command::new("bun").arg("--version").output() {
            if output.status.success() {
                return "bun".to_string();
            }
        }
        if let Ok(output) = Command::new("sh").args(["-c", "command -v bun"]).output() {
            if output.status.success() {
                let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if !path.is_empty() {
                    return path;
                }
            }
        }
        panic!("bun not found for mcp-echo-server fixture test (set BUN_BIN)");
    }

    #[test]
    fn in_kernel_fs_ops_touch_mv_install_rm_with_env_flag() {
        let _guard = EXTENDED_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvVarGuard::set("HZ_EFFECT_HOST_IN_KERNEL_FS", "1");

        let sandbox = std::env::temp_dir().join(format!(
            "hz-c1-inkernel-fs-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&sandbox).unwrap();
        let mut ledger = HermeticEffectLedger::default();

        // 1. touch
        let out_touch = execute_params(
            &json!({
                "effectId": "eff-c1-touch",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "shell.exec", "spec": { "argv": ["touch", "a.txt"] } }
            }),
            &mut ledger,
        )
        .expect("in-kernel touch must succeed");
        assert_eq!(out_touch["exitCode"], json!(0));
        assert_eq!(out_touch["inKernelFsReceipt"]["op"], json!("touch"));
        assert!(sandbox.join("a.txt").exists());

        // 2. mv
        let out_mv = execute_params(
            &json!({
                "effectId": "eff-c1-mv",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "shell.exec", "spec": { "argv": ["mv", "a.txt", "b.txt"] } }
            }),
            &mut ledger,
        )
        .expect("in-kernel mv must succeed");
        assert_eq!(out_mv["exitCode"], json!(0));
        assert_eq!(out_mv["inKernelFsReceipt"]["op"], json!("mv"));
        assert!(!sandbox.join("a.txt").exists());
        assert!(sandbox.join("b.txt").exists());

        // 3. install
        std::fs::write(sandbox.join("b.txt"), b"hello-install").unwrap();
        let out_install = execute_params(
            &json!({
                "effectId": "eff-c1-install",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "shell.exec", "spec": { "argv": ["install", "-m", "644", "b.txt", "c.txt"] } }
            }),
            &mut ledger,
        )
        .expect("in-kernel install must succeed");
        assert_eq!(out_install["exitCode"], json!(0));
        assert_eq!(out_install["inKernelFsReceipt"]["op"], json!("install"));
        assert_eq!(std::fs::read(sandbox.join("c.txt")).unwrap(), b"hello-install");

        // 4. rm
        let out_rm = execute_params(
            &json!({
                "effectId": "eff-c1-rm",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "shell.exec", "spec": { "argv": ["rm", "-f", "c.txt"] } }
            }),
            &mut ledger,
        )
        .expect("in-kernel rm must succeed");
        assert_eq!(out_rm["exitCode"], json!(0));
        assert_eq!(out_rm["inKernelFsReceipt"]["op"], json!("rm"));
        assert!(!sandbox.join("c.txt").exists());

        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn in_kernel_fs_ops_tee_writes_and_echoes_stdin() {
        let _guard = EXTENDED_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvVarGuard::set("HZ_EFFECT_HOST_IN_KERNEL_FS", "1");

        let sandbox = std::env::temp_dir().join(format!(
            "hz-c1-inkernel-tee-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&sandbox).unwrap();
        let mut ledger = HermeticEffectLedger::default();

        let out = execute_params(
            &json!({
                "effectId": "eff-c1-tee",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "shell.exec",
                    "spec": {
                        "argv": ["tee", "out.txt"],
                        "stdin": "payload-tee\n"
                    }
                }
            }),
            &mut ledger,
        )
        .expect("in-kernel tee must succeed");
        assert_eq!(out["exitCode"], json!(0));
        assert_eq!(out["inKernelFsReceipt"]["op"], json!("tee"));
        assert_eq!(
            std::fs::read(sandbox.join("out.txt")).unwrap(),
            b"payload-tee\n"
        );
        assert_eq!(out["stdout"], json!("payload-tee\n"));
        let rows = out["shellPostimages"].as_array().expect("shellPostimages");
        assert_eq!(rows.len(), 1, "{rows:?}");
        assert_eq!(rows[0]["via"], json!("shell.tee"));
        assert_eq!(rows[0]["state"], json!("present"));

        let out_a = execute_params(
            &json!({
                "effectId": "eff-c1-tee-a",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "shell.exec",
                    "spec": {
                        "argv": ["tee", "-a", "out.txt"],
                        "stdin": "more\n"
                    }
                }
            }),
            &mut ledger,
        )
        .expect("in-kernel tee -a must succeed");
        assert_eq!(out_a["inKernelFsReceipt"]["op"], json!("tee_append"));
        assert_eq!(
            std::fs::read(sandbox.join("out.txt")).unwrap(),
            b"payload-tee\nmore\n"
        );
        assert_eq!(out_a["stdout"], json!("more\n"));

        // Multi-path tee writes the same stdin to every dest (**1235**).
        let out_m = execute_params(
            &json!({
                "effectId": "eff-c1-tee-multi",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "shell.exec",
                    "spec": {
                        "argv": ["tee", "m1.txt", "m2.txt"],
                        "stdin": "multi\n"
                    }
                }
            }),
            &mut ledger,
        )
        .expect("in-kernel multi tee must succeed");
        assert_eq!(out_m["exitCode"], json!(0));
        assert_eq!(std::fs::read(sandbox.join("m1.txt")).unwrap(), b"multi\n");
        assert_eq!(std::fs::read(sandbox.join("m2.txt")).unwrap(), b"multi\n");
        assert_eq!(out_m["stdout"], json!("multi\n"));
        let rows_m = out_m["shellPostimages"].as_array().expect("shellPostimages");
        assert_eq!(rows_m.len(), 2, "{rows_m:?}");

        // Ruling **1247**: tee -i / -ai route through the same in-kernel write.
        let out_i = execute_params(
            &json!({
                "effectId": "eff-c1-tee-i",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "shell.exec",
                    "spec": {
                        "argv": ["tee", "-i", "ignore.txt"],
                        "stdin": "ign\n"
                    }
                }
            }),
            &mut ledger,
        )
        .expect("in-kernel tee -i must succeed");
        assert_eq!(out_i["inKernelFsReceipt"]["op"], json!("tee"));
        assert_eq!(std::fs::read(sandbox.join("ignore.txt")).unwrap(), b"ign\n");
        assert_eq!(out_i["stdout"], json!("ign\n"));

        let out_ai = execute_params(
            &json!({
                "effectId": "eff-c1-tee-ai",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "shell.exec",
                    "spec": {
                        "argv": ["tee", "-ai", "ignore.txt"],
                        "stdin": "more-i\n"
                    }
                }
            }),
            &mut ledger,
        )
        .expect("in-kernel tee -ai must succeed");
        assert_eq!(out_ai["inKernelFsReceipt"]["op"], json!("tee_append"));
        assert_eq!(
            std::fs::read(sandbox.join("ignore.txt")).unwrap(),
            b"ign\nmore-i\n"
        );

        // Ruling **1259**: sponge writes stdin with empty stdout.
        let out_s = execute_params(
            &json!({
                "effectId": "eff-c1-sponge",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "shell.exec",
                    "spec": {
                        "argv": ["sponge", "sponge.txt"],
                        "stdin": "absorbed\n"
                    }
                }
            }),
            &mut ledger,
        )
        .expect("in-kernel sponge must succeed");
        assert_eq!(
            std::fs::read(sandbox.join("sponge.txt")).unwrap(),
            b"absorbed\n"
        );
        assert_eq!(out_s["stdout"], json!(""));
        let rows_s = out_s["shellPostimages"].as_array().expect("shellPostimages");
        assert_eq!(rows_s.len(), 1, "{rows_s:?}");
        assert_eq!(rows_s[0]["via"], json!("shell.sponge"));

        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(unix)]
    fn spawn_path_mkdir_p_stamps_shell_postimages_created() {
        let _guard = EXTENDED_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvVarGuard::set("HZ_EFFECT_HOST_IN_KERNEL_FS", "0");

        let sandbox = std::env::temp_dir().join(format!(
            "hz-spawn-mkdir-p-created-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(sandbox.join("already")).unwrap();
        let mut ledger = HermeticEffectLedger::default();

        let out = execute_params(
            &json!({
                "effectId": "eff-spawn-mkdir-p",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "shell.exec",
                    "spec": { "argv": ["mkdir", "-p", "already/new/leaf"] }
                }
            }),
            &mut ledger,
        )
        .expect("spawn-path mkdir -p must succeed");
        assert_eq!(out["exitCode"], json!(0));
        assert!(out.get("inKernelFsReceipt").is_none() || out["inKernelFsReceipt"].is_null());
        let rows = out["shellPostimages"]
            .as_array()
            .expect("shellPostimages");
        assert!(rows.len() >= 2, "expected parent+leaf rows: {rows:?}");
        let mut saw_created = false;
        let mut saw_preexisted = false;
        for row in rows {
            let path = row["path"].as_str().unwrap_or("");
            let created = row["created"].as_bool().expect("created stamp");
            if !path.contains("/new")
                && (path.ends_with("/already") || path.ends_with("already"))
            {
                assert!(!created, "already should not be created: {row}");
                saw_preexisted = true;
            }
            if path.contains("/new") || path.ends_with("/leaf") || path.ends_with("leaf") {
                assert!(created, "new components should be created: {row}");
                saw_created = true;
            }
        }
        assert!(saw_preexisted, "missing preexist stamp: {rows:?}");
        assert!(saw_created, "missing created stamp: {rows:?}");
        assert!(sandbox.join("already/new/leaf").is_dir());

        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn shell_exec_attaches_fs_delta_when_env_flag_enabled() {
        let _guard = EXTENDED_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env_delta = EnvVarGuard::set("HZ_EFFECT_HOST_FS_DELTA", "1");

        let sandbox = std::env::temp_dir().join(format!(
            "hz-c1-fs-delta-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&sandbox).unwrap();
        let mut ledger = HermeticEffectLedger::default();

        let out = execute_params(
            &json!({
                "effectId": "eff-c1-delta",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "shell.exec", "spec": { "argv": ["touch", "created.txt"] } }
            }),
            &mut ledger,
        )
        .expect("shell.exec with HZ_EFFECT_HOST_FS_DELTA=1 must succeed");

        let fs_delta = out.get("fsDelta").expect("fsDelta must be attached");
        assert!(
            fs_delta
                .get("backend")
                .and_then(Value::as_str)
                .map(|s| !s.is_empty())
                .unwrap_or(false),
            "fsDelta.backend must be non-empty: {fs_delta}"
        );
        let created = fs_delta["created"]
            .as_array()
            .expect("fsDelta.created must be an array");
        assert!(
            created.iter().any(|e| e["path"] == json!("created.txt")),
            "created.txt must appear in fsDelta.created: {fs_delta}"
        );
        assert!(fs_delta["modified"].is_array());
        assert!(fs_delta["deleted"].is_array());

        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn kernel_extended_admits_mcp_invoke_metadata_settlement() {
        let _guard = EXTENDED_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvVarGuard::set("HZ_EFFECT_HOST_KERNEL_EXTENDED", "1");

        let mut ledger = HermeticEffectLedger::default();
        let out = execute_params(
            &json!({
                "effectId": "eff-c1-mcp-ext",
                "dispatch": {
                    "kind": "mcp.invoke",
                    "spec": {
                        "serverId": "srv-1",
                        "toolName": "list_items",
                        "args": { "limit": 5 }
                    }
                }
            }),
            &mut ledger,
        )
        .expect("opt-in mcp.invoke must succeed");

        assert_eq!(out["verdict"], json!("settled"));
        assert_eq!(out["kind"], json!("mcp.invoke"));
        assert_eq!(out["admission"], json!("metadata-admitted"));
        assert_eq!(out["serverId"], json!("srv-1"));
        assert_eq!(out["toolName"], json!("list_items"));
        assert_eq!(out["resultDigestStable"], json!(true));
        assert_eq!(
            out["resultDigest"].as_str().map(|s| s.len()),
            Some(64),
            "resultDigest must be 64-char sha256 hex"
        );
    }

    #[test]
    #[cfg(unix)]
    fn kernel_extended_mcp_invoke_stdio_executes_echo_fixture() {
        let _guard = EXTENDED_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvVarGuard::set("HZ_EFFECT_HOST_KERNEL_EXTENDED", "1");

        let bun = which_bun_for_tests();
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../app/tests/fixtures/mcp-echo-server.ts");
        assert!(
            fixture.is_file(),
            "mcp-echo-server fixture missing: {}",
            fixture.display()
        );

        let sandbox = std::env::temp_dir().join(format!(
            "hz-c1-mcp-stdio-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&sandbox).unwrap();
        let mut ledger = HermeticEffectLedger::default();

        let out = execute_params(
            &json!({
                "effectId": "eff-c1-mcp-stdio",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "mcp.invoke",
                    "spec": {
                        "serverId": "echo",
                        "toolName": "echo",
                        "args": { "text": "kernel-live-ok" },
                        "command": [bun, fixture.to_string_lossy().into_owned()]
                    }
                }
            }),
            &mut ledger,
        )
        .expect("opt-in mcp.invoke stdio execute must succeed");

        assert_eq!(out["verdict"], json!("settled"));
        assert_eq!(out["admission"], json!("stdio-executed"));
        assert_eq!(out["toolName"], json!("echo"));
        let result_text = out["result"].to_string();
        assert!(
            result_text.contains("kernel-live-ok"),
            "stdio result must echo text: {out}"
        );
        assert_eq!(
            out["resultDigest"].as_str().map(|s| s.len()),
            Some(64),
            "resultDigest must be 64-char sha256 hex"
        );

        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(unix)]
    fn kernel_extended_mcp_invoke_stdio_forwards_env_and_cwd() {
        let _guard = EXTENDED_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvVarGuard::set("HZ_EFFECT_HOST_KERNEL_EXTENDED", "1");

        let bun = which_bun_for_tests();
        let sandbox = std::env::temp_dir().join(format!(
            "hz-c1-mcp-env-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let nested = sandbox.join("nested");
        std::fs::create_dir_all(&nested).unwrap();
        let server = nested.join("mcp-env-echo-server.js");
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../app/tests/fixtures/mcp-env-echo-server.js");
        assert!(
            fixture.is_file(),
            "mcp-env-echo-server fixture missing: {}",
            fixture.display()
        );
        std::fs::copy(&fixture, &server).unwrap();

        let mut ledger = HermeticEffectLedger::default();
        let out = execute_params(
            &json!({
                "effectId": "eff-c1-mcp-env",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "mcp.invoke",
                    "spec": {
                        "serverId": "env",
                        "toolName": "ping",
                        "args": {},
                        "command": [bun, server.to_string_lossy().into_owned()],
                        "cwd": "nested",
                        "env": { "HZ_MCP_MARK": "mark-ok" }
                    }
                }
            }),
            &mut ledger,
        )
        .expect("mcp.invoke with env+cwd must succeed");

        assert_eq!(out["verdict"], json!("settled"));
        assert_eq!(out["admission"], json!("stdio-executed"));
        let result_text = out["result"].to_string();
        assert!(
            result_text.contains("mark-ok"),
            "env must reach child: {out}"
        );
        assert!(
            result_text.contains("nested")
                || result_text.contains(&nested.to_string_lossy().replace('\\', "\\\\")),
            "cwd must be nested sandbox path: {out}"
        );

        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(unix)]
    fn kernel_extended_mcp_invoke_stdio_lists_tools() {
        let _guard = EXTENDED_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvVarGuard::set("HZ_EFFECT_HOST_KERNEL_EXTENDED", "1");

        let bun = which_bun_for_tests();
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../app/tests/fixtures/mcp-echo-server.ts");
        assert!(fixture.is_file(), "mcp-echo-server fixture missing");

        let sandbox = std::env::temp_dir().join(format!(
            "hz-c1-mcp-list-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&sandbox).unwrap();
        let mut ledger = HermeticEffectLedger::default();

        let out = execute_params(
            &json!({
                "effectId": "eff-c1-mcp-list",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "mcp.invoke",
                    "spec": {
                        "serverId": "echo",
                        "listOnly": true,
                        "command": [bun, fixture.to_string_lossy().into_owned()]
                    }
                }
            }),
            &mut ledger,
        )
        .expect("opt-in mcp.invoke listOnly must succeed");

        assert_eq!(out["verdict"], json!("settled"));
        assert_eq!(out["admission"], json!("stdio-listed"));
        assert_eq!(out["listOnly"], json!(true));
        let tools = out["result"]["tools"]
            .as_array()
            .expect("tools/list result.tools array");
        let names: Vec<&str> = tools
            .iter()
            .filter_map(|t| t.get("name").and_then(Value::as_str))
            .collect();
        assert!(
            names.contains(&"echo"),
            "listed tools must include echo: {out}"
        );

        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(unix)]
    fn kernel_extended_mcp_invoke_persist_reuses_session() {
        let _guard = EXTENDED_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvVarGuard::set("HZ_EFFECT_HOST_KERNEL_EXTENDED", "1");
        let _ = mcp_session_drop("echo-persist");

        let bun = which_bun_for_tests();
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../app/tests/fixtures/mcp-echo-server.ts");
        assert!(fixture.is_file(), "mcp-echo-server fixture missing");
        let command = json!([bun, fixture.to_string_lossy().into_owned()]);

        let sandbox = std::env::temp_dir().join(format!(
            "hz-c1-mcp-persist-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&sandbox).unwrap();
        let mut ledger = HermeticEffectLedger::default();

        let listed = execute_params(
            &json!({
                "effectId": "eff-c1-mcp-persist-list",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "mcp.invoke",
                    "spec": {
                        "serverId": "echo-persist",
                        "listOnly": true,
                        "persist": true,
                        "command": command
                    }
                }
            }),
            &mut ledger,
        )
        .expect("persist listOnly must succeed");
        assert_eq!(listed["admission"], json!("stdio-listed"));
        assert_eq!(listed["persisted"], json!(true));
        assert_eq!(listed["reused"], json!(false));

        let called = execute_params(
            &json!({
                "effectId": "eff-c1-mcp-persist-call",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "mcp.invoke",
                    "spec": {
                        "serverId": "echo-persist",
                        "toolName": "echo",
                        "args": { "text": "persist-ok" },
                        "command": command
                    }
                }
            }),
            &mut ledger,
        )
        .expect("reused tools/call must succeed");
        assert_eq!(called["admission"], json!("stdio-executed"));
        assert_eq!(called["reused"], json!(true));
        assert_eq!(called["persisted"], json!(true));
        let result_text = called["result"].to_string();
        assert!(
            result_text.contains("persist-ok"),
            "reused call must echo text: {called}"
        );

        let gone = execute_params(
            &json!({
                "effectId": "eff-c1-mcp-persist-disconnect",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "mcp.invoke",
                    "spec": {
                        "serverId": "echo-persist",
                        "toolName": "*disconnect*",
                        "disconnect": true
                    }
                }
            }),
            &mut ledger,
        )
        .expect("disconnect must succeed");
        assert_eq!(gone["admission"], json!("stdio-disconnected"));
        assert_eq!(gone["disconnected"], json!(true));

        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(unix)]
    fn kernel_extended_mcp_invoke_drains_list_changed_on_rpc() {
        let _guard = EXTENDED_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvVarGuard::set("HZ_EFFECT_HOST_KERNEL_EXTENDED", "1");
        let _ = mcp_session_drop("list-changed");

        let bun = which_bun_for_tests();
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../app/tests/fixtures/mcp-list-changed-server.ts");
        assert!(fixture.is_file(), "mcp-list-changed-server fixture missing");
        let command = json!([bun, fixture.to_string_lossy().into_owned()]);

        let sandbox = std::env::temp_dir().join(format!(
            "hz-c1-mcp-list-changed-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&sandbox).unwrap();
        let mut ledger = HermeticEffectLedger::default();

        let listed = execute_params(
            &json!({
                "effectId": "eff-c1-mcp-lc-list",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "mcp.invoke",
                    "spec": {
                        "serverId": "list-changed",
                        "listOnly": true,
                        "persist": true,
                        "command": command
                    }
                }
            }),
            &mut ledger,
        )
        .expect("persist listOnly must succeed");
        assert_eq!(listed["persisted"], json!(true));
        assert_eq!(listed["listChanged"], json!(false));

        let called = execute_params(
            &json!({
                "effectId": "eff-c1-mcp-lc-call",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "mcp.invoke",
                    "spec": {
                        "serverId": "list-changed",
                        "toolName": "ping",
                        "args": { "text": "drain-ok" },
                        "command": command
                    }
                }
            }),
            &mut ledger,
        )
        .expect("tools/call with interleaved list_changed must succeed");
        assert_eq!(called["reused"], json!(true));
        assert_eq!(
            called["listChanged"],
            json!(true),
            "interleaved notification must set listChanged: {called}"
        );
        // Ruling 1134: RPC reuse surfaces drained family (not hardcoded tools on spawn alone).
        assert_eq!(
            called["listChangedMethod"],
            json!("tools"),
            "RPC drain must stamp listChangedMethod: {called}"
        );
        assert!(
            called["result"].to_string().contains("drain-ok"),
            "RPC result must survive notification drain: {called}"
        );

        let relisted = execute_params(
            &json!({
                "effectId": "eff-c1-mcp-lc-relist",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "mcp.invoke",
                    "spec": {
                        "serverId": "list-changed",
                        "listOnly": true,
                        "persist": true,
                        "command": command
                    }
                }
            }),
            &mut ledger,
        )
        .expect("re-list after list_changed must succeed");
        assert_eq!(relisted["reused"], json!(true));
        let tools = relisted["result"]["tools"].as_array().cloned().unwrap_or_default();
        assert!(
            tools.iter().any(|t| t.get("name").and_then(Value::as_str) == Some("extra")),
            "post-list_changed catalog must include extra tool: {relisted}"
        );

        let _ = mcp_session_drop("list-changed");
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(unix)]
    fn kernel_extended_mcp_invoke_drain_only_list_changed() {
        let _guard = EXTENDED_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvVarGuard::set("HZ_EFFECT_HOST_KERNEL_EXTENDED", "1");
        // Exclusive drainOnly evidence: disable idle wake thread (**1105**).
        let _wake = EnvVarGuard::set("HZ_MCP_LIST_CHANGED_WAKE", "0");
        let _ = mcp_session_drop("list-changed-async");

        let bun = which_bun_for_tests();
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../app/tests/fixtures/mcp-list-changed-async-server.ts");
        assert!(fixture.is_file(), "mcp-list-changed-async-server fixture missing");
        let command = json!([bun, fixture.to_string_lossy().into_owned()]);

        let sandbox = std::env::temp_dir().join(format!(
            "hz-c1-mcp-drain-only-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&sandbox).unwrap();
        let mut ledger = HermeticEffectLedger::default();

        let listed = execute_params(
            &json!({
                "effectId": "eff-c1-mcp-drain-list",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "mcp.invoke",
                    "spec": {
                        "serverId": "list-changed-async",
                        "listOnly": true,
                        "persist": true,
                        "command": command
                    }
                }
            }),
            &mut ledger,
        )
        .expect("persist listOnly must succeed");
        assert_eq!(listed["persisted"], json!(true));

        // Wait for the fixture's async list_changed push after initialized.
        std::thread::sleep(Duration::from_millis(80));

        let drained = execute_params(
            &json!({
                "effectId": "eff-c1-mcp-drain-peek",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "mcp.invoke",
                    "spec": {
                        "serverId": "list-changed-async",
                        "drainOnly": true,
                        "drainBudgetMs": 200,
                        "toolName": "*drain*"
                    }
                }
            }),
            &mut ledger,
        )
        .expect("drainOnly peek must succeed");
        assert_eq!(drained["admission"], json!("stdio-drained"));
        assert_eq!(drained["drainOnly"], json!(true));
        assert_eq!(
            drained["listChanged"],
            json!(true),
            "async notification must set listChanged without tools/call: {drained}"
        );
        // Ruling **1100**: first list_changed drain advances sticky generation.
        assert_eq!(
            drained["listChangedGeneration"],
            json!(1),
            "drainOnly must stamp sticky listChangedGeneration: {drained}"
        );

        // Idle peek: no new notification → listChanged false, generation sticky.
        let idle = execute_params(
            &json!({
                "effectId": "eff-c1-mcp-drain-idle",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "mcp.invoke",
                    "spec": {
                        "serverId": "list-changed-async",
                        "drainOnly": true,
                        "drainBudgetMs": 50,
                        "toolName": "*drain*"
                    }
                }
            }),
            &mut ledger,
        )
        .expect("idle drainOnly must succeed");
        assert_eq!(idle["listChanged"], json!(false));
        assert_eq!(
            idle["listChangedGeneration"],
            json!(1),
            "sticky generation must not advance without a new notification: {idle}"
        );

        let relisted = execute_params(
            &json!({
                "effectId": "eff-c1-mcp-drain-relist",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "mcp.invoke",
                    "spec": {
                        "serverId": "list-changed-async",
                        "listOnly": true,
                        "persist": true,
                        "command": command
                    }
                }
            }),
            &mut ledger,
        )
        .expect("re-list after drainOnly must succeed");
        assert_eq!(relisted["reused"], json!(true));
        assert_eq!(
            relisted["listChangedGeneration"],
            json!(1),
            "re-list must surface sticky generation: {relisted}"
        );
        let tools = relisted["result"]["tools"].as_array().cloned().unwrap_or_default();
        assert!(
            tools
                .iter()
                .any(|t| t.get("name").and_then(Value::as_str) == Some("extra")),
            "post-drain catalog must include extra tool: {relisted}"
        );

        let _ = mcp_session_drop("list-changed-async");
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(unix)]
    fn kernel_extended_mcp_invoke_list_kind_resources() {
        let _guard = EXTENDED_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvVarGuard::set("HZ_EFFECT_HOST_KERNEL_EXTENDED", "1");
        let _wake = EnvVarGuard::set("HZ_MCP_LIST_CHANGED_WAKE", "0");
        let _ = mcp_session_drop("list-kind-resources");

        let bun = which_bun_for_tests();
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../app/tests/fixtures/mcp-list-changed-resources-async-server.ts");
        assert!(
            fixture.is_file(),
            "mcp-list-changed-resources-async-server fixture missing"
        );
        let command = json!([bun, fixture.to_string_lossy().into_owned()]);

        let sandbox = std::env::temp_dir().join(format!(
            "hz-c1-mcp-list-kind-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&sandbox).unwrap();
        let mut ledger = HermeticEffectLedger::default();

        let listed = execute_params(
            &json!({
                "effectId": "eff-c1-mcp-list-kind-tools",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "mcp.invoke",
                    "spec": {
                        "serverId": "list-kind-resources",
                        "listOnly": true,
                        "persist": true,
                        "command": command
                    }
                }
            }),
            &mut ledger,
        )
        .expect("persist tools listOnly must succeed");
        assert_eq!(listed["listKind"], json!("tools"));

        let resources = execute_params(
            &json!({
                "effectId": "eff-c1-mcp-list-kind-resources",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "mcp.invoke",
                    "spec": {
                        "serverId": "list-kind-resources",
                        "listOnly": true,
                        "listKind": "resources",
                        "persist": true,
                        "command": command
                    }
                }
            }),
            &mut ledger,
        )
        .expect("resources listOnly must succeed");
        assert_eq!(resources["reused"], json!(true));
        assert_eq!(resources["listKind"], json!("resources"));
        let items = resources["result"]["resources"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        assert!(
            !items.is_empty(),
            "resources/list must return resources: {resources}"
        );

        let _ = mcp_session_drop("list-kind-resources");
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(unix)]
    fn kernel_extended_mcp_invoke_list_kind_prompts() {
        let _guard = EXTENDED_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvVarGuard::set("HZ_EFFECT_HOST_KERNEL_EXTENDED", "1");
        let _wake = EnvVarGuard::set("HZ_MCP_LIST_CHANGED_WAKE", "0");
        let _ = mcp_session_drop("list-kind-prompts");

        let bun = which_bun_for_tests();
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../app/tests/fixtures/mcp-list-changed-prompts-async-server.ts");
        assert!(
            fixture.is_file(),
            "mcp-list-changed-prompts-async-server fixture missing"
        );
        let command = json!([bun, fixture.to_string_lossy().into_owned()]);

        let sandbox = std::env::temp_dir().join(format!(
            "hz-c1-mcp-list-kind-prompts-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&sandbox).unwrap();
        let mut ledger = HermeticEffectLedger::default();

        let listed = execute_params(
            &json!({
                "effectId": "eff-c1-mcp-list-kind-prompts-tools",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "mcp.invoke",
                    "spec": {
                        "serverId": "list-kind-prompts",
                        "listOnly": true,
                        "persist": true,
                        "command": command
                    }
                }
            }),
            &mut ledger,
        )
        .expect("persist tools listOnly must succeed");
        assert_eq!(listed["listKind"], json!("tools"));

        let prompts = execute_params(
            &json!({
                "effectId": "eff-c1-mcp-list-kind-prompts",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "mcp.invoke",
                    "spec": {
                        "serverId": "list-kind-prompts",
                        "listOnly": true,
                        "listKind": "prompts",
                        "persist": true,
                        "command": command
                    }
                }
            }),
            &mut ledger,
        )
        .expect("prompts listOnly must succeed");
        assert_eq!(prompts["reused"], json!(true));
        assert_eq!(prompts["listKind"], json!("prompts"));
        let items = prompts["result"]["prompts"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        assert!(
            !items.is_empty(),
            "prompts/list must return prompts: {prompts}"
        );

        let _ = mcp_session_drop("list-kind-prompts");
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(unix)]
    fn kernel_extended_preview_start_stop_detached() {
        let _guard = EXTENDED_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvVarGuard::set("HZ_EFFECT_HOST_KERNEL_EXTENDED", "1");

        let sandbox = std::env::temp_dir().join(format!(
            "hz-c1-preview-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(sandbox.join(".hzcode").join("kernel")).unwrap();
        let mut ledger = HermeticEffectLedger::default();

        let started = execute_params(
            &json!({
                "effectId": "eff-c1-preview-start",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "preview.start",
                    "spec": {
                        "command": "printf 'http://127.0.0.1:3999\\n'; sleep 30"
                    }
                }
            }),
            &mut ledger,
        )
        .expect("preview.start must succeed under EXTENDED");
        assert_eq!(started["admission"], json!("preview-started"));
        assert_eq!(started["kind"], json!("preview.start"));
        let preview_id = started["previewId"].as_str().expect("previewId");
        let pid = started["pid"].as_u64().expect("pid");
        assert!(pid > 0, "pid must be positive: {started}");
        let log_path = started["logPath"].as_str().expect("logPath");
        assert!(
            Path::new(log_path).is_file(),
            "log file must exist: {log_path}"
        );

        // Give the child a moment to write the URL line (line-buffered via stdbuf).
        let mut log_body = String::new();
        for _ in 0..20 {
            thread::sleep(Duration::from_millis(50));
            log_body = std::fs::read_to_string(log_path).unwrap_or_default();
            if log_body.contains("http://127.0.0.1:3999") {
                break;
            }
        }
        assert!(
            log_body.contains("http://127.0.0.1:3999"),
            "log must capture preview URL line: {log_body}"
        );

        let stopped = execute_params(
            &json!({
                "effectId": "eff-c1-preview-stop",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "preview.stop",
                    "spec": { "previewId": preview_id }
                }
            }),
            &mut ledger,
        )
        .expect("preview.stop must succeed");
        assert_eq!(stopped["admission"], json!("preview-stopped"));
        assert_eq!(stopped["previewId"], json!(preview_id));

        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(unix)]
    fn kernel_extended_shell_session_start_write_close() {
        let _guard = EXTENDED_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvVarGuard::set("HZ_EFFECT_HOST_KERNEL_EXTENDED", "1");
        // Piped path (**1116**) — isolate from **1118** script PTY default.
        let _no_pty = EnvVarGuard::set("HZ_NO_PTY", "1");

        let sandbox = std::env::temp_dir().join(format!(
            "hz-c1-shell-session-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(sandbox.join(".hzcode").join("kernel")).unwrap();
        let mut ledger = HermeticEffectLedger::default();

        let started = execute_params(
            &json!({
                "effectId": "eff-c1-ss-start",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "shell_session.start",
                    "spec": {
                        "command": "cat"
                    }
                }
            }),
            &mut ledger,
        )
        .expect("shell_session.start must succeed under EXTENDED");
        assert_eq!(started["admission"], json!("shell-session-started"));
        assert_eq!(started["pty"], json!(false), "HZ_NO_PTY=1 must force piped: {started}");
        let session_id = started["sessionId"].as_str().expect("sessionId").to_string();
        let pid = started["pid"].as_u64().expect("pid");
        assert!(pid > 0, "pid must be positive: {started}");

        let wrote = execute_params(
            &json!({
                "effectId": "eff-c1-ss-write",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "shell_session.write",
                    "spec": {
                        "sessionId": session_id,
                        "input": "hello-kernel-session\n"
                    }
                }
            }),
            &mut ledger,
        )
        .expect("shell_session.write must succeed");
        assert_eq!(wrote["admission"], json!("shell-session-wrote"));
        let out = wrote["output"].as_str().unwrap_or("");
        assert!(
            out.contains("hello-kernel-session"),
            "write must echo via cat into log: {out}"
        );

        let closed = execute_params(
            &json!({
                "effectId": "eff-c1-ss-close",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "shell_session.close",
                    "spec": { "sessionId": session_id }
                }
            }),
            &mut ledger,
        )
        .expect("shell_session.close must succeed");
        assert_eq!(closed["admission"], json!("shell-session-closed"));

        let _ = std::fs::remove_dir_all(&sandbox);
    }

    /// Ruling **1210**: winsize clamp is shared; Windows OwnerLog has no ConPTY.
    #[test]
    fn shell_session_winsize_clamp_and_windows_piped_honesty() {
        assert_eq!(clamp_pty_dim(None, 80), 80);
        assert_eq!(clamp_pty_dim(Some(0), 24), 24);
        assert_eq!(clamp_pty_dim(Some(100), 80), 100);
        assert_eq!(clamp_pty_dim(Some(9999), 80), 512);
        #[cfg(not(unix))]
        {
            // Windows path always forces piped — no posix_openpt/ConPTY OwnerLog.
            let sandbox = std::env::temp_dir().join(format!(
                "hz-c1-shell-session-win-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4()
            ));
            let _ = std::fs::create_dir_all(sandbox.join(".hzcode").join("kernel"));
            // spawn_shell_session_child with force_pipe=false still pipes on Windows.
            let log = sandbox.join("t.log");
            let _ = std::fs::write(&log, []);
            let spawned = spawn_shell_session_child("echo hi", &sandbox, &log, false, false, 80, 24);
            // bash may be absent on Windows CI — accept spawn failure OR piped backend.
            if let Ok((_c, _s, pty, backend, sigwinch)) = spawned {
                assert_eq!(pty, false);
                assert!(backend.is_null());
                assert_eq!(sigwinch, false);
            }
            let _ = std::fs::remove_dir_all(&sandbox);
        }
    }

    /// Ruling **1217**: process.spawn under EXTENDED OwnerLog-waits stream-only argv.
    #[test]
    #[cfg(unix)]
    fn kernel_extended_process_spawn_stream_only() {
        let _guard = EXTENDED_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvVarGuard::set("HZ_EFFECT_HOST_KERNEL_EXTENDED", "1");
        let sandbox = std::env::temp_dir().join(format!(
            "hz-c1-process-spawn-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let _ = std::fs::create_dir_all(&sandbox);
        let mut ledger = HermeticEffectLedger::default();
        let started = execute_params(
            &json!({
                "effectId": "eff-process-spawn-1217",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "process.spawn",
                    "spec": { "argv": ["printf", "ok-1217"] }
                }
            }),
            &mut ledger,
        )
        .expect("process.spawn must succeed under EXTENDED");
        assert_eq!(started["admission"], json!("process-spawned"));
        assert_eq!(started["kind"], json!("process.spawn"));
        assert_eq!(started["exitCode"], json!(0));
        let stdout = started["stdout"].as_str().unwrap_or("");
        assert!(
            stdout.contains("ok-1217"),
            "stdout must capture printf: {started}"
        );

        // Without EXTENDED, refuse with honesty (ambient Bun residual).
        drop(_env);
        let _off = EnvVarGuard::remove("HZ_EFFECT_HOST_KERNEL_EXTENDED");
        let mut ledger2 = HermeticEffectLedger::default();
        let err = execute_params(
            &json!({
                "effectId": "eff-process-spawn-off",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "process.spawn",
                    "spec": { "argv": ["true"] }
                }
            }),
            &mut ledger2,
        )
        .expect_err("process.spawn must refuse without EXTENDED");
        assert!(
            err.contains("ruling 1217") || err.contains("ambient Bun"),
            "refuse must name 1217: {err}"
        );
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    /// Ruling **1220**: process.spawn wait:false + write + close OwnerLog session.
    #[test]
    #[cfg(unix)]
    fn kernel_extended_process_spawn_detach_write_close() {
        let _guard = EXTENDED_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvVarGuard::set("HZ_EFFECT_HOST_KERNEL_EXTENDED", "1");
        let sandbox = std::env::temp_dir().join(format!(
            "hz-c1-process-spawn-detach-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let _ = std::fs::create_dir_all(&sandbox);
        let mut ledger = HermeticEffectLedger::default();
        // cat reads stdin until EOF — keep alive for write then close.
        let started = execute_params(
            &json!({
                "effectId": "eff-process-spawn-detach-1220",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "process.spawn",
                    "spec": {
                        "argv": ["cat"],
                        "wait": false
                    }
                }
            }),
            &mut ledger,
        )
        .expect("process.spawn wait:false must succeed under EXTENDED");
        assert_eq!(started["admission"], json!("process-spawned-detach"));
        assert_eq!(started["wait"], json!(false));
        let spawn_id = started["spawnId"].as_str().expect("spawnId");
        let pid = started["pid"].as_u64().expect("pid");
        assert!(pid > 0, "pid must be positive: {started}");
        let log_path = started["logPath"].as_str().expect("logPath");
        assert!(
            Path::new(log_path).is_file(),
            "log must exist: {log_path}"
        );

        let wrote = execute_params(
            &json!({
                "effectId": "eff-process-spawn-write-1220",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "process.spawn.write",
                    "spec": { "spawnId": spawn_id, "input": "hello-1220\n" }
                }
            }),
            &mut ledger,
        )
        .expect("process.spawn.write must succeed");
        assert_eq!(wrote["admission"], json!("process-spawn-wrote"));
        let mut saw = false;
        for _ in 0..40 {
            thread::sleep(Duration::from_millis(50));
            let body = std::fs::read_to_string(log_path).unwrap_or_default();
            if body.contains("hello-1220") {
                saw = true;
                break;
            }
        }
        assert!(saw, "log must capture written line: {wrote}");

        let read = execute_params(
            &json!({
                "effectId": "eff-process-spawn-read-1222",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "process.spawn.read",
                    "spec": { "spawnId": spawn_id, "sinceOffset": 0 }
                }
            }),
            &mut ledger,
        )
        .expect("process.spawn.read must succeed");
        assert_eq!(read["admission"], json!("process-spawn-read"));
        assert!(
            read["output"]
                .as_str()
                .unwrap_or("")
                .contains("hello-1220"),
            "read must return log bytes: {read}"
        );

        let closed = execute_params(
            &json!({
                "effectId": "eff-process-spawn-close-1220",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "process.spawn.close",
                    "spec": { "spawnId": spawn_id }
                }
            }),
            &mut ledger,
        )
        .expect("process.spawn.close must succeed");
        assert_eq!(closed["admission"], json!("process-spawn-closed"));
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    /// Ruling **1223**: detach bun/node script runners pass preflight; wait-path still refuses.
    #[test]
    fn process_spawn_detach_runner_preflight_carve() {
        assert!(
            process_spawn_detach_runner_ok(&[
                "bun".into(),
                "run".into(),
                "codemode-child.ts".into()
            ]),
            "basename bun + .ts must match"
        );
        assert!(
            process_spawn_detach_runner_ok(&[
                "/home/x/.bun/bin/bun".into(),
                "run".into(),
                "/opt/app/codemode-child.ts".into()
            ]),
            "path-qualified bun + .ts must match"
        );
        assert!(
            process_spawn_detach_runner_ok(&["node.exe".into(), "runner.js".into()]),
            "node.exe + .js must match"
        );
        assert!(
            !process_spawn_detach_runner_ok(&["bun".into(), "install".into()]),
            "bun without script must not match"
        );
        assert!(
            !process_spawn_detach_runner_ok(&["python".into(), "x.py".into()]),
            "python must not match"
        );

        process_spawn_preflight_argv(
            &["bun".into(), "run".into(), "child.ts".into()],
            false,
        )
        .expect("detach bun runner must pass preflight");
        process_spawn_preflight_argv(
            &["/usr/bin/node".into(), "child.mjs".into()],
            false,
        )
        .expect("detach path-qualified node must pass");
        let wait_err = process_spawn_preflight_argv(
            &["bun".into(), "run".into(), "child.ts".into()],
            true,
        )
        .expect_err("wait-path bun must still refuse");
        assert!(
            wait_err.contains("arbitrary_fs") || wait_err.contains("unobserved"),
            "wait refuse must name class: {wait_err}"
        );
    }

    /// Ruling **1221**: detach env merge allows code_mode frame key; refuses secrets.
    #[test]
    fn process_spawn_detach_env_merge_codemode_frame_key() {
        let mut spec = SpawnSpec {
            program: "true".into(),
            args: vec![],
            cwd: std::env::temp_dir(),
            env: vec![("PATH".into(), "/bin".into())],
            stdin: None,
        };
        let ok_params = json!({
            "dispatch": {
                "kind": "process.spawn",
                "spec": {
                    "argv": ["true"],
                    "wait": false,
                    "env": {
                        "HZ_CODEMODE_FRAME_KEY": "frame-abc",
                        "HZ_SANDBOX_CHILD_NET": "off"
                    }
                }
            }
        });
        merge_process_spawn_detach_env(&mut spec, &ok_params).expect("merge ok");
        assert!(
            spec.env
                .iter()
                .any(|(k, v)| k == "HZ_CODEMODE_FRAME_KEY" && v == "frame-abc"),
            "frame key must merge: {:?}",
            spec.env
        );
        assert!(
            spec.env
                .iter()
                .any(|(k, v)| k == "HZ_SANDBOX_CHILD_NET" && v == "off"),
            "sandbox child net must merge: {:?}",
            spec.env
        );

        let bad = json!({
            "dispatch": {
                "spec": { "env": { "HZ_API_KEY": "secret" } }
            }
        });
        let err = merge_process_spawn_detach_env(&mut spec, &bad).expect_err("secret refused");
        assert!(
            err.contains("secret-shaped") || err.contains("HZ_API_KEY"),
            "refuse must name secret key: {err}"
        );

        let bad2 = json!({
            "dispatch": {
                "spec": { "env": { "OPENAI_API_KEY": "nope" } }
            }
        });
        let err2 = merge_process_spawn_detach_env(&mut spec, &bad2).expect_err("non-HZ refused");
        assert!(
            err2.contains("HZ_/LANG/TERM") || err2.contains("OPENAI"),
            "refuse must name allowlist: {err2}"
        );
    }

    #[test]
    #[cfg(unix)]
    fn kernel_extended_shell_session_native_pty_posix_openpt() {
        let _guard = EXTENDED_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvVarGuard::set("HZ_EFFECT_HOST_KERNEL_EXTENDED", "1");
        let _clear_no_pty = EnvVarGuard::remove("HZ_NO_PTY");
        let _clear_backend = EnvVarGuard::remove("HZ_PTY_BACKEND");

        let sandbox = std::env::temp_dir().join(format!(
            "hz-c1-shell-session-pty-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(sandbox.join(".hzcode").join("kernel")).unwrap();
        let mut ledger = HermeticEffectLedger::default();

        let started = execute_params(
            &json!({
                "effectId": "eff-c1-ss-pty-start",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "shell_session.start",
                    "spec": { "command": "cat", "cols": 100, "rows": 40 }
                }
            }),
            &mut ledger,
        )
        .expect("shell_session.start with native PTY must succeed");
        assert_eq!(started["admission"], json!("shell-session-started"));
        assert_eq!(started["pty"], json!(true), "native/script PTY must report pty: {started}");
        assert_eq!(started["cols"], json!(100));
        assert_eq!(started["rows"], json!(40));
        assert!(
            started["ptyBackend"] == json!("posix_openpt")
                || started["ptyBackend"] == json!("script"),
            "expected posix_openpt or script backend: {started}"
        );
        if started["ptyBackend"] == json!("posix_openpt") {
            assert_eq!(
                started["winsizeApplied"],
                json!(true),
                "native PTY must apply TIOCSWINSZ: {started}"
            );
            assert_eq!(
                started["sigwinchSent"],
                json!(true),
                "native PTY start must SIGWINCH process group: {started}"
            );
        }
        let session_id = started["sessionId"].as_str().expect("sessionId").to_string();

        let wrote = execute_params(
            &json!({
                "effectId": "eff-c1-ss-pty-write",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "shell_session.write",
                    "spec": {
                        "sessionId": session_id,
                        "input": "hello-pty-session\n"
                    }
                }
            }),
            &mut ledger,
        )
        .expect("shell_session.write under PTY must succeed");
        let out = wrote["output"].as_str().unwrap_or("");
        assert!(
            out.contains("hello-pty-session"),
            "PTY write must echo via cat into log: {out}"
        );

        if started["ptyBackend"] == json!("posix_openpt") {
            let resized = execute_params(
                &json!({
                    "effectId": "eff-c1-ss-pty-resize",
                    "sandboxRoot": sandbox.to_string_lossy(),
                    "dispatch": {
                        "kind": "shell_session.resize",
                        "spec": {
                            "sessionId": session_id,
                            "cols": 132,
                            "rows": 48
                        }
                    }
                }),
                &mut ledger,
            )
            .expect("shell_session.resize must succeed on native PTY");
            assert_eq!(resized["admission"], json!("shell-session-resized"));
            assert_eq!(resized["cols"], json!(132));
            assert_eq!(resized["rows"], json!(48));
            assert_eq!(resized["winsizeApplied"], json!(true));
            assert_eq!(
                resized["sigwinchSent"],
                json!(true),
                "resize must SIGWINCH the session process group: {resized}"
            );
        }

        let closed = execute_params(
            &json!({
                "effectId": "eff-c1-ss-pty-close",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "shell_session.close",
                    "spec": { "sessionId": session_id }
                }
            }),
            &mut ledger,
        )
        .expect("shell_session.close must succeed");
        assert_eq!(closed["admission"], json!("shell-session-closed"));

        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn kernel_extended_shell_session_script_backend_forced() {
        let _guard = EXTENDED_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvVarGuard::set("HZ_EFFECT_HOST_KERNEL_EXTENDED", "1");
        let _clear_no_pty = EnvVarGuard::remove("HZ_NO_PTY");
        let _backend = EnvVarGuard::set("HZ_PTY_BACKEND", "script");
        if which_in_path("script").is_none() {
            return;
        }

        let sandbox = std::env::temp_dir().join(format!(
            "hz-c1-shell-session-script-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(sandbox.join(".hzcode").join("kernel")).unwrap();
        let mut ledger = HermeticEffectLedger::default();

        let started = execute_params(
            &json!({
                "effectId": "eff-c1-ss-script-start",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "shell_session.start",
                    "spec": { "command": "cat" }
                }
            }),
            &mut ledger,
        )
        .expect("shell_session.start with HZ_PTY_BACKEND=script must succeed");
        assert_eq!(started["pty"], json!(true));
        assert_eq!(started["ptyBackend"], json!("script"));
        let session_id = started["sessionId"].as_str().expect("sessionId").to_string();

        let wrote = execute_params(
            &json!({
                "effectId": "eff-c1-ss-script-write",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "shell_session.write",
                    "spec": {
                        "sessionId": session_id,
                        "input": "hello-script-backend\n"
                    }
                }
            }),
            &mut ledger,
        )
        .expect("script-backend write must succeed");
        let out = wrote["output"].as_str().unwrap_or("");
        assert!(
            out.contains("hello-script-backend"),
            "script backend write must echo: {out}"
        );

        let _ = execute_params(
            &json!({
                "effectId": "eff-c1-ss-script-close",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "shell_session.close",
                    "spec": { "sessionId": session_id }
                }
            }),
            &mut ledger,
        );
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(unix)]
    fn kernel_extended_admits_hook_exec_sandboxed() {
        let _guard = EXTENDED_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvVarGuard::set("HZ_EFFECT_HOST_KERNEL_EXTENDED", "1");

        let sandbox = std::env::temp_dir().join(format!(
            "hz-c1-hook-ext-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&sandbox).unwrap();
        let mut ledger = HermeticEffectLedger::default();

        let out = execute_params(
            &json!({
                "effectId": "eff-c1-hook-ext",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "hook.exec",
                    "spec": {
                        "point": "preTool",
                        "index": 0,
                        "argv": ["echo", "hook-ok"]
                    }
                }
            }),
            &mut ledger,
        )
        .expect("opt-in hook.exec must succeed");

        assert_eq!(out["verdict"], json!("settled"));
        assert_eq!(out["kind"], json!("hook.exec"));
        assert_eq!(out["point"], json!("preTool"));
        assert_eq!(out["index"], json!(0));
        assert_eq!(out["exitCode"], json!(0));
        assert_eq!(out["resultDigestStable"], json!(true));
        assert!(
            out["stdout"].as_str().unwrap_or("").contains("hook-ok"),
            "stdout must contain hook-ok: {out}"
        );

        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(unix)]
    fn kernel_extended_hook_exec_feeds_stdin_json_line() {
        let _guard = EXTENDED_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvVarGuard::set("HZ_EFFECT_HOST_KERNEL_EXTENDED", "1");

        let sandbox = std::env::temp_dir().join(format!(
            "hz-c1-hook-stdin-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&sandbox).unwrap();
        let mut ledger = HermeticEffectLedger::default();

        // cat echoes stdin — proves JSON-line payload reaches the child (**984**).
        let out = execute_params(
            &json!({
                "effectId": "eff-c1-hook-stdin",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "hook.exec",
                    "spec": {
                        "point": "preTool",
                        "index": 0,
                        "argv": ["cat"],
                        "stdin": "{\"decision\":\"allow\"}\n"
                    }
                }
            }),
            &mut ledger,
        )
        .expect("opt-in hook.exec with stdin must succeed");

        assert_eq!(out["verdict"], json!("settled"));
        assert_eq!(out["exitCode"], json!(0));
        assert!(
            out["stdout"]
                .as_str()
                .unwrap_or("")
                .contains("\"decision\":\"allow\""),
            "stdout must echo stdin JSON: {out}"
        );

        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(unix)]
    fn kernel_extended_hook_exec_allows_sandboxed_bash_argv() {
        let _guard = EXTENDED_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvVarGuard::set("HZ_EFFECT_HOST_KERNEL_EXTENDED", "1");

        let sandbox = std::env::temp_dir().join(format!(
            "hz-c1-hook-bash-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&sandbox).unwrap();
        let mut ledger = HermeticEffectLedger::default();

        // bash is ArbitraryFs under shell.exec classification; hook.exec admits
        // it under sandbox with stream observation only (**984**).
        let out = execute_params(
            &json!({
                "effectId": "eff-c1-hook-bash",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "hook.exec",
                    "spec": {
                        "point": "preTool",
                        "index": 0,
                        "argv": ["bash", "-c", "printf '%s\\n' '{\"decision\":\"allow\"}'"],
                        "stdin": "{\"event\":\"tool.pre\"}\n"
                    }
                }
            }),
            &mut ledger,
        )
        .expect("sandboxed bash hook.exec must succeed");

        assert_eq!(out["verdict"], json!("settled"));
        assert_eq!(out["exitCode"], json!(0));
        assert!(
            out["stdout"]
                .as_str()
                .unwrap_or("")
                .contains("\"decision\":\"allow\""),
            "stdout must contain allow decision: {out}"
        );

        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn a15_mcp_read_bounded_line_rejects_oversized_frame() {
        let mut ok_cursor = std::io::Cursor::new(b"{\"id\":1}\n".to_vec());
        let line = mcp_read_bounded_line(&mut ok_cursor, 64)
            .expect("small frame succeeds")
            .expect("non-eof");
        assert_eq!(line, "{\"id\":1}\n");

        let oversized = vec![b'a'; 128];
        let mut bad_cursor = std::io::Cursor::new(oversized);
        let err = mcp_read_bounded_line(&mut bad_cursor, 64)
            .expect_err("oversized frame must be rejected");
        assert!(err.contains("exceeds maximum size"), "{err}");
    }

    #[test]
    fn a32_mcp_argv_session_key_is_env_and_sandbox_sensitive() {
        let argv = vec!["node".to_string(), "server.js".to_string()];
        let cwd = Path::new("/workspace");
        let env_ab = vec![
            ("A".to_string(), "1".to_string()),
            ("B".to_string(), "2".to_string()),
        ];
        let env_ba = vec![
            ("B".to_string(), "2".to_string()),
            ("A".to_string(), "1".to_string()),
        ];
        let env_changed = vec![
            ("A".to_string(), "1".to_string()),
            ("B".to_string(), "999".to_string()),
        ];

        // Order-independent deterministic env digest
        assert_eq!(
            mcp_argv_session_key(&argv, cwd, &env_ab, false),
            mcp_argv_session_key(&argv, cwd, &env_ba, false)
        );
        // Env value change invalidates session key
        assert_ne!(
            mcp_argv_session_key(&argv, cwd, &env_ab, false),
            mcp_argv_session_key(&argv, cwd, &env_changed, false)
        );
        // Sandbox wrap state change invalidates session key
        assert_ne!(
            mcp_argv_session_key(&argv, cwd, &env_ab, false),
            mcp_argv_session_key(&argv, cwd, &env_ab, true)
        );
    }
}
