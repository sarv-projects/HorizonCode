//! Temp-file + rename writes, contained deletes, and atomic renames scoped to a sandbox root
//! (EffectHost `fs.write` / `fs.edit` / `fs.delete` / `fs.rename`).
//!
//! Fails closed when the destination parent is outside `sandbox_root`, when a sibling
//! temp path would escape the root, or when `rename()` fails with `EXDEV` (cross-device
//! rename is not atomic). We intentionally do NOT pre-check `st_dev` before `rename()`:
//! on Linux overlayfs, a newly created upper-layer file can report a different `st_dev`
//! than its parent directory even though `rename()` succeeds atomically on the same mount.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use crate::guard;
use crate::jsonl_append;
use crate::sandbox_path_verify;

#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;

fn random_suffix() -> String {
    format!(
        "{:x}{:x}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    )
}

fn temp_path_beside(target: &Path) -> PathBuf {
    let parent = target.parent().unwrap_or_else(|| Path::new("."));
    let base = target
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    parent.join(format!(".{base}.hz-tmp-{suffix}", suffix = random_suffix()))
}

#[cfg(test)]
thread_local! {
    /// Test seam: runs after temp write/fsync and before the pre-rename leaf checks.
    static BEFORE_RENAME_HOOK: std::cell::RefCell<Option<Box<dyn FnOnce(&Path)>>> =
        std::cell::RefCell::new(None);
    /// Test seam: runs after delete leaf/parent pin and before final identity recheck.
    static BEFORE_UNLINK_HOOK: std::cell::RefCell<Option<Box<dyn FnOnce(&Path)>>> =
        std::cell::RefCell::new(None);
    /// Test seam: runs after rename source/dest pins and before final identity recheck.
    static BEFORE_FS_RENAME_HOOK: std::cell::RefCell<Option<Box<dyn FnOnce(&Path, &Path)>>> =
        std::cell::RefCell::new(None);
}

#[cfg(test)]
pub(crate) fn set_before_rename_hook_for_test(hook: impl FnOnce(&Path) + 'static) {
    BEFORE_RENAME_HOOK.with(|cell| {
        *cell.borrow_mut() = Some(Box::new(hook));
    });
}

#[cfg(test)]
pub(crate) fn set_before_unlink_hook_for_test(hook: impl FnOnce(&Path) + 'static) {
    BEFORE_UNLINK_HOOK.with(|cell| {
        *cell.borrow_mut() = Some(Box::new(hook));
    });
}

#[cfg(test)]
pub(crate) fn set_before_fs_rename_hook_for_test(hook: impl FnOnce(&Path, &Path) + 'static) {
    BEFORE_FS_RENAME_HOOK.with(|cell| {
        *cell.borrow_mut() = Some(Box::new(hook));
    });
}

fn is_cross_device_error(err: &std::io::Error) -> bool {
    #[cfg(unix)]
    {
        if err.raw_os_error() == Some(libc::EXDEV) {
            return true;
        }
    }
    #[cfg(windows)]
    {
        // ERROR_NOT_SAME_DEVICE (0x11 = 17)
        if err.raw_os_error() == Some(17) {
            return true;
        }
    }
    let _ = err;
    false
}

/// Replace `target` with `payload` using a sibling temp file + `rename` inside `sandbox_root`.
pub fn write_bytes_atomic_in_sandbox(
    sandbox_root: &Path,
    target: &Path,
    payload: &[u8],
) -> Result<(), String> {
    write_bytes_atomic_in_sandbox_with_pins(sandbox_root, target, payload, None, None)
}

/// Like [`write_bytes_atomic_in_sandbox`], with optional caller pins (Bun
/// `writeAtomic` **1056**/**1061** parity). When `expected_leaf` / `expected_parent`
/// are supplied, the leaf/parent at writer entry must still match those
/// identities (extending the pin window back to the caller's earlier observation).
pub fn write_bytes_atomic_in_sandbox_with_pins(
    sandbox_root: &Path,
    target: &Path,
    payload: &[u8],
    expected_leaf: Option<sandbox_path_verify::PathIdentity>,
    expected_parent: Option<sandbox_path_verify::PathIdentity>,
) -> Result<(), String> {
    // P0-3/1051 parity: refuse a symlink leaf at the caller's path *before*
    // `lexical_resolve` follows it (otherwise an in-sandbox symlink quietly
    // rewrites the real target). Containment for out-of-sandbox link targets
    // still fails closed via the recheck below.
    match fs::symlink_metadata(target) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err(
                "HZ_PRECONDITION_FAILED: atomic write refuses symlink target (O_NOFOLLOW)"
                    .to_string(),
            );
        }
        Ok(_) | Err(_) => {}
    }
    let target = sandbox_path_verify::recheck_path_in_sandbox(sandbox_root, target, None)?;
    let parent = target.parent().ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: atomic write target has no parent directory".to_string()
    })?;
    sandbox_path_verify::recheck_path_in_sandbox(sandbox_root, parent, None)?;
    if let Some(parent_resolved) = guard::lexical_resolve(parent) {
        if !guard::path_contained_in(sandbox_root, &parent_resolved) {
            return Err(
                "HZ_PRECONDITION_FAILED: atomic write parent must resolve inside sandboxRoot"
                    .to_string(),
            );
        }
    }
    fs::create_dir_all(parent).map_err(|e| {
        format!("HZ_PRECONDITION_FAILED: effect.execute write failed creating parent: {e}")
    })?;
    // P0-3/1024: pin parent directory identity across temp write → rename.
    let mut parent_identity = sandbox_path_verify::dir_identity_nofollow(parent)?;
    // P0-3/1065: caller-pinned parent must still match at writer entry.
    if let Some(expected) = expected_parent {
        if parent_identity != expected {
            return Err(
                "HZ_PRECONDITION_FAILED: atomic write refused: parent identity changed before write"
                    .to_string(),
            );
        }
        parent_identity = expected;
    }
    // P0-3/1063: remember create vs overwrite so a raced leaf cannot be clobbered
    // by rename (Bun writeAtomic **1060** parity).
    // P0-3/1064: when overwriting, pin leaf `(dev,ino)` across temp→rename
    // (Bun writeAtomic **1050** parity inside the atomic writer).
    let (create_path, overwrite_identity) = match fs::symlink_metadata(&target) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err(
                "HZ_PRECONDITION_FAILED: atomic write refuses symlink target (O_NOFOLLOW)"
                    .to_string(),
            );
        }
        Ok(_) => (
            false,
            Some(sandbox_path_verify::path_identity_nofollow(&target)?),
        ),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (true, None),
        Err(e) => {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: atomic write target lstat failed: {e}"
            ));
        }
    };
    // P0-3/1065: caller-pinned overwrite leaf must still match at writer entry
    // (Bun writeAtomic **1056** parity).
    let overwrite_identity = if let Some(expected) = expected_leaf {
        if create_path {
            return Err(
                "HZ_PRECONDITION_FAILED: atomic write refused: overwrite target disappeared before write"
                    .to_string(),
            );
        }
        if overwrite_identity != Some(expected) {
            return Err(
                "HZ_PRECONDITION_FAILED: atomic write refused: leaf identity changed before write"
                    .to_string(),
            );
        }
        Some(expected)
    } else {
        overwrite_identity
    };

    let tmp = temp_path_beside(&target);
    sandbox_path_verify::recheck_path_in_sandbox(sandbox_root, &tmp, None)?;

    {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            opts.custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
        }
        let file = opts.open(&tmp).map_err(|e| {
            format!("HZ_PRECONDITION_FAILED: atomic write could not create temp file: {e}")
        })?;
        if let Err(e) =
            sandbox_path_verify::verify_fd_contained_in_sandbox(&file, sandbox_root, &tmp, Some(&tmp))
        {
            drop(file);
            let _ = fs::remove_file(&tmp);
            return Err(e);
        }
        let mut file = file;
        file.write_all(payload).map_err(|e| {
            let _ = fs::remove_file(&tmp);
            format!("HZ_PRECONDITION_FAILED: atomic write temp write failed: {e}")
        })?;
        file.flush().map_err(|e| {
            let _ = fs::remove_file(&tmp);
            format!("HZ_PRECONDITION_FAILED: atomic write temp flush failed: {e}")
        })?;
        file.sync_data().map_err(|e| {
            let _ = fs::remove_file(&tmp);
            format!("HZ_PRECONDITION_FAILED: atomic write temp fsync failed: {e}")
        })?;
        #[cfg(windows)]
        {
            if let Err(e) = sandbox_path_verify::verify_fd_contained_in_sandbox(
                &file,
                sandbox_root,
                &tmp,
                Some(&tmp),
            ) {
                drop(file);
                let _ = fs::remove_file(&tmp);
                return Err(e);
            }
        }
    }

    sandbox_path_verify::recheck_path_in_sandbox(sandbox_root, &target, Some(&target))?;
    sandbox_path_verify::assert_dir_identity_unchanged(parent, parent_identity).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        e
    })?;
    #[cfg(test)]
    {
        BEFORE_RENAME_HOOK.with(|cell| {
            if let Some(hook) = cell.borrow_mut().take() {
                hook(&target);
            }
        });
    }
    // P0-3/1023: refuse replacing a symlink leaf (rename would otherwise follow/replace oddly).
    // P0-3/1063: create path refuses any raced leaf (regular/dir/symlink).
    // P0-3/1064: overwrite leaf identity must still match the entry pin.
    match fs::symlink_metadata(&target) {
        Ok(meta) if meta.file_type().is_symlink() => {
            let _ = fs::remove_file(&tmp);
            return Err(
                "HZ_PRECONDITION_FAILED: atomic write refuses symlink target (O_NOFOLLOW)"
                    .to_string(),
            );
        }
        Ok(_) if create_path => {
            let _ = fs::remove_file(&tmp);
            return Err(
                "HZ_PRECONDITION_FAILED: atomic write refused: create path will not clobber a raced leaf"
                    .to_string(),
            );
        }
        Ok(_) => {
            if let Some(identity) = overwrite_identity {
                if let Err(e) =
                    sandbox_path_verify::assert_path_identity_unchanged(&target, identity)
                {
                    let _ = fs::remove_file(&tmp);
                    return Err(e);
                }
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if !create_path {
                let _ = fs::remove_file(&tmp);
                return Err(
                    "HZ_PRECONDITION_FAILED: atomic write refused: overwrite target disappeared before rename"
                        .to_string(),
                );
            }
        }
        Err(e) => {
            let _ = fs::remove_file(&tmp);
            return Err(format!(
                "HZ_PRECONDITION_FAILED: atomic write pre-rename lstat failed: {e}"
            ));
        }
    }

    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_READ_ATTRIBUTES,
        };

        // Verify the opened parent directory handle stays inside sandbox_root
        // immediately before rename.
        let parent_handle = OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(parent)
            .map_err(|e| {
                let _ = fs::remove_file(&tmp);
                format!("HZ_PRECONDITION_FAILED: atomic write parent handle open failed: {e}")
            })?;
        if let Err(e) = sandbox_path_verify::verify_fd_contained_in_sandbox(
            &parent_handle,
            sandbox_root,
            parent,
            Some(parent),
        ) {
            drop(parent_handle);
            let _ = fs::remove_file(&tmp);
            return Err(e);
        }
        drop(parent_handle);

        // On overwrite, verify the opened target handle itself resolves inside
        // sandbox_root (and matches `target`) before dropping and renaming.
        if !create_path {
            let target_handle = OpenOptions::new()
                .access_mode(FILE_READ_ATTRIBUTES)
                .open(&target)
                .map_err(|e| {
                    let _ = fs::remove_file(&tmp);
                    format!("HZ_PRECONDITION_FAILED: atomic write target handle open failed: {e}")
                })?;
            if let Err(e) = sandbox_path_verify::verify_fd_contained_in_sandbox(
                &target_handle,
                sandbox_root,
                &target,
                Some(&target),
            ) {
                drop(target_handle);
                let _ = fs::remove_file(&tmp);
                return Err(e);
            }
            drop(target_handle);
        }
    }

    fs::rename(&tmp, &target).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        if is_cross_device_error(&e) {
            format!(
                "HZ_PRECONDITION_FAILED: atomic write refused: cross-device rename (EXDEV): {e}"
            )
        } else {
            format!("HZ_PRECONDITION_FAILED: atomic write rename failed: {e}")
        }
    })?;
    jsonl_append::sync_jsonl_parent_dir_best_effort(&target);
    Ok(())
}

/// Remove `target` when it resolves inside `sandbox_root` (existing file only).
#[allow(dead_code)]
pub fn delete_file_in_sandbox(sandbox_root: &Path, target: &Path) -> Result<(), String> {
    delete_file_in_sandbox_with_pins(sandbox_root, target, None, None)
}

/// Like [`delete_file_in_sandbox`], with optional caller pins (Bun/apply_patch
/// **1052**/**1056** spirit). When supplied, leaf/parent at delete entry must
/// still match; leaf `(dev,ino)` is also rechecked immediately before unlink.
pub fn delete_file_in_sandbox_with_pins(
    sandbox_root: &Path,
    target: &Path,
    expected_leaf: Option<sandbox_path_verify::PathIdentity>,
    expected_parent: Option<sandbox_path_verify::PathIdentity>,
) -> Result<(), String> {
    if !guard::path_contained_in(sandbox_root, target) {
        return Err(
            "HZ_PRECONDITION_FAILED: fs.delete target must resolve inside sandboxRoot".to_string(),
        );
    }
    // P0-3/1026/1028: pin parent early; recheck after leaf symlink/file checks.
    let parent = target.parent().ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: fs.delete target has no parent directory".to_string()
    })?;
    if !guard::path_contained_in(sandbox_root, parent) {
        return Err(
            "HZ_PRECONDITION_FAILED: fs.delete parent must resolve inside sandboxRoot".to_string(),
        );
    }
    let mut parent_identity = sandbox_path_verify::dir_identity_nofollow(parent)?;
    // P0-3/1066: caller-pinned parent must still match at delete entry.
    if let Some(expected) = expected_parent {
        if parent_identity != expected {
            return Err(
                "HZ_PRECONDITION_FAILED: fs.delete refused: parent identity changed before delete"
                    .to_string(),
            );
        }
        parent_identity = expected;
    }
    // P0-3/1021: refuse symlink leaves (Path::is_file follows); require a regular file.
    let meta = fs::symlink_metadata(target).map_err(|e| {
        format!("HZ_PRECONDITION_FAILED: effect.execute fs.delete lstat failed: {e}")
    })?;
    if meta.file_type().is_symlink() {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute fs.delete refuses symlink (O_NOFOLLOW)"
                .to_string(),
        );
    }
    if !meta.is_file() {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute fs.delete requires an existing file"
                .to_string(),
        );
    }
    // P0-3/1066: pin leaf `(dev,ino)` inside the deleter (effect_host **1020** parity)
    // and honor caller expected_leaf.
    let leaf_identity = sandbox_path_verify::path_identity_nofollow(target)?;
    if let Some(expected) = expected_leaf {
        if leaf_identity != expected {
            return Err(
                "HZ_PRECONDITION_FAILED: fs.delete refused: leaf identity changed before delete"
                    .to_string(),
            );
        }
    }
    #[cfg(test)]
    {
        // P0-3/1071: race seam between pin and pre-unlink recheck.
        BEFORE_UNLINK_HOOK.with(|cell| {
            if let Some(hook) = cell.borrow_mut().take() {
                hook(target);
            }
        });
    }
    sandbox_path_verify::assert_dir_identity_unchanged(parent, parent_identity)?;
    sandbox_path_verify::assert_path_identity_unchanged(target, leaf_identity)?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_READ_ATTRIBUTES,
        };

        let parent_handle = OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(parent)
            .map_err(|e| {
                format!("HZ_PRECONDITION_FAILED: fs.delete parent handle open failed: {e}")
            })?;
        sandbox_path_verify::verify_fd_contained_in_sandbox(
            &parent_handle,
            sandbox_root,
            parent,
            Some(parent),
        )?;
        drop(parent_handle);

        let target_handle = OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .open(target)
            .map_err(|e| {
                format!("HZ_PRECONDITION_FAILED: fs.delete target handle open failed: {e}")
            })?;
        sandbox_path_verify::verify_fd_contained_in_sandbox(
            &target_handle,
            sandbox_root,
            target,
            Some(target),
        )?;
        drop(target_handle);
    }
    fs::remove_file(target)
        .map_err(|e| format!("HZ_PRECONDITION_FAILED: effect.execute fs.delete failed: {e}"))?;
    jsonl_append::sync_jsonl_parent_dir_best_effort(target);
    Ok(())
}

/// Atomically rename `from` → `to` when both resolve inside `sandbox_root` (existing file only).
pub fn rename_file_in_sandbox(sandbox_root: &Path, from: &Path, to: &Path) -> Result<(), String> {
    rename_file_in_sandbox_with_pins(sandbox_root, from, to, None, None, None)
}

/// Like [`rename_file_in_sandbox`], with optional caller pins (**1006**/**1008**/**1065**
/// spirit). Source leaf and destination parent/leaf must still match at rename
/// entry; identities are rechecked immediately before `rename`.
pub fn rename_file_in_sandbox_with_pins(
    sandbox_root: &Path,
    from: &Path,
    to: &Path,
    expected_source: Option<sandbox_path_verify::PathIdentity>,
    expected_dest_parent: Option<sandbox_path_verify::PathIdentity>,
    expected_dest_leaf: Option<sandbox_path_verify::PathIdentity>,
) -> Result<(), String> {
    if !guard::path_contained_in(sandbox_root, from) {
        return Err(
            "HZ_PRECONDITION_FAILED: fs.rename source must resolve inside sandboxRoot".to_string(),
        );
    }
    if !guard::path_contained_in(sandbox_root, to) {
        return Err(
            "HZ_PRECONDITION_FAILED: fs.rename destination must resolve inside sandboxRoot"
                .to_string(),
        );
    }
    let parent = to.parent().ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: fs.rename destination has no parent directory".to_string()
    })?;
    if !guard::path_contained_in(sandbox_root, parent) {
        return Err(
            "HZ_PRECONDITION_FAILED: fs.rename destination parent must resolve inside sandboxRoot"
                .to_string(),
        );
    }
    if let Some(parent_resolved) = guard::lexical_resolve(parent) {
        if !guard::path_contained_in(sandbox_root, &parent_resolved) {
            return Err(
                "HZ_PRECONDITION_FAILED: fs.rename destination parent must resolve inside sandboxRoot"
                    .to_string(),
            );
        }
    }
    // P0-3/1022: refuse symlink leaves (Path::is_file follows).
    let from_meta = fs::symlink_metadata(from).map_err(|e| {
        format!("HZ_PRECONDITION_FAILED: effect.execute fs.rename source lstat failed: {e}")
    })?;
    if from_meta.file_type().is_symlink() {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute fs.rename refuses symlink source (O_NOFOLLOW)"
                .to_string(),
        );
    }
    if !from_meta.is_file() {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.execute fs.rename requires an existing source file"
                .to_string(),
        );
    }
    // P0-3/1067: pin source leaf inside the renamer; honor caller expected_source.
    let source_identity = sandbox_path_verify::path_identity_nofollow(from)?;
    if let Some(expected) = expected_source {
        if source_identity != expected {
            return Err(
                "HZ_PRECONDITION_FAILED: fs.rename refused: source identity changed before rename"
                    .to_string(),
            );
        }
    }
    // P0-3/1025/1008/1067: pin destination parent (+ existing leaf); honor caller pins.
    let (mut dest_parent_identity, mut dest_leaf_identity) =
        sandbox_path_verify::pin_rename_destination_endpoints(to)?;
    if let Some(expected) = expected_dest_parent {
        if dest_parent_identity != expected {
            return Err(
                "HZ_PRECONDITION_FAILED: fs.rename refused: destination parent identity changed before rename"
                    .to_string(),
            );
        }
        dest_parent_identity = expected;
    }
    if let Some(expected) = expected_dest_leaf {
        match dest_leaf_identity {
            Some(actual) if actual == expected => {}
            Some(_) => {
                return Err(
                    "HZ_PRECONDITION_FAILED: fs.rename refused: destination leaf identity changed before rename"
                        .to_string(),
                );
            }
            None => {
                return Err(
                    "HZ_PRECONDITION_FAILED: fs.rename refused: destination leaf disappeared before rename"
                        .to_string(),
                );
            }
        }
        dest_leaf_identity = Some(expected);
    }
    #[cfg(test)]
    {
        // P0-3/1071: race seam between pin and pre-rename recheck.
        BEFORE_FS_RENAME_HOOK.with(|cell| {
            if let Some(hook) = cell.borrow_mut().take() {
                hook(from, to);
            }
        });
    }
    sandbox_path_verify::assert_path_identity_unchanged(from, source_identity)?;
    sandbox_path_verify::assert_rename_destination_endpoints_unchanged(
        to,
        dest_parent_identity,
        dest_leaf_identity,
    )?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_READ_ATTRIBUTES,
        };

        let from_handle = OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .open(from)
            .map_err(|e| {
                format!("HZ_PRECONDITION_FAILED: fs.rename source handle open failed: {e}")
            })?;
        sandbox_path_verify::verify_fd_contained_in_sandbox(
            &from_handle,
            sandbox_root,
            from,
            Some(from),
        )?;
        drop(from_handle);

        let dest_parent_handle = OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(parent)
            .map_err(|e| {
                format!("HZ_PRECONDITION_FAILED: fs.rename destination parent handle open failed: {e}")
            })?;
        sandbox_path_verify::verify_fd_contained_in_sandbox(
            &dest_parent_handle,
            sandbox_root,
            parent,
            Some(parent),
        )?;
        drop(dest_parent_handle);

        if dest_leaf_identity.is_some() {
            let dest_handle = OpenOptions::new()
                .access_mode(FILE_READ_ATTRIBUTES)
                .open(to)
                .map_err(|e| {
                    format!("HZ_PRECONDITION_FAILED: fs.rename destination handle open failed: {e}")
                })?;
            sandbox_path_verify::verify_fd_contained_in_sandbox(
                &dest_handle,
                sandbox_root,
                to,
                Some(to),
            )?;
            drop(dest_handle);
        }
    }
    fs::rename(from, to).map_err(|e| {
        if is_cross_device_error(&e) {
            format!("HZ_PRECONDITION_FAILED: fs.rename refused: cross-device rename (EXDEV): {e}")
        } else {
            format!("HZ_PRECONDITION_FAILED: effect.execute fs.rename failed: {e}")
        }
    })?;
    jsonl_append::sync_jsonl_parent_dir_best_effort(to);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn fresh_sandbox(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("hz-atomic-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn atomic_write_then_read_matches() {
        let sandbox = fresh_sandbox("ok");
        let target = sandbox.join("nested/out.txt");
        write_bytes_atomic_in_sandbox(&sandbox, &target, b"atomic-bytes").unwrap();
        let on_disk = fs::read(&target).unwrap();
        assert_eq!(on_disk, b"atomic-bytes");
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(unix)]
    fn atomic_write_refuses_symlink_target() {
        let sandbox = fresh_sandbox("write-sym");
        let real = sandbox.join("real.txt");
        fs::write(&real, b"keep").unwrap();
        let link = sandbox.join("link.txt");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let err = write_bytes_atomic_in_sandbox(&sandbox, &link, b"new").unwrap_err();
        assert!(err.contains("symlink"), "{err}");
        assert_eq!(fs::read(&real).unwrap(), b"keep");
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn atomic_write_create_path_refuses_raced_regular_leaf() {
        let sandbox = fresh_sandbox("create-race");
        let target = sandbox.join("fresh.txt");
        let plant = target.clone();
        set_before_rename_hook_for_test(move |_t| {
            fs::write(&plant, b"raced").unwrap();
        });
        let err = write_bytes_atomic_in_sandbox(&sandbox, &target, b"new").unwrap_err();
        assert!(
            err.contains("create path will not clobber a raced leaf"),
            "{err}"
        );
        assert_eq!(fs::read(&target).unwrap(), b"raced");
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn atomic_write_overwrite_still_succeeds_when_leaf_present_at_start() {
        let sandbox = fresh_sandbox("overwrite-ok");
        let target = sandbox.join("f.txt");
        fs::write(&target, b"old").unwrap();
        write_bytes_atomic_in_sandbox(&sandbox, &target, b"new").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new");
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn atomic_write_overwrite_refuses_identity_swap_before_rename() {
        let sandbox = fresh_sandbox("overwrite-swap");
        let target = sandbox.join("f.txt");
        fs::write(&target, b"old").unwrap();
        // Pre-create the replacement while the original leaf still exists so the
        // rename cannot recycle the same inode (Linux often reuses after unlink).
        let alt = sandbox.join("alt.txt");
        fs::write(&alt, b"swapped").unwrap();
        let plant = target.clone();
        set_before_rename_hook_for_test(move |_t| {
            let _ = fs::remove_file(&plant);
            fs::rename(&alt, &plant).unwrap();
        });
        let err = write_bytes_atomic_in_sandbox(&sandbox, &target, b"new").unwrap_err();
        assert!(
            err.contains("identity") || err.contains("changed") || err.contains("disappeared"),
            "{err}"
        );
        assert_eq!(fs::read(&target).unwrap(), b"swapped");
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn atomic_write_caller_expected_leaf_refuses_mismatch() {
        let sandbox = fresh_sandbox("expected-leaf-mismatch");
        let target = sandbox.join("f.txt");
        fs::write(&target, b"old").unwrap();
        let actual = sandbox_path_verify::path_identity_nofollow(&target).unwrap();
        let bogus = sandbox_path_verify::PathIdentity {
            device: actual.device,
            inode: actual.inode.wrapping_add(1),
        };
        let err = write_bytes_atomic_in_sandbox_with_pins(
            &sandbox,
            &target,
            b"new",
            Some(bogus),
            None,
        )
        .unwrap_err();
        assert!(
            err.contains("leaf identity changed before write"),
            "{err}"
        );
        assert_eq!(fs::read(&target).unwrap(), b"old");
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn atomic_write_caller_expected_leaf_and_parent_succeed() {
        let sandbox = fresh_sandbox("expected-pins-ok");
        let target = sandbox.join("f.txt");
        fs::write(&target, b"old").unwrap();
        let leaf = sandbox_path_verify::path_identity_nofollow(&target).unwrap();
        let parent = sandbox_path_verify::dir_identity_nofollow(sandbox.as_path()).unwrap();
        write_bytes_atomic_in_sandbox_with_pins(
            &sandbox,
            &target,
            b"new",
            Some(leaf),
            Some(parent),
        )
        .unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new");
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn atomic_write_caller_expected_parent_refuses_mismatch() {
        let sandbox = fresh_sandbox("expected-parent-mismatch");
        let target = sandbox.join("f.txt");
        fs::write(&target, b"old").unwrap();
        let actual = sandbox_path_verify::dir_identity_nofollow(sandbox.as_path()).unwrap();
        let bogus = sandbox_path_verify::PathIdentity {
            device: actual.device,
            inode: actual.inode.wrapping_add(1),
        };
        let err = write_bytes_atomic_in_sandbox_with_pins(
            &sandbox,
            &target,
            b"new",
            None,
            Some(bogus),
        )
        .unwrap_err();
        assert!(
            err.contains("parent identity changed before write"),
            "{err}"
        );
        assert_eq!(fs::read(&target).unwrap(), b"old");
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn atomic_write_refuses_escape_via_temp() {
        let sandbox = fresh_sandbox("esc");
        let outside = std::env::temp_dir().join(format!("hz-atomic-out-{}", std::process::id()));
        let target = sandbox.join("in.txt");
        fs::write(&target, b"x").unwrap();
        // Craft a fake target path outside root that still passes initial resolve — use parent escape.
        let evil = sandbox.join("../hz-atomic-evil-target.txt");
        let err = write_bytes_atomic_in_sandbox(&sandbox, &evil, b"y").unwrap_err();
        assert!(err.contains("sandboxRoot"), "{err}");
        let _ = fs::remove_dir_all(&sandbox);
        let _ = fs::remove_file(outside);
    }

    #[test]
    fn leaves_no_temp_after_success() {
        let sandbox = fresh_sandbox("clean");
        let target = sandbox.join("a.bin");
        write_bytes_atomic_in_sandbox(&sandbox, &target, b"z").unwrap();
        let entries: Vec<_> = fs::read_dir(&sandbox)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec!["a.bin".to_string()]);
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn delete_file_in_sandbox_removes_file() {
        let sandbox = fresh_sandbox("del");
        let target = sandbox.join("gone.txt");
        fs::write(&target, b"x").unwrap();
        delete_file_in_sandbox(&sandbox, &target).unwrap();
        assert!(!target.exists());
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn delete_file_caller_expected_leaf_refuses_mismatch() {
        let sandbox = fresh_sandbox("del-leaf-mismatch");
        let target = sandbox.join("gone.txt");
        fs::write(&target, b"x").unwrap();
        let actual = sandbox_path_verify::path_identity_nofollow(&target).unwrap();
        let bogus = sandbox_path_verify::PathIdentity {
            device: actual.device,
            inode: actual.inode.wrapping_add(1),
        };
        let err =
            delete_file_in_sandbox_with_pins(&sandbox, &target, Some(bogus), None).unwrap_err();
        assert!(
            err.contains("leaf identity changed before delete"),
            "{err}"
        );
        assert_eq!(fs::read(&target).unwrap(), b"x");
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn delete_file_caller_expected_pins_succeed() {
        let sandbox = fresh_sandbox("del-pins-ok");
        let target = sandbox.join("gone.txt");
        fs::write(&target, b"x").unwrap();
        let leaf = sandbox_path_verify::path_identity_nofollow(&target).unwrap();
        let parent = sandbox_path_verify::dir_identity_nofollow(sandbox.as_path()).unwrap();
        delete_file_in_sandbox_with_pins(&sandbox, &target, Some(leaf), Some(parent)).unwrap();
        assert!(!target.exists());
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn delete_file_refuses_leaf_identity_swap_before_unlink() {
        let sandbox = fresh_sandbox("del-swap");
        let target = sandbox.join("gone.txt");
        fs::write(&target, b"old").unwrap();
        let alt = sandbox.join("alt.txt");
        fs::write(&alt, b"swapped").unwrap();
        let plant = target.clone();
        set_before_unlink_hook_for_test(move |_t| {
            let _ = fs::remove_file(&plant);
            fs::rename(&alt, &plant).unwrap();
        });
        let err = delete_file_in_sandbox(&sandbox, &target).unwrap_err();
        assert!(
            err.contains("identity") || err.contains("changed"),
            "{err}"
        );
        assert_eq!(fs::read(&target).unwrap(), b"swapped");
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(unix)]
    fn delete_file_in_sandbox_refuses_symlink() {
        let sandbox = fresh_sandbox("del-sym");
        let real = sandbox.join("real.txt");
        fs::write(&real, b"keep").unwrap();
        let link = sandbox.join("link.txt");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let err = delete_file_in_sandbox(&sandbox, &link).unwrap_err();
        assert!(err.contains("symlink"), "{err}");
        assert_eq!(fs::read(&real).unwrap(), b"keep");
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn rename_file_in_sandbox_moves_within_root() {
        let sandbox = fresh_sandbox("ren");
        let from = sandbox.join("a.txt");
        let to = sandbox.join("nested").join("b.txt");
        fs::create_dir_all(sandbox.join("nested")).unwrap();
        fs::write(&from, b"payload").unwrap();
        rename_file_in_sandbox(&sandbox, &from, &to).unwrap();
        assert!(!from.exists());
        assert_eq!(fs::read(&to).unwrap(), b"payload");
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn rename_file_caller_expected_source_refuses_mismatch() {
        let sandbox = fresh_sandbox("ren-src-mismatch");
        let from = sandbox.join("a.txt");
        let to = sandbox.join("b.txt");
        fs::write(&from, b"payload").unwrap();
        let actual = sandbox_path_verify::path_identity_nofollow(&from).unwrap();
        let bogus = sandbox_path_verify::PathIdentity {
            device: actual.device,
            inode: actual.inode.wrapping_add(1),
        };
        let err = rename_file_in_sandbox_with_pins(
            &sandbox,
            &from,
            &to,
            Some(bogus),
            None,
            None,
        )
        .unwrap_err();
        assert!(
            err.contains("source identity changed before rename"),
            "{err}"
        );
        assert_eq!(fs::read(&from).unwrap(), b"payload");
        assert!(!to.exists());
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn rename_file_caller_expected_pins_succeed() {
        let sandbox = fresh_sandbox("ren-pins-ok");
        let from = sandbox.join("a.txt");
        let to = sandbox.join("b.txt");
        fs::write(&from, b"payload").unwrap();
        let source = sandbox_path_verify::path_identity_nofollow(&from).unwrap();
        let parent = sandbox_path_verify::dir_identity_nofollow(sandbox.as_path()).unwrap();
        rename_file_in_sandbox_with_pins(
            &sandbox,
            &from,
            &to,
            Some(source),
            Some(parent),
            None,
        )
        .unwrap();
        assert!(!from.exists());
        assert_eq!(fs::read(&to).unwrap(), b"payload");
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn rename_file_refuses_source_identity_swap_before_rename() {
        let sandbox = fresh_sandbox("ren-src-swap");
        let from = sandbox.join("a.txt");
        let to = sandbox.join("b.txt");
        fs::write(&from, b"payload").unwrap();
        let alt = sandbox.join("alt.txt");
        fs::write(&alt, b"swapped").unwrap();
        set_before_fs_rename_hook_for_test(move |src, _dst| {
            let _ = fs::remove_file(src);
            fs::rename(&alt, src).unwrap();
        });
        let err = rename_file_in_sandbox(&sandbox, &from, &to).unwrap_err();
        assert!(
            err.contains("identity") || err.contains("changed"),
            "{err}"
        );
        assert_eq!(fs::read(&from).unwrap(), b"swapped");
        assert!(!to.exists());
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn rename_file_refuses_dest_appeared_between_pin_and_commit() {
        let sandbox = fresh_sandbox("ren-dest-appear");
        let from = sandbox.join("a.txt");
        let to = sandbox.join("b.txt");
        fs::write(&from, b"payload").unwrap();
        set_before_fs_rename_hook_for_test(move |_src, dst| {
            fs::write(dst, b"raced").unwrap();
        });
        let err = rename_file_in_sandbox(&sandbox, &from, &to).unwrap_err();
        assert!(
            err.contains("appeared") || err.contains("identity") || err.contains("changed"),
            "{err}"
        );
        assert_eq!(fs::read(&from).unwrap(), b"payload");
        assert_eq!(fs::read(&to).unwrap(), b"raced");
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(unix)]
    fn rename_file_in_sandbox_refuses_symlink_source() {
        let sandbox = fresh_sandbox("ren-sym");
        let real = sandbox.join("real.txt");
        fs::write(&real, b"keep").unwrap();
        let link = sandbox.join("link.txt");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let to = sandbox.join("out.txt");
        let err = rename_file_in_sandbox(&sandbox, &link, &to).unwrap_err();
        assert!(err.contains("symlink"), "{err}");
        assert_eq!(fs::read(&real).unwrap(), b"keep");
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn rename_file_in_sandbox_refuses_escape() {
        let sandbox = fresh_sandbox("ren-esc");
        let from = sandbox.join("in.txt");
        fs::write(&from, b"x").unwrap();
        let evil = sandbox.join("../hz-rename-evil.txt");
        let err = rename_file_in_sandbox(&sandbox, &from, &evil).unwrap_err();
        assert!(err.contains("sandboxRoot"), "{err}");
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(unix)]
    fn atomic_write_refuses_symlink_swap_before_effect() {
        use std::os::unix::fs::symlink;

        let sandbox = fresh_sandbox("symlink-swap");
        let candidate = sandbox.join("target.txt");
        fs::write(&candidate, b"good").unwrap();
        fs::remove_file(&candidate).unwrap();
        let outside = std::env::temp_dir().join(format!("hz-swap-out-{}", std::process::id()));
        let _ = fs::remove_dir_all(&outside);
        fs::create_dir_all(&outside).unwrap();
        let secret = outside.join("secret.txt");
        fs::write(&secret, b"secret").unwrap();
        symlink(&secret, &candidate).unwrap();
        let err = write_bytes_atomic_in_sandbox(&sandbox, &candidate, b"pwned").unwrap_err();
        assert!(
            err.contains("symlink")
                || err.contains("resolution moved")
                || err.contains("outside sandboxRoot"),
            "{err}"
        );
        assert_eq!(fs::read(&secret).unwrap(), b"secret");
        let _ = fs::remove_dir_all(&sandbox);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn atomic_write_overwrites_existing_file_without_stdev_precheck() {
        let sandbox = fresh_sandbox("overwrite");
        let target = sandbox.join("existing.txt");
        fs::write(&target, b"v1").unwrap();
        write_bytes_atomic_in_sandbox(&sandbox, &target, b"v2-updated").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"v2-updated");
        let entries: Vec<_> = fs::read_dir(&sandbox)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec!["existing.txt".to_string()]);
        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    #[cfg(unix)]
    fn exdev_is_the_only_cross_device_signal() {
        let exdev = std::io::Error::from_raw_os_error(libc::EXDEV);
        let enoent = std::io::Error::from_raw_os_error(libc::ENOENT);
        let eacces = std::io::Error::from_raw_os_error(libc::EACCES);
        assert!(is_cross_device_error(&exdev));
        assert!(!is_cross_device_error(&enoent));
        assert!(!is_cross_device_error(&eacces));
    }
}
