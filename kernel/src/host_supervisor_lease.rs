//! H-30 / CB-6 / ruling **703** + **724** — host-wide exclusive supervisor lease.
//!
//! Exactly one live `hz-kernel` per UID: a non-blocking cross-process lock on
//! `$XDG_RUNTIME_DIR/horizon/hzk.host.lock` (Unix fallback
//! `~/.local/share/horizon/hzk.host.lock`; Windows `%LOCALAPPDATA%\\horizon\\hzk.host.lock`).
//! Complements per-state-dir `supervisor_lease` so two workspaces cannot each
//! own a live kernel. Does **not** cover Windows `--socket` peer lease (H-29).

use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::os_file_lock::ExclusiveOsFileLock;

/// Held host-wide lease. Dropping unlocks (process exit also unlocks).
#[derive(Debug)]
pub struct HostSupervisorLease {
    #[allow(dead_code)]
    lock: Option<ExclusiveOsFileLock>,
    #[allow(dead_code)]
    pub path: PathBuf,
}

fn current_user_scope() -> String {
    #[cfg(unix)]
    {
        format!("uid-{}", unsafe { libc::geteuid() })
    }
    #[cfg(windows)]
    {
        let raw = std::env::var("USERNAME").unwrap_or_default();
        let sanitized: String = raw
            .trim()
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
            .collect();
        if sanitized.is_empty() {
            "user-default".to_string()
        } else {
            format!("user-{sanitized}")
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        "user-default".to_string()
    }
}

fn abs_env_dir(raw: Option<&str>) -> Option<PathBuf> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let path = PathBuf::from(trimmed);
    if path.is_absolute() {
        Some(path)
    } else {
        None
    }
}

fn host_lock_path_from(
    xdg_runtime_dir: Option<&str>,
    local_app_data: Option<&str>,
    user_profile: Option<&str>,
    home: Option<&str>,
) -> PathBuf {
    #[cfg(windows)]
    {
        let _ = home;
        // Honor XDG_RUNTIME_DIR first (same precedence as Unix): embedders
        // and the integration harness isolate parallel kernels per-spawn
        // through it (ruling 703); ignoring it on Windows made every
        // parallel kernel fight over the one LOCALAPPDATA host lock.
        if let Some(dir) = abs_env_dir(xdg_runtime_dir) {
            return dir.join("horizon").join("hzk.host.lock");
        }
        if let Some(local) = abs_env_dir(local_app_data) {
            return local.join("horizon").join("hzk.host.lock");
        }
        if let Some(profile) = abs_env_dir(user_profile) {
            return profile
                .join("AppData")
                .join("Local")
                .join("horizon")
                .join("hzk.host.lock");
        }
        std::env::temp_dir()
            .join(format!("horizon-{}", current_user_scope()))
            .join("hzk.host.lock")
    }
    #[cfg(not(windows))]
    {
        let _ = (local_app_data, user_profile);
        if let Some(dir) = abs_env_dir(xdg_runtime_dir) {
            return dir.join("horizon").join("hzk.host.lock");
        }
        if let Some(home_dir) = abs_env_dir(home) {
            return home_dir
                .join(".local")
                .join("share")
                .join("horizon")
                .join("hzk.host.lock");
        }
        std::env::temp_dir()
            .join(format!("horizon-{}", current_user_scope()))
            .join("hzk.host.lock")
    }
}

/// Resolved lock path for doctor / `ping` honesty (no lock taken).
/// Always returns an absolute path anchored to the user/account directory (or a
/// user/UID-scoped temp fallback), never a relative CWD path.
pub fn host_lock_path() -> PathBuf {
    let xdg = std::env::var("XDG_RUNTIME_DIR").ok();
    let local = std::env::var("LOCALAPPDATA").ok();
    let profile = std::env::var("USERPROFILE").ok();
    let home = std::env::var("HOME").ok();
    host_lock_path_from(
        xdg.as_deref(),
        local.as_deref(),
        profile.as_deref(),
        home.as_deref(),
    )
}

/// Additive `ping.hostSupervisorLease` wire (no secrets).
pub fn host_supervisor_lease_json() -> Value {
    json!({
        "path": host_lock_path().display().to_string(),
        "unixFlock": cfg!(unix),
        "windowsFileLock": cfg!(windows),
        "crossProcessLock": cfg!(any(unix, windows)),
    })
}

fn host_lease_disabled() -> bool {
    match std::env::var("HZ_SUPERVISOR_LEASE") {
        Ok(raw) => {
            let v = raw.trim().to_ascii_lowercase();
            v == "0" || v == "false" || v == "off" || v == "no"
        }
        Err(_) => false,
    }
}

impl HostSupervisorLease {
    /// Acquire exclusive non-blocking lock on the host-wide lock file.
    ///
    /// Set `HZ_SUPERVISOR_LEASE=0` to skip (same escape as per-state lease
    /// for multi-owner integration topology).
    pub fn try_acquire() -> Result<Self, String> {
        let path = host_lock_path();
        if host_lease_disabled() {
            ensure_parent(&path)?;
            let _placeholder = OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(&path)
                .map_err(|e| {
                    format!("HZ_PRECONDITION_FAILED: host supervisor lease unavailable: {e}")
                })?;
            return Ok(Self { lock: None, path });
        }
        #[cfg(not(any(unix, windows)))]
        {
            return Err(
                "HZ_PRECONDITION_FAILED: supervisor.host_lease_held unsupported on this OS".into(),
            );
        }
        #[cfg(any(unix, windows))]
        {
            ensure_parent(&path)?;
            // Probe open separately so open/permission errors are never
            // misreported as lock contention (`WouldBlock`).
            match open_host_lock_probe(&path) {
                Ok(_probe) => {}
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    let held_pid = read_host_lock_pid(&path);
                    return Err(format!(
                        "HZ_PRECONDITION_FAILED: supervisor.host_lease_held (pid={})",
                        held_pid
                            .map(|p| p.to_string())
                            .unwrap_or_else(|| "unknown".into()),
                    ));
                }
                Err(e) => {
                    return Err(format!(
                        "HZ_PRECONDITION_FAILED: host supervisor lease open/permission failed ({}): {e}",
                        path.display()
                    ));
                }
            }
            match ExclusiveOsFileLock::try_acquire(&path) {
                Ok(lock) => {
                    let _ = lock.write_pid(std::process::id());
                    Ok(Self {
                        lock: Some(lock),
                        path,
                    })
                }
                Err(()) => {
                    let held_pid = read_host_lock_pid(&path);
                    Err(format!(
                        "HZ_PRECONDITION_FAILED: supervisor.host_lease_held (pid={})",
                        held_pid
                            .map(|p| p.to_string())
                            .unwrap_or_else(|| "unknown".into()),
                    ))
                }
            }
        }
    }
}

fn open_host_lock_probe(path: &Path) -> std::io::Result<std::fs::File> {
    let mut opts = OpenOptions::new();
    opts.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
    }
    opts.open(path)
}

fn ensure_parent(path: &Path) -> Result<(), String> {
    let parent = path.parent().unwrap_or(Path::new("."));
    fs::create_dir_all(parent)
        .map_err(|e| format!("HZ_PRECONDITION_FAILED: host supervisor lease unavailable: {e}"))
}

fn read_host_lock_pid(path: &Path) -> Option<u32> {
    let raw = fs::read_to_string(path).ok()?;
    raw.trim().parse::<u32>().ok().filter(|p| *p > 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Mutex;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    fn isolated_runtime() -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "hz-host-lease-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = fs::create_dir_all(&dir);
        dir
    }

    #[test]
    fn host_lock_path_anchors_to_absolute_temp_scope_when_env_unset() {
        let fallback = host_lock_path_from(None, None, None, None);
        assert!(
            fallback.is_absolute(),
            "fallback host_lock_path must be absolute, never relative CWD: {}",
            fallback.display()
        );
        assert!(
            fallback.starts_with(std::env::temp_dir()),
            "fallback must live under temp_dir: {}",
            fallback.display()
        );
        assert_eq!(
            fallback.file_name().and_then(|n| n.to_str()),
            Some("hzk.host.lock")
        );

        // Relative env vars must also be rejected in favor of the absolute fallback.
        let rel_fallback = host_lock_path_from(
            Some("relative/runtime"),
            Some("relative/local"),
            Some("relative/profile"),
            Some("relative/home"),
        );
        assert!(
            rel_fallback.is_absolute(),
            "relative env vars must not produce a CWD-relative lock path: {}",
            rel_fallback.display()
        );
        assert_eq!(rel_fallback, fallback);
    }

    #[test]
    fn host_supervisor_lease_distinguishes_open_failure_from_contention() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let runtime = isolated_runtime();
        let lock_dir_collision = runtime.join("horizon").join("hzk.host.lock");
        // Creating a directory at the lock-file path forces an open/permission
        // failure rather than a `WouldBlock` lock contention error.
        fs::create_dir_all(&lock_dir_collision).expect("create colliding dir");

        let prev = std::env::var("XDG_RUNTIME_DIR").ok();
        std::env::set_var("XDG_RUNTIME_DIR", &runtime);
        let err = HostSupervisorLease::try_acquire().unwrap_err();
        match prev {
            Some(v) => std::env::set_var("XDG_RUNTIME_DIR", v),
            None => std::env::remove_var("XDG_RUNTIME_DIR"),
        }
        let _ = fs::remove_dir_all(&runtime);

        assert!(
            err.contains("open/permission failed"),
            "open error must report open/permission failure, got: {err}"
        );
        assert!(
            !err.contains("supervisor.host_lease_held"),
            "open error must not masquerade as lock contention: {err}"
        );
    }

    #[test]
    fn exclusive_host_supervisor_lease_blocks_second_holder() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let runtime = isolated_runtime();
        let prev = std::env::var("XDG_RUNTIME_DIR").ok();
        std::env::set_var("XDG_RUNTIME_DIR", &runtime);
        let first = HostSupervisorLease::try_acquire().expect("first host acquire");
        let second = HostSupervisorLease::try_acquire();
        assert!(second.is_err(), "{second:?}");
        let err = second.unwrap_err();
        assert!(err.contains("supervisor.host_lease_held"), "{err}");
        drop(first);
        let third = HostSupervisorLease::try_acquire().expect("after release");
        drop(third);
        match prev {
            Some(v) => std::env::set_var("XDG_RUNTIME_DIR", v),
            None => std::env::remove_var("XDG_RUNTIME_DIR"),
        }
        let _ = fs::remove_dir_all(&runtime);
    }
}
