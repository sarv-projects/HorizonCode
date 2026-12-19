//! Filesystem hardening: owner-only state directories and state files.
//!
//! The kernel state dir holds event payloads, receipts and leases — nothing in
//! it is meant to be world-readable. New directories are created 0700 and new
//! files 0600 on unix. On Windows the same intent is applied by setting an
//! explicit DACL (inheritance removed) that grants only the current user, via
//! the OS icacls utility. Permission failures are returned to the caller, which
//! must fail closed when securing state. Other platforms are a no-op
//! (documented, never claimed as enforcement).

use std::fs::OpenOptions;
use std::path::Path;

/// Restrict a directory to its owner (0700 on unix, an owner-only DACL on windows).
pub fn private_dir(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(windows)]
    {
        ensure_owner_only_dacl(path, true, false)?;
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = path;
    }
    Ok(())
}

/// Restrict a file to its owner (0600 on unix, an owner-only DACL on windows).
pub fn private_file(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(windows)]
    {
        set_owner_only_dacl(path, false)?;
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = path;
    }
    Ok(())
}

/// Tighten a non-root, explicit parent before creating a sensitive state file.
/// Avoid changing the process working directory or a filesystem root when callers
/// pass a bare filename or a file directly under a root.
fn private_file_parent(path: &Path) -> std::io::Result<()> {
    let Some(parent) = path.parent() else {
        return Ok(());
    };
    if parent.as_os_str().is_empty() || parent == Path::new(".") || parent.parent().is_none() {
        return Ok(());
    }
    private_dir(parent)
}

#[cfg(all(test, any(unix, windows)))]
mod acl_error_tests {
    use super::*;

    #[test]
    fn private_dir_reports_acl_failure_instead_of_ignoring_it() {
        let missing = std::env::temp_dir().join(format!("hz-permm-missing-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&missing);
        let outcome = private_dir(&missing);
        assert!(
            format!("{outcome:?}").starts_with("Err("),
            "private_dir must return an error when permissions cannot be applied; got {outcome:?}"
        );
    }

    #[test]
    fn resolve_icacls_path_uses_system_root_with_fallback() {
        assert_eq!(
            resolve_icacls_path_from(Some(r"D:\WinNT")),
            std::path::PathBuf::from(r"D:\WinNT\System32\icacls.exe")
        );
        assert_eq!(
            resolve_icacls_path_from(Some(r"C:\Windows\")),
            std::path::PathBuf::from(r"C:\Windows\System32\icacls.exe")
        );
        assert_eq!(
            resolve_icacls_path_from(None),
            std::path::PathBuf::from(r"C:\Windows\System32\icacls.exe")
        );
        assert_eq!(
            resolve_icacls_path_from(Some("   ")),
            std::path::PathBuf::from(r"C:\Windows\System32\icacls.exe")
        );
    }

    #[test]
    fn write_new_preserves_existing_file_on_hardening_error_and_replaces_atomically() {
        let dir = std::env::temp_dir().join(format!(
            "hz-permm-atomic-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).expect("scratch dir");
        let target = dir.join("state.json");
        write_new(&target, b"original-bytes").expect("initial write_new");
        assert_eq!(std::fs::read(&target).expect("read original"), b"original-bytes");

        // A failing permission-hardening step must not truncate or overwrite
        // the existing file, and must clean up its sibling temp file.
        let err = write_new_with_hardener(&target, b"replacement-bytes", |_tmp| {
            Err(std::io::Error::other("simulated DACL/chmod failure"))
        })
        .expect_err("hardening failure must return Err");
        assert!(err.to_string().contains("simulated DACL/chmod failure"));
        assert_eq!(
            std::fs::read(&target).expect("existing bytes preserved"),
            b"original-bytes"
        );
        let leftover_temps: Vec<_> = std::fs::read_dir(&dir)
            .expect("read_dir")
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp."))
            .collect();
        assert!(
            leftover_temps.is_empty(),
            "failed write_new must remove sibling temp file"
        );

        // Subsequent normal write_new atomically replaces the target.
        write_new(&target, b"updated-bytes").expect("atomic replace");
        assert_eq!(
            std::fs::read(&target).expect("read updated"),
            b"updated-bytes"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// Append-only state-file options; `open` secures an explicit parent before creation
/// and applies a file-specific owner-only ACL on Windows.
pub struct AppendOptions {
    inner: OpenOptions,
}

impl AppendOptions {
    pub fn open(&self, path: impl AsRef<Path>) -> std::io::Result<std::fs::File> {
        let path = path.as_ref();
        private_file_parent(path)?;
        #[cfg(windows)]
        let existed = path.exists();
        let file = self.inner.open(path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
        }
        #[cfg(windows)]
        ensure_owner_only_dacl(path, false, !existed)?;
        Ok(file)
    }
}

pub fn append_options() -> AppendOptions {
    let mut options = OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    AppendOptions { inner: options }
}

/// Best-effort parent directory sync after atomic rename on Unix and Windows.
fn sync_parent_dir_best_effort(path: &Path) {
    let Some(parent) = path.parent() else {
        return;
    };
    if parent.as_os_str().is_empty() {
        return;
    }
    #[cfg(unix)]
    {
        if let Ok(dir) = std::fs::File::open(parent) {
            let _ = dir.sync_data();
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS;
        if let Ok(dir) = OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(parent)
        {
            let _ = dir.sync_all();
        }
    }
}

fn write_new_with_hardener<F>(path: &Path, contents: &[u8], harden: F) -> std::io::Result<()>
where
    F: FnOnce(&Path) -> std::io::Result<()>,
{
    use std::io::Write;
    private_file_parent(path)?;
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("state");
    let tmp_name = format!(".{file_name}.tmp.{}", uuid::Uuid::new_v4());
    let tmp_path = match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.join(&tmp_name),
        _ => std::path::PathBuf::from(&tmp_name),
    };

    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }

    let result: std::io::Result<()> = (|| {
        let mut file = options.open(&tmp_path)?;
        file.write_all(contents)?;
        file.flush()?;
        file.sync_data()?;
        drop(file);
        harden(&tmp_path)?;
        std::fs::rename(&tmp_path, path)?;
        sync_parent_dir_best_effort(path);
        Ok(())
    })();

    if result.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
    }
    result
}

/// Create or replace a state file atomically after securing its explicit parent;
/// writes to a sibling temp file and applies owner-only permissions (0600 on unix,
/// DACL on windows) before replacing the target so existing bytes are never
/// truncated before hardening succeeds.
pub fn write_new(path: &Path, contents: &[u8]) -> std::io::Result<()> {
    write_new_with_hardener(path, contents, |tmp_path| {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(tmp_path, std::fs::Permissions::from_mode(0o600))?;
        }
        #[cfg(windows)]
        {
            set_owner_only_dacl(tmp_path, false)?;
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = tmp_path;
        }
        Ok(())
    })
}

/// Atomically create a brand-new owner-only state file (fails with
/// `ErrorKind::AlreadyExists` if the file already exists so concurrent writers
/// cannot overwrite each other).
#[allow(dead_code)]
pub fn write_create_new(path: &Path, contents: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    private_file_parent(path)?;
    let mut file = options.open(path)?;
    #[cfg(windows)]
    ensure_owner_only_dacl(path, false, true)?;
    file.write_all(contents)?;
    file.flush()?;
    file.sync_data()
}

#[cfg(windows)]
fn resolve_windows_system32_dir() -> Option<std::path::PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    extern "system" {
        fn GetSystemDirectoryW(lpBuffer: *mut u16, uSize: u32) -> u32;
    }
    let mut buf = vec![0u16; 260];
    let len = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) };
    if len == 0 {
        return None;
    }
    if (len as usize) >= buf.len() {
        buf.resize(len as usize + 1, 0);
        let len2 = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) };
        if len2 == 0 || (len2 as usize) >= buf.len() {
            return None;
        }
        buf.truncate(len2 as usize);
    } else {
        buf.truncate(len as usize);
    }
    let os = OsString::from_wide(&buf);
    let path = std::path::PathBuf::from(os);
    if path.as_os_str().is_empty() {
        None
    } else {
        Some(path)
    }
}

#[cfg(any(windows, test))]
fn resolve_icacls_path_from(system_root: Option<&str>) -> std::path::PathBuf {
    let root = system_root
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(r"C:\Windows");
    let trimmed = root.trim_end_matches(['\\', '/']);
    std::path::PathBuf::from(format!(r"{trimmed}\System32\icacls.exe"))
}

#[cfg(windows)]
fn resolve_icacls_path() -> std::path::PathBuf {
    if let Some(sys32) = resolve_windows_system32_dir() {
        return sys32.join("icacls.exe");
    }
    let env_root = std::env::var("SystemRoot").ok();
    resolve_icacls_path_from(env_root.as_deref())
}

#[cfg(windows)]
fn hardened_paths(
) -> &'static std::sync::Mutex<std::collections::HashSet<(std::path::PathBuf, bool)>> {
    use std::collections::HashSet;
    use std::path::PathBuf;
    use std::sync::{Mutex, OnceLock};
    static HARDENED: OnceLock<Mutex<HashSet<(PathBuf, bool)>>> = OnceLock::new();
    HARDENED.get_or_init(|| Mutex::new(HashSet::new()))
}

#[cfg(windows)]
fn ensure_owner_only_dacl(path: &Path, directory: bool, force: bool) -> std::io::Result<()> {
    let canonical = std::fs::canonicalize(path).ok();
    if !force {
        if let Some(ref key_path) = canonical {
            let guard = hardened_paths()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if guard.contains(&(key_path.clone(), directory)) {
                return Ok(());
            }
        }
    }
    set_owner_only_dacl(path, directory)?;
    if let Some(key_path) = canonical.or_else(|| std::fs::canonicalize(path).ok()) {
        let mut guard = hardened_paths()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.insert((key_path, directory));
    }
    Ok(())
}

#[cfg(any(windows, test))]
fn resolve_whoami_path_from(system_root: Option<&str>) -> std::path::PathBuf {
    let root = system_root
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(r"C:\Windows");
    let trimmed = root.trim_end_matches(['\\', '/']);
    std::path::PathBuf::from(format!(r"{trimmed}\System32\whoami.exe"))
}

#[cfg(any(windows, test))]
fn parse_whoami_sid_csv(output: &str) -> Option<String> {
    let line = output.lines().find(|l| !l.trim().is_empty())?.trim();
    let (_, raw_sid) = line.rsplit_once(',')?;
    let sid = raw_sid.trim().trim_matches('"').trim();
    if sid.starts_with("S-1-")
        && sid.len() > 4
        && sid[2..].bytes().all(|b| b.is_ascii_digit() || b == b'-')
    {
        Some(sid.to_string())
    } else {
        None
    }
}

#[cfg(windows)]
fn resolve_current_user_sid() -> Option<&'static str> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::sync::OnceLock;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    static CACHED_SID: OnceLock<Option<String>> = OnceLock::new();
    CACHED_SID
        .get_or_init(|| {
            let whoami_path = resolve_windows_system32_dir()
                .map(|dir| dir.join("whoami.exe"))
                .unwrap_or_else(|| {
                    let env_root = std::env::var("SystemRoot").ok();
                    resolve_whoami_path_from(env_root.as_deref())
                });
            let out = Command::new(whoami_path)
                .args(["/user", "/fo", "csv", "/nh"])
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW)
                .output()
                .ok()?;
            if !out.status.success() {
                return None;
            }
            let text = String::from_utf8_lossy(&out.stdout);
            parse_whoami_sid_csv(&text)
        })
        .as_deref()
}

/// Windows: replace the DACL with one that grants the current user full control
/// and nobody else, removing inherited entries. Prefers the OS-resolved current
/// user SID via `whoami /user /fo csv /nh` (cached in `OnceLock`) with fallback
/// to `USERDOMAIN\USERNAME` to avoid spoofable env-only identity. Spawn and
/// nonzero-exit failures are returned so state callers can refuse instead of
/// claiming hardening.
#[cfg(windows)]
fn set_owner_only_dacl(path: &Path, directory: bool) -> std::io::Result<()> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let principal = if let Some(sid) = resolve_current_user_sid() {
        format!("*{sid}")
    } else {
        let user = std::env::var("USERNAME").unwrap_or_default();
        if user.is_empty() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "USERNAME is unavailable; cannot apply state ACL",
            ));
        }
        let domain = std::env::var("USERDOMAIN").unwrap_or_default();
        if !domain.is_empty() && !user.contains('\\') {
            format!("{domain}\\{user}")
        } else {
            user
        }
    };
    let permissions = if directory { "(OI)(CI)F" } else { "F" };
    let grant = format!("{principal}:{permissions}");
    let status = Command::new(resolve_icacls_path())
        .arg(path)
        .arg("/inheritance:r")
        .arg("/grant:r")
        .arg(grant)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status()?;
    if !status.success() {
        return Err(std::io::Error::other(format!(
            "icacls failed to apply owner-only ACL to {} ({status})",
            path.display()
        )));
    }
    Ok(())
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;
    use std::process::Command;

    /// State-parent DACL must be tightened before append creates its first file.
    #[test]
    fn append_open_secures_parent_before_file_creation() {
        let dir = std::env::temp_dir().join(format!("hz-permm-parent-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("scratch dir");
        let append_file = dir.join("events.jsonl");
        drop(
            append_options()
                .open(&append_file)
                .expect("append state file"),
        );

        let acl = Command::new("icacls")
            .arg(&dir)
            .output()
            .expect("icacls must inspect append parent ACL");
        assert!(acl.status.success(), "icacls parent inspection failed");
        let text = String::from_utf8_lossy(&acl.stdout);
        assert!(
            !text.contains("(I)"),
            "append parent retains inherited ACEs before append file creation: {text}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `write_new` must secure an explicit parent before creating state bytes.
    #[test]
    fn write_new_secures_parent_before_file_creation() {
        let dir =
            std::env::temp_dir().join(format!("hz-permm-write-parent-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("scratch dir");
        write_new(&dir.join("secret.json"), b"state").expect("write state file");

        let acl = Command::new("icacls")
            .arg(&dir)
            .output()
            .expect("icacls must inspect write_new parent ACL");
        assert!(acl.status.success(), "icacls parent inspection failed");
        let text = String::from_utf8_lossy(&acl.stdout);
        assert!(
            !text.contains("(I)"),
            "write_new parent retains inherited ACEs before file creation: {text}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// D-6: newly secured state directories and files must not retain inherited ACEs.
    #[test]
    fn private_dir_and_state_file_remove_inherited_aces() {
        let dir = std::env::temp_dir().join(format!("hz-permm-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("scratch dir");
        let append_file = dir.join("events.jsonl");
        drop(
            append_options()
                .open(&append_file)
                .expect("append state file"),
        );
        private_dir(&dir).expect("secure state directory");
        let file = dir.join("g.txt");
        write_new(&file, b"x").expect("write_new");

        let user = std::env::var("USERNAME").expect("USERNAME must be available");
        assert!(!user.trim().is_empty(), "USERNAME must not be empty");
        let dir_acl = Command::new("icacls")
            .arg(&dir)
            .output()
            .expect("icacls must be available for ACL inspection");
        assert!(
            dir_acl.status.success(),
            "icacls directory inspection failed"
        );
        let dir_text = String::from_utf8_lossy(&dir_acl.stdout);
        assert!(
            dir_text.contains(&user),
            "directory ACL omits owner: {dir_text}"
        );
        assert!(
            !dir_text.contains("(I)"),
            "directory retains inherited ACEs: {dir_text}"
        );

        let file_acl = Command::new("icacls")
            .arg(&file)
            .output()
            .expect("icacls must inspect state file ACL");
        assert!(file_acl.status.success(), "icacls file inspection failed");
        let file_text = String::from_utf8_lossy(&file_acl.stdout);
        assert!(
            file_text.contains(&user),
            "state-file ACL omits owner: {file_text}"
        );
        assert!(
            !file_text.contains("(I)"),
            "state file retains inherited ACEs: {file_text}"
        );

        let append_acl = Command::new("icacls")
            .arg(&append_file)
            .output()
            .expect("icacls must inspect append-file ACL");
        assert!(
            append_acl.status.success(),
            "icacls append-file inspection failed"
        );
        let append_text = String::from_utf8_lossy(&append_acl.stdout);
        assert!(
            append_text.contains(&user),
            "append-file ACL omits owner: {append_text}"
        );
        assert!(
            !append_text.contains("(I)"),
            "append-created state file retains inherited ACEs: {append_text}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
