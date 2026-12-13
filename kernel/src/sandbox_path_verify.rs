//! H-31 reduced file-tool TOCTOU: re-resolve mutation paths and verify opened
//! fds stay inside `sandboxRoot` before bytes land. Does not close full H-31
//! (ambient races, rename window, universal EffectHost remain OPEN).

use std::fs::{self, File};
use std::path::{Path, PathBuf};

use crate::guard;

/// Lexical re-resolve + `path_contained_in` immediately before an effect.
pub fn recheck_path_in_sandbox(
    sandbox_root: &Path,
    candidate: &Path,
    expected_resolved: Option<&Path>,
) -> Result<PathBuf, String> {
    if !guard::path_contained_in(sandbox_root, candidate) {
        return Err("HZ_PRECONDITION_FAILED: mutation path outside sandboxRoot".to_string());
    }
    let resolved = guard::lexical_resolve(candidate).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: mutation path could not be re-resolved".to_string()
    })?;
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

#[cfg(not(unix))]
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
    } else if to_resolved.exists() {
        // Absent-at-pin → present-before-commit is an alias race.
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
    #[cfg(not(unix))]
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
}
