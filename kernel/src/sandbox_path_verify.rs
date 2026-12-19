//! H-31 reduced file-tool TOCTOU: re-resolve mutation paths and verify opened
//! fds stay inside `sandboxRoot` before bytes land. Does not close full H-31
//! (ambient races, rename window, universal EffectHost remain OPEN).

use std::fs::{self, File};
use std::path::{Path, PathBuf};

use crate::guard;

/// Returns true if any normal path component names a reserved Windows DOS device
/// (`CON`, `PRN`, `AUX`, `NUL`, `COM1`..`COM9`, `LPT1`..`LPT9`), including with
/// extensions (`CON.txt`), NTFS alternate data streams (`NUL:stream`), or
/// trailing dots/spaces (`AUX .`). Checked on all platforms so cross-platform
/// workspaces stay safe on Windows hosts.
pub fn has_windows_reserved_device_component(path: &Path) -> bool {
    use std::path::Component;
    for comp in path.components() {
        if let Component::Normal(os) = comp {
            let raw = os.to_string_lossy();
            let trimmed = raw.trim_end_matches(|c| c == '.' || c == ' ');
            let stem = trimmed.split(['.', ':']).next().unwrap_or("");
            if stem.is_empty() || stem.len() > 4 {
                continue;
            }
            let upper = stem.to_ascii_uppercase();
            let reserved = matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
                || (upper.len() == 4
                    && (upper.starts_with("COM") || upper.starts_with("LPT"))
                    && matches!(upper.as_bytes()[3], b'1'..=b'9'));
            if reserved {
                return true;
            }
        }
    }
    false
}

/// Lexical re-resolve + `path_contained_in` immediately before an effect.
pub fn recheck_path_in_sandbox(
    sandbox_root: &Path,
    candidate: &Path,
    expected_resolved: Option<&Path>,
) -> Result<PathBuf, String> {
    if has_windows_reserved_device_component(candidate) {
        return Err(
            "HZ_PRECONDITION_FAILED: mutation path targets reserved Windows DOS device name"
                .to_string(),
        );
    }
    if !guard::path_contained_in(sandbox_root, candidate) {
        return Err("HZ_PRECONDITION_FAILED: mutation path outside sandboxRoot".to_string());
    }
    let resolved = guard::lexical_resolve(candidate).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: mutation path could not be re-resolved".to_string()
    })?;
    if has_windows_reserved_device_component(&resolved) {
        return Err(
            "HZ_PRECONDITION_FAILED: re-resolved mutation path targets reserved Windows DOS device name"
                .to_string(),
        );
    }
    if !guard::path_contained_in(sandbox_root, &resolved) {
        return Err(
            "HZ_PRECONDITION_FAILED: re-resolved mutation path outside sandboxRoot".to_string(),
        );
    }
    if let Some(exp) = expected_resolved {
        if resolved != exp {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: path resolution moved (approved {}, now {})",
                exp.display(),
                resolved.display()
            ));
        }
    }
    Ok(resolved)
}

/// After `open`, prove the fd still names a path inside `sandbox_root` (Linux:
/// `/proc/self/fd`; elsewhere: dev/ino match against `opened_path`).
#[cfg(unix)]
pub fn verify_fd_contained_in_sandbox(
    file: &File,
    sandbox_root: &Path,
    _opened_path: &Path,
    expected_resolved: Option<&Path>,
) -> Result<(), String> {
    use std::os::unix::io::AsRawFd;

    #[cfg(target_os = "linux")]
    {
        let _ = _opened_path;
        let proc = format!("/proc/self/fd/{}", file.as_raw_fd());
        let by_fd = fs::read_link(&proc)
            .map_err(|e| format!("HZ_PRECONDITION_FAILED: readlink {proc}: {e}"))?;
        if !guard::path_contained_in(sandbox_root, &by_fd) {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: opened fd points outside sandboxRoot ({})",
                by_fd.display()
            ));
        }
        let fd_resolved = guard::lexical_resolve(&by_fd).unwrap_or(by_fd);
        if let Some(exp) = expected_resolved {
            if fd_resolved != *exp {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: symlink swap detected: fd resolves to {}, expected {}",
                    fd_resolved.display(),
                    exp.display()
                ));
            }
        }
        return Ok(());
    }

    #[cfg(not(target_os = "linux"))]
    {
        use std::os::unix::fs::MetadataExt;
        let opened_meta = file
            .metadata()
            .map_err(|e| format!("HZ_PRECONDITION_FAILED: fstat opened fd failed: {e}"))?;
        let path_meta = fs::symlink_metadata(_opened_path)
            .map_err(|e| format!("HZ_PRECONDITION_FAILED: stat opened path failed: {e}"))?;
        if path_meta.dev() != opened_meta.dev() || path_meta.ino() != opened_meta.ino() {
            return Err(
                "HZ_PRECONDITION_FAILED: opened path changed while opening (possible symlink swap)"
                    .to_string(),
            );
        }
        if !guard::path_contained_in(sandbox_root, _opened_path) {
            return Err("HZ_PRECONDITION_FAILED: opened path outside sandboxRoot".to_string());
        }
        Ok(())
    }
}

#[cfg(any(windows, test))]
fn strip_windows_verbatim_prefix(raw: &str) -> String {
    if raw.len() >= 8 && raw[..8].eq_ignore_ascii_case(r"\\?\UNC\") {
        format!(r"\\{}", &raw[8..])
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        raw.to_string()
    }
}

#[cfg(any(windows, test))]
fn normalize_windows_compare_path(raw: &str) -> String {
    let stripped = strip_windows_verbatim_prefix(raw).replace('/', r"\");
    let mut trimmed = stripped.as_str();
    while trimmed.len() > 3 && trimmed.ends_with('\\') {
        trimmed = &trimmed[..trimmed.len() - 1];
    }
    trimmed.to_lowercase()
}

#[cfg(any(windows, test))]
fn windows_path_within_root(root_norm: &str, candidate_norm: &str) -> bool {
    if candidate_norm == root_norm {
        return true;
    }
    if root_norm.ends_with('\\') {
        candidate_norm.starts_with(root_norm)
    } else {
        candidate_norm.starts_with(root_norm)
            && candidate_norm.as_bytes().get(root_norm.len()) == Some(&b'\\')
    }
}

#[cfg(windows)]
fn windows_final_path_by_handle(file: &File) -> Result<PathBuf, String> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFinalPathNameByHandleW, FILE_NAME_NORMALIZED,
    };

    let handle = file.as_raw_handle() as HANDLE;
    let mut needed = unsafe {
        GetFinalPathNameByHandleW(handle, std::ptr::null_mut(), 0, FILE_NAME_NORMALIZED)
    };
    if needed == 0 {
        let err = std::io::Error::last_os_error();
        return Err(format!(
            "HZ_PRECONDITION_FAILED: GetFinalPathNameByHandleW failed: {err}"
        ));
    }
    for _ in 0..4 {
        let mut buf = vec![0u16; needed as usize];
        let written = unsafe {
            GetFinalPathNameByHandleW(handle, buf.as_mut_ptr(), needed, FILE_NAME_NORMALIZED)
        };
        if written == 0 {
            let err = std::io::Error::last_os_error();
            return Err(format!(
                "HZ_PRECONDITION_FAILED: GetFinalPathNameByHandleW failed: {err}"
            ));
        }
        if written < needed {
            let os = OsString::from_wide(&buf[..written as usize]);
            return Ok(PathBuf::from(os));
        }
        needed = written.saturating_add(1);
    }
    Err("HZ_PRECONDITION_FAILED: GetFinalPathNameByHandleW buffer did not stabilize".to_string())
}

/// After `open` on Windows, prove the opened `HANDLE` itself resolves inside
/// `sandbox_root` via Win32 `GetFinalPathNameByHandleW` (stripping `\\?\` /
/// `\\?\UNC\` verbatim prefixes and comparing case-insensitively).
#[cfg(windows)]
pub fn verify_fd_contained_in_sandbox(
    file: &File,
    sandbox_root: &Path,
    _opened_path: &Path,
    expected_resolved: Option<&Path>,
) -> Result<(), String> {
    let final_path = windows_final_path_by_handle(file)?;
    let final_raw = final_path.to_string_lossy();
    let final_clean = strip_windows_verbatim_prefix(&final_raw);
    let final_norm = normalize_windows_compare_path(&final_clean);

    let root_canon = fs::canonicalize(sandbox_root).map_err(|e| {
        format!(
            "HZ_PRECONDITION_FAILED: cannot canonicalize sandboxRoot {}: {e}",
            sandbox_root.display()
        )
    })?;
    let root_norm = normalize_windows_compare_path(&root_canon.to_string_lossy());

    if !windows_path_within_root(&root_norm, &final_norm) {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: opened handle points outside sandboxRoot ({final_clean})"
        ));
    }
    if let Some(exp) = expected_resolved {
        let exp_resolved = fs::canonicalize(exp)
            .ok()
            .or_else(|| guard::lexical_resolve(exp))
            .unwrap_or_else(|| exp.to_path_buf());
        let exp_norm = normalize_windows_compare_path(&exp_resolved.to_string_lossy());
        if final_norm != exp_norm {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: symlink swap detected: handle resolves to {}, expected {}",
                final_clean,
                exp.display()
            ));
        }
    }
    Ok(())
}

#[cfg(not(any(unix, windows)))]
pub fn verify_fd_contained_in_sandbox(
    _file: &File,
    sandbox_root: &Path,
    opened_path: &Path,
    expected_resolved: Option<&Path>,
) -> Result<(), String> {
    recheck_path_in_sandbox(sandbox_root, opened_path, expected_resolved).map(|_| ())
}

/// `(device, inode)` of a regular (non-symlink) leaf — used to detect alias swaps
/// between read and commit (P0-3 / ruling **999**).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PathIdentity {
    pub device: u64,
    pub inode: u64,
}

/// Windows stable identity: volume serial + file index from
/// `GetFileInformationByHandle` (same pattern as `workspace_binding`).
/// Replaces the former `(0, len)` stub, under which every same-length
/// file swap compared equal and parent-dir pins always matched.
#[cfg(windows)]
fn windows_path_identity(path: &Path) -> Result<PathIdentity, String> {
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
    };

    let handle = fs::OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|e| {
            format!(
                "HZ_PRECONDITION_FAILED: mutation path identity open failed for {}: {e}",
                path.display()
            )
        })?;
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    let ok =
        unsafe { GetFileInformationByHandle(handle.as_raw_handle() as HANDLE, &mut info) };
    if ok == 0 {
        let err = std::io::Error::last_os_error();
        return Err(format!(
            "HZ_PRECONDITION_FAILED: mutation path identity query failed for {}: {err}",
            path.display()
        ));
    }
    Ok(PathIdentity {
        device: info.dwVolumeSerialNumber as u64,
        inode: ((info.nFileIndexHigh as u64) << 32) | (info.nFileIndexLow as u64),
    })
}

/// Refuse symlink leaves; return stable identity for a later recheck.
pub fn path_identity_nofollow(path: &Path) -> Result<PathIdentity, String> {
    let meta = fs::symlink_metadata(path).map_err(|e| {
        format!("HZ_PRECONDITION_FAILED: mutation path lstat failed: {e}")
    })?;
    if meta.file_type().is_symlink() {
        return Err(
            "HZ_PRECONDITION_FAILED: mutation path refuses symlink (O_NOFOLLOW)".to_string(),
        );
    }
    if !meta.is_file() {
        return Err(
            "HZ_PRECONDITION_FAILED: mutation path requires an existing regular file".to_string(),
        );
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(PathIdentity {
            device: meta.dev(),
            inode: meta.ino(),
        })
    }
    #[cfg(windows)]
    {
        windows_path_identity(path)
    }
    #[cfg(not(any(unix, windows)))]
    {
        Ok(PathIdentity {
            device: 0,
            inode: meta.len(),
        })
    }
}

pub fn assert_path_identity_unchanged(path: &Path, expected: PathIdentity) -> Result<(), String> {
    let now = path_identity_nofollow(path)?;
    if now != expected {
        return Err(
            "HZ_PRECONDITION_FAILED: mutation path identity changed (alias swap between read and write)"
                .to_string(),
        );
    }
    Ok(())
}

/// `(device, inode)` of a non-symlink directory — used to pin rename destination
/// parents against intermediate-directory swaps (P0-3 / ruling **1008**).
pub fn dir_identity_nofollow(path: &Path) -> Result<PathIdentity, String> {
    let meta = fs::symlink_metadata(path).map_err(|e| {
        format!("HZ_PRECONDITION_FAILED: mutation directory lstat failed: {e}")
    })?;
    if meta.file_type().is_symlink() {
        return Err(
            "HZ_PRECONDITION_FAILED: mutation directory refuses symlink (O_NOFOLLOW)".to_string(),
        );
    }
    if !meta.is_dir() {
        return Err(
            "HZ_PRECONDITION_FAILED: mutation directory requires an existing directory".to_string(),
        );
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(PathIdentity {
            device: meta.dev(),
            inode: meta.ino(),
        })
    }
    #[cfg(windows)]
    {
        windows_path_identity(path)
    }
    #[cfg(not(any(unix, windows)))]
    {
        Ok(PathIdentity {
            device: 0,
            inode: meta.len(),
        })
    }
}

pub fn assert_dir_identity_unchanged(path: &Path, expected: PathIdentity) -> Result<(), String> {
    let now = dir_identity_nofollow(path)?;
    if now != expected {
        return Err(
            "HZ_PRECONDITION_FAILED: mutation directory identity changed (alias swap between pin and rename)"
                .to_string(),
        );
    }
    Ok(())
}

/// Pin rename destination parent (always) and destination leaf when it already
/// exists as a regular file; refuse a destination symlink.
pub fn pin_rename_destination_endpoints(
    to_resolved: &Path,
) -> Result<(PathIdentity, Option<PathIdentity>), String> {
    let parent = to_resolved.parent().ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: fs.rename destination has no parent directory".to_string()
    })?;
    let parent_identity = dir_identity_nofollow(parent)?;
    let dest_leaf = match fs::symlink_metadata(to_resolved) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err(
                "HZ_PRECONDITION_FAILED: fs.rename destination refuses symlink (O_NOFOLLOW)"
                    .to_string(),
            );
        }
        Ok(meta) if meta.is_file() => Some(path_identity_nofollow(to_resolved)?),
        Ok(_) => {
            return Err(
                "HZ_PRECONDITION_FAILED: fs.rename destination must be absent or a regular file"
                    .to_string(),
            );
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: fs.rename destination lstat failed: {e}"
            ));
        }
    };
    Ok((parent_identity, dest_leaf))
}

pub fn assert_rename_destination_endpoints_unchanged(
    to_resolved: &Path,
    parent_identity: PathIdentity,
    dest_leaf: Option<PathIdentity>,
) -> Result<(), String> {
    let parent = to_resolved.parent().ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: fs.rename destination has no parent directory".to_string()
    })?;
    assert_dir_identity_unchanged(parent, parent_identity)?;
    if let Some(expected) = dest_leaf {
        assert_path_identity_unchanged(to_resolved, expected)?;
    } else if std::fs::symlink_metadata(to_resolved).is_ok() {
        // Absent-at-pin → present-before-commit is an alias race (including dangling symlinks).
        return Err(
            "HZ_PRECONDITION_FAILED: fs.rename destination appeared between pin and commit"
                .to_string(),
        );
    }
    Ok(())
}

/// Read UTF-8 file bytes without following a final-component symlink.
/// Closes the P0-3 alias window where `fs.edit` previously used `read_to_string`
/// (which follows leaf symlinks) before the atomic write. Also returns the
/// leaf `(dev,ino)` so the caller can recheck before commit (**999**).
pub fn read_utf8_file_nofollow_in_sandbox(
    sandbox_root: &Path,
    resolved: &Path,
) -> Result<(String, PathIdentity), String> {
    recheck_path_in_sandbox(sandbox_root, resolved, Some(resolved))?;
    let identity = path_identity_nofollow(resolved)?;
    #[cfg(unix)]
    {
        use std::io::Read;
        use std::os::unix::fs::OpenOptionsExt;
        let mut opts = fs::OpenOptions::new();
        opts.read(true);
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
        let mut file = opts.open(resolved).map_err(|e| {
            format!("HZ_PRECONDITION_FAILED: O_NOFOLLOW open failed: {e}")
        })?;
        verify_fd_contained_in_sandbox(&file, sandbox_root, resolved, Some(resolved))?;
        let mut buf = String::new();
        file.read_to_string(&mut buf).map_err(|e| {
            format!("HZ_PRECONDITION_FAILED: O_NOFOLLOW read failed: {e}")
        })?;
        Ok((buf, identity))
    }
    #[cfg(windows)]
    {
        use std::io::Read;
        let mut file = fs::OpenOptions::new().read(true).open(resolved).map_err(|e| {
            format!("HZ_PRECONDITION_FAILED: mutation path open failed: {e}")
        })?;
        verify_fd_contained_in_sandbox(&file, sandbox_root, resolved, Some(resolved))?;
        let mut buf = String::new();
        file.read_to_string(&mut buf).map_err(|e| {
            format!("HZ_PRECONDITION_FAILED: mutation path read failed: {e}")
        })?;
        Ok((buf, identity))
    }
    #[cfg(not(any(unix, windows)))]
    {
        let buf = fs::read_to_string(resolved).map_err(|e| {
            format!("HZ_PRECONDITION_FAILED: mutation path read failed: {e}")
        })?;
        Ok((buf, identity))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[cfg(unix)]
    use std::os::unix::fs::symlink;

    fn fresh_sandbox(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("hz-path-verify-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    #[cfg(unix)]
    fn path_identity_detects_inode_swap() {
        let sandbox = fresh_sandbox("ino");
        let path = sandbox.join("t.txt");
        let other = sandbox.join("other.txt");
        fs::write(&path, b"v1").unwrap();
        fs::write(&other, b"v2").unwrap();
        let id = path_identity_nofollow(&path).unwrap();
        let other_id = path_identity_nofollow(&other).unwrap();
        assert_ne!(id, other_id, "fixture files must be distinct inodes");
        assert_path_identity_unchanged(&path, id).unwrap();
        // Rename replaces the leaf with a different inode (unlink+create can
        // reuse inodes on tmpfs, so rename is the reliable swap).
        fs::rename(&other, &path).unwrap();
        let err = assert_path_identity_unchanged(&path, id).unwrap_err();
        assert!(err.contains("identity changed"), "{err}");
        let link = sandbox.join("link.txt");
        symlink(&path, &link).unwrap();
        assert!(path_identity_nofollow(&link).unwrap_err().contains("symlink"));
    }

    #[test]
    #[cfg(unix)]
    fn dir_identity_detects_parent_swap() {
        let sandbox = fresh_sandbox("dir-ino");
        let parent = sandbox.join("dest");
        let other = sandbox.join("other");
        fs::create_dir_all(&parent).unwrap();
        fs::create_dir_all(&other).unwrap();
        let id = dir_identity_nofollow(&parent).unwrap();
        let other_id = dir_identity_nofollow(&other).unwrap();
        assert_ne!(id, other_id, "fixture dirs must be distinct inodes");
        assert_dir_identity_unchanged(&parent, id).unwrap();
        // Replace the parent directory with a different inode (rename aside + rename in).
        fs::rename(&parent, sandbox.join("old-parent")).unwrap();
        fs::rename(&other, &parent).unwrap();
        let err = assert_dir_identity_unchanged(&parent, id).unwrap_err();
        assert!(err.contains("identity changed"), "{err}");
        let link = sandbox.join("link-dir");
        symlink(&parent, &link).unwrap();
        assert!(dir_identity_nofollow(&link).unwrap_err().contains("symlink"));
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(unix)]
    fn pin_rename_destination_refuses_symlink_leaf() {
        let sandbox = fresh_sandbox("rename-dst");
        let dest_dir = sandbox.join("d");
        fs::create_dir_all(&dest_dir).unwrap();
        let real = dest_dir.join("real.txt");
        fs::write(&real, b"x").unwrap();
        let link = dest_dir.join("link.txt");
        symlink(&real, &link).unwrap();
        let err = pin_rename_destination_endpoints(&link).unwrap_err();
        assert!(err.contains("symlink"), "{err}");
        let (parent_id, leaf) = pin_rename_destination_endpoints(&real).unwrap();
        assert!(leaf.is_some());
        assert_rename_destination_endpoints_unchanged(&real, parent_id, leaf).unwrap();
        let missing = dest_dir.join("missing.txt");
        let (parent_id2, leaf2) = pin_rename_destination_endpoints(&missing).unwrap();
        assert!(leaf2.is_none());
        assert_rename_destination_endpoints_unchanged(&missing, parent_id2, leaf2).unwrap();
        fs::write(&missing, b"race").unwrap();
        let err = assert_rename_destination_endpoints_unchanged(&missing, parent_id2, leaf2)
            .unwrap_err();
        assert!(err.contains("appeared"), "{err}");
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(unix)]
    fn recheck_refuses_resolution_move() {
        let sandbox = fresh_sandbox("move");
        let candidate = sandbox.join("a.txt");
        fs::write(&candidate, b"x").unwrap();
        let expected = guard::lexical_resolve(&candidate).unwrap();
        fs::remove_file(&candidate).unwrap();
        let outside = std::env::temp_dir().join(format!("hz-out-{}", std::process::id()));
        fs::create_dir_all(&outside).unwrap();
        let secret = outside.join("secret.txt");
        fs::write(&secret, b"secret").unwrap();
        symlink(&secret, &candidate).unwrap();
        let err = recheck_path_in_sandbox(&sandbox, &candidate, Some(&expected)).unwrap_err();
        assert!(
            err.contains("resolution moved") || err.contains("outside sandboxRoot"),
            "{err}"
        );
        let _ = fs::remove_dir_all(&sandbox);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn verify_fd_refuses_outside_workspace() {
        let sandbox = fresh_sandbox("fd");
        let outside = std::env::temp_dir().join(format!("hz-fd-out-{}", std::process::id()));
        fs::create_dir_all(&outside).unwrap();
        let secret = outside.join("secret.txt");
        fs::write(&secret, b"secret").unwrap();
        let file = fs::File::open(&secret).unwrap();
        let err = verify_fd_contained_in_sandbox(&file, &sandbox, &secret, None).unwrap_err();
        assert!(err.contains("outside sandboxRoot"), "{err}");
        let _ = fs::remove_dir_all(&sandbox);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn windows_verbatim_prefix_and_case_insensitive_containment() {
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\C:\Users\Dev\Repo\a.txt"),
            r"C:\Users\Dev\Repo\a.txt"
        );
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\UNC\server\share\Repo\a.txt"),
            r"\\server\share\Repo\a.txt"
        );
        assert_eq!(
            strip_windows_verbatim_prefix(r"C:\plain\path.txt"),
            r"C:\plain\path.txt"
        );

        let root = normalize_windows_compare_path(r"\\?\C:\Work\Sandbox\");
        let inside = normalize_windows_compare_path(r"\\?\c:\work\sandbox\Sub\File.txt");
        let sibling_prefix = normalize_windows_compare_path(r"\\?\C:\Work\Sandbox2\File.txt");
        assert!(windows_path_within_root(&root, &inside));
        assert!(windows_path_within_root(&root, &root));
        assert!(
            !windows_path_within_root(&root, &sibling_prefix),
            "sibling prefix must not match sandbox root"
        );
    }

    #[test]
    fn windows_reserved_dos_device_components_are_rejected() {
        for bad in [
            "CON",
            "con.txt",
            "sub/NUL",
            "sub/nul.json",
            "AUX .",
            "PRN:stream",
            "a/b/COM1",
            "a/b/com9.log",
            "LPT1",
            "lpt9.dat",
        ] {
            assert!(
                has_windows_reserved_device_component(Path::new(bad)),
                "expected reserved DOS device rejection for {bad}"
            );
        }
        for ok in [
            "config.json",
            "console.ts",
            "null.txt",
            "COM0",
            "COM10.txt",
            "LPT0",
            "src/aux_helper.rs",
        ] {
            assert!(
                !has_windows_reserved_device_component(Path::new(ok)),
                "expected safe path for {ok}"
            );
        }
        let sandbox = fresh_sandbox("dos-dev");
        let err = recheck_path_in_sandbox(&sandbox, &sandbox.join("CON.txt"), None).unwrap_err();
        assert!(err.contains("reserved Windows DOS device"), "{err}");
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(windows)]
    fn verify_fd_windows_uses_real_handle_not_spoofed_path() {
        let sandbox = fresh_sandbox("win-fd");
        let outside = std::env::temp_dir().join(format!("hz-win-fd-out-{}", std::process::id()));
        let _ = fs::remove_dir_all(&outside);
        fs::create_dir_all(&outside).unwrap();

        let inside_file_path = sandbox.join("inside.txt");
        fs::write(&inside_file_path, b"ok").unwrap();
        let inside_file = fs::File::open(&inside_file_path).unwrap();
        verify_fd_contained_in_sandbox(
            &inside_file,
            &sandbox,
            &inside_file_path,
            Some(&inside_file_path),
        )
        .expect("in-sandbox handle must verify");

        // Open a real handle OUTSIDE the sandbox, but pass a spoofed in-sandbox
        // `_opened_path`: handle-based verification must still reject it.
        let secret = outside.join("secret.txt");
        fs::write(&secret, b"secret").unwrap();
        let outside_file = fs::File::open(&secret).unwrap();
        let err =
            verify_fd_contained_in_sandbox(&outside_file, &sandbox, &inside_file_path, None)
                .unwrap_err();
        assert!(
            err.contains("outside sandboxRoot"),
            "Windows handle check must reject out-of-sandbox handle even with spoofed path: {err}"
        );

        // Passing a mismatched expected_resolved for an in-sandbox handle must fail.
        let other = sandbox.join("other.txt");
        fs::write(&other, b"other").unwrap();
        let swap_err = verify_fd_contained_in_sandbox(
            &inside_file,
            &sandbox,
            &inside_file_path,
            Some(&other),
        )
        .unwrap_err();
        assert!(
            swap_err.contains("symlink swap detected"),
            "mismatched expected path must be rejected: {swap_err}"
        );

        drop(inside_file);
        drop(outside_file);
        let _ = fs::remove_dir_all(&sandbox);
        let _ = fs::remove_dir_all(&outside);
    }
}
