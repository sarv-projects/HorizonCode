//! Kernel-owned, cross-process admission and durable UNKNOWN fence for the
//! supported `effect.execute` mutation classes (P0 R170 precursor).
//!
//! Unlike the Bun reconcile-latches.jsonl precursor, the OwnerLog is written
//! inside the kernel and every participating Rust process takes the SAME OS
//! file lock for prepare -> execute -> independent observe -> settle.
//!
//! This is not universal EffectHost ownership: ambient Bun effects still exist
//! outside strict mode; a local actor who controls the state directory can
//! replace files; and UNKNOWN clean-release requires further evidence.
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::thread::sleep;
use std::time::{Duration, Instant, SystemTime};

use crate::effect_host::{self, HermeticEffectLedger};
use crate::eventlog::EventLog;
use crate::guard::{Guard, GuardAction};
use crate::receipts::Receipts;

pub const STREAM: &str = "owner:effects";
const LOCK_WAIT: Duration = Duration::from_secs(5);

/// The lockfile is NEVER unlinked. A create_new + stale-takeover lock could be
/// replaced while a live owner is executing. A persistent flock-backed inode
/// allows processes to serialize without age-based unsafe takeovers.
struct OwnerLock {
    file: File,
    #[cfg(windows)]
    overlapped: Box<windows_sys::Win32::System::IO::OVERLAPPED>,
}

#[cfg(test)]
mod owner_lock_tests {
    use super::*;

    /// D-6: the owner fence is a cross-process exclusive lock on every supported
    /// host. Two holders must never overlap, and dropping releases it.
    #[test]
    fn owner_lock_is_exclusive_and_releases() {
        let dir = std::env::temp_dir().join(format!(
            "hz-owner-lock-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        fs::create_dir_all(&dir).expect("scratch dir");
        let first =
            OwnerLock::acquire(&dir).expect("first acquire must succeed on a supported host");
        let second = OwnerLock::acquire(&dir);
        assert!(
            second.is_err(),
            "a second owner lock must be refused: {:?}",
            second.err()
        );
        drop(first);
        let third = OwnerLock::acquire(&dir).expect("the lock must be released on drop");
        drop(third);
        let _ = fs::remove_dir_all(&dir);
    }
}
impl OwnerLock {
    fn acquire(state_dir: &Path) -> Result<Self, String> {
        fs::create_dir_all(state_dir).map_err(|e| format!("owner: create state dir: {e}"))?;
        let path = state_dir.join("owner-admission.lock");
        let mut opts = OpenOptions::new();
        opts.read(true).write(true).create(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600)
                .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
        }
        let file = opts
            .open(&path)
            .map_err(|e| format!("HZ_PRECONDITION_FAILED: owner lock unavailable: {e}"))?;
        #[cfg(windows)]
        {
            // D-6: Windows has no POSIX flock. Take the same exclusive fence over
            // the whole file with LockFileEx; the OS releases it on process death,
            // so a crashed owner can never wedge the admission fence.
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::Foundation::HANDLE;
            use windows_sys::Win32::Storage::FileSystem::{
                LockFileEx, LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY,
            };
            use windows_sys::Win32::System::IO::OVERLAPPED;

            let meta = file
                .metadata()
                .map_err(|e| format!("owner lock metadata: {e}"))?;
            if !meta.is_file() {
                return Err("HZ_PRECONDITION_FAILED: owner lock must be a regular file".into());
            }
            // Identity via GetFileInformationByHandle (volume serial + file index
            // + link count): the std MetadataExt accessors for these are still
            // unstable, and a link-count/identity check must not be skipped.
            let Some((links, before)) = windows_file_identity(&file) else {
                return Err("HZ_PRECONDITION_FAILED: owner lock identity unavailable".into());
            };
            if links != 1 {
                return Err(
                    "HZ_PRECONDITION_FAILED: owner lock must be a single-link regular file".into(),
                );
            }
            let mut overlapped: Box<OVERLAPPED> = Box::new(unsafe { std::mem::zeroed() });
            let handle = file.as_raw_handle() as HANDLE;
            let start = Instant::now();
            loop {
                let ok = unsafe {
                    LockFileEx(
                        handle,
                        LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
                        0,
                        u32::MAX,
                        u32::MAX,
                        overlapped.as_mut(),
                    )
                };
                if ok != 0 {
                    break;
                }
                let error = std::io::Error::last_os_error();
                // 33 = ERROR_LOCK_VIOLATION: another holder. Anything else is a
                // real fault and must not be retried as if it were contention.
                if error.raw_os_error() != Some(33) {
                    return Err(format!(
                        "HZ_PRECONDITION_FAILED: owner lock failed: {error}"
                    ));
                }
                if start.elapsed() >= LOCK_WAIT {
                    return Err("HZ_PRECONDITION_FAILED: owner admission busy; retry after current effect settles".into());
                }
                sleep(Duration::from_millis(10));
            }
            // A replaced lock path after acquisition is a fence break, exactly as
            // on unix (identity compared by volume + file index).
            let reopened = OpenOptions::new()
                .read(true)
                .open(&path)
                .map_err(|e| format!("HZ_PRECONDITION_FAILED: owner lock was removed: {e}"))?;
            let Some((links_after, after)) = windows_file_identity(&reopened) else {
                return Err("HZ_PRECONDITION_FAILED: owner lock identity unavailable".into());
            };
            if before != after || links_after != 1 {
                return Err(
                    "HZ_PRECONDITION_FAILED: owner lock path changed during acquisition".into(),
                );
            }
            Ok(Self { file, overlapped })
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = file;
            return Err(
                "HZ_PRECONDITION_FAILED: kernel OwnerLog needs flock (unix) or LockFileEx (windows)".into(),
            );
        }
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            use std::os::unix::fs::MetadataExt;
            let meta = file
                .metadata()
                .map_err(|e| format!("owner lock metadata: {e}"))?;
            if !meta.is_file() || meta.nlink() != 1 {
                return Err(
                    "HZ_PRECONDITION_FAILED: owner lock must be a single-link regular file".into(),
                );
            }
            let start = Instant::now();
            loop {
                let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
                if rc == 0 {
                    break;
                }
                let error = std::io::Error::last_os_error();
                if error.raw_os_error() != Some(libc::EWOULDBLOCK)
                    && error.raw_os_error() != Some(libc::EAGAIN)
                {
                    return Err(format!(
                        "HZ_PRECONDITION_FAILED: owner lock failed: {error}"
                    ));
                }
                if start.elapsed() >= LOCK_WAIT {
                    return Err("HZ_PRECONDITION_FAILED: owner admission busy; retry after current effect settles".into());
                }
                sleep(Duration::from_millis(10));
            }
            // Detect a replaced lock path after acquisition. No unlink of the
            // permanent lockfile is part of normal kernel operation.
            let on_disk = fs::symlink_metadata(&path)
                .map_err(|e| format!("HZ_PRECONDITION_FAILED: owner lock was removed: {e}"))?;
            if meta.ino() != on_disk.ino() || meta.dev() != on_disk.dev() || !on_disk.is_file() {
                return Err(
                    "HZ_PRECONDITION_FAILED: owner lock path changed during acquisition".into(),
                );
            }
            Ok(Self { file })
        }
    }
}
impl Drop for OwnerLock {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            unsafe {
                libc::flock(self.file.as_raw_fd(), libc::LOCK_UN);
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::Foundation::HANDLE;
            use windows_sys::Win32::Storage::FileSystem::UnlockFileEx;
            let handle = self.file.as_raw_handle() as HANDLE;
            unsafe {
                let _ = UnlockFileEx(handle, 0, u32::MAX, u32::MAX, self.overlapped.as_mut());
            }
        }
    }
}

/// D-6: (link count, (volume serial, file index)) for a Windows lock file.
/// Uses GetFileInformationByHandle because the std MetadataExt accessors for
/// these fields are unstable; None means the identity could not be proven.
#[cfg(windows)]
fn windows_file_identity(file: &File) -> Option<(u32, (u32, u64))> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle() as HANDLE, &mut info) };
    if ok == 0 {
        return None;
    }
    let index = ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64;
    Some((info.nNumberOfLinks, (info.dwVolumeSerialNumber, index)))
}

fn record(events: &EventLog, kind: &str, effect_id: &str, payload: Value) -> Result<(), String> {
    events.append(
        STREAM,
        &json!({
            "type": kind,
            "actor": {"kind": "system", "id": "kernel-effect-owner"},
            "payload": {"effectId": effect_id, "details": payload},
        }),
    )?;
    Ok(())
}

#[derive(Default, Clone)]
struct OwnerState {
    seen: BTreeSet<String>,
    unresolved: BTreeMap<String, String>,
    /// Only versioned prepare records have a durable execute boundary.
    /// Legacy v1 prepares may have already mutated disk; NEVER auto-release.
    prepare_v2: BTreeSet<String>,
    count: usize,
}

/// A-22 / W3-2: On-disk fingerprint for the owner EventLog and Receipts chain.
/// Captures `.head` anchors, file lengths, mtimes, and a bounded SHA-256 sample
/// digest (first 4 KiB + last 4 KiB + length) of both JSONL logs so same-length,
/// same-mtime-tick in-place tampering invalidates the in-memory verified
/// checkpoint and forces a full fail-closed `rebuild()` + `receipts.verify()` +
/// `verify_settlement_receipt_links()`.
#[derive(Clone, PartialEq, Eq, Debug)]
struct DiskCheckpointFingerprint {
    owner_head_hash: Option<String>,
    owner_file_len: u64,
    owner_mtime: Option<SystemTime>,
    owner_sample_digest: Option<[u8; 32]>,
    receipt_head_hash: Option<String>,
    receipt_file_len: u64,
    receipt_mtime: Option<SystemTime>,
    receipt_sample_digest: Option<[u8; 32]>,
}

const FINGERPRINT_SAMPLE_BYTES: u64 = 4096;

#[derive(Clone)]
struct VerifiedOwnerCheckpoint {
    fingerprint: DiskCheckpointFingerprint,
    rebuilt_state: OwnerState,
}

#[derive(Default)]
struct VerifiedOwnerCache {
    entries: BTreeMap<PathBuf, VerifiedOwnerCheckpoint>,
    #[cfg(test)]
    hits: usize,
}

fn owner_log_path(state_dir: &Path) -> PathBuf {
    state_dir.join("events").join("owner%3Aeffects.jsonl")
}

fn owner_head_path(state_dir: &Path) -> PathBuf {
    state_dir.join("events").join("owner%3Aeffects.jsonl.head")
}

fn receipt_log_path(state_dir: &Path) -> PathBuf {
    state_dir.join("receipts.jsonl")
}

fn receipt_head_path(state_dir: &Path) -> PathBuf {
    state_dir.join("receipts.jsonl.head")
}

fn read_head_fingerprint(path: &Path) -> Option<String> {
    let raw = fs::read_to_string(path).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn read_exact_or_eof(file: &mut File, buf: &mut [u8]) -> std::io::Result<usize> {
    use std::io::Read;
    let mut total = 0usize;
    while total < buf.len() {
        match file.read(&mut buf[total..]) {
            Ok(0) => break,
            Ok(n) => total += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(total)
}

fn file_len_mtime_and_sample(path: &Path) -> (u64, Option<SystemTime>, Option<[u8; 32]>) {
    use sha2::{Digest, Sha256};
    use std::io::{Seek, SeekFrom};

    let mut file = match File::open(path) {
        Ok(f) => f,
        Err(_) => return (0, None, None),
    };
    let meta = match file.metadata() {
        Ok(m) => m,
        Err(_) => return (0, None, None),
    };
    let len = meta.len();
    let mtime = meta.modified().ok();
    let mut hasher = Sha256::new();
    hasher.update(b"hz-owner-fp-v1:");
    hasher.update(len.to_le_bytes());
    if len == 0 {
        let digest: [u8; 32] = hasher.finalize().into();
        return (0, mtime, Some(digest));
    }
    if len <= FINGERPRINT_SAMPLE_BYTES * 2 {
        let mut buf = vec![0u8; len as usize];
        let Ok(n) = read_exact_or_eof(&mut file, &mut buf) else {
            return (len, mtime, None);
        };
        hasher.update(b":full:");
        hasher.update(&buf[..n]);
    } else {
        let mut head = vec![0u8; FINGERPRINT_SAMPLE_BYTES as usize];
        let Ok(head_n) = read_exact_or_eof(&mut file, &mut head) else {
            return (len, mtime, None);
        };
        hasher.update(b":head:");
        hasher.update(&head[..head_n]);

        if file.seek(SeekFrom::Start(len - FINGERPRINT_SAMPLE_BYTES)).is_err() {
            return (len, mtime, None);
        }
        let mut tail = vec![0u8; FINGERPRINT_SAMPLE_BYTES as usize];
        let Ok(tail_n) = read_exact_or_eof(&mut file, &mut tail) else {
            return (len, mtime, None);
        };
        hasher.update(b":tail:");
        hasher.update(&tail[..tail_n]);
    }
    let digest: [u8; 32] = hasher.finalize().into();
    (len, mtime, Some(digest))
}

impl DiskCheckpointFingerprint {
    fn capture(state_dir: &Path) -> Self {
        let (owner_file_len, owner_mtime, owner_sample_digest) =
            file_len_mtime_and_sample(&owner_log_path(state_dir));
        let owner_head_hash = read_head_fingerprint(&owner_head_path(state_dir));
        let (receipt_file_len, receipt_mtime, receipt_sample_digest) =
            file_len_mtime_and_sample(&receipt_log_path(state_dir));
        let receipt_head_hash = read_head_fingerprint(&receipt_head_path(state_dir));
        Self {
            owner_head_hash,
            owner_file_len,
            owner_mtime,
            owner_sample_digest,
            receipt_head_hash,
            receipt_file_len,
            receipt_mtime,
            receipt_sample_digest,
        }
    }

    fn is_cacheable(&self) -> bool {
        (self.owner_file_len == 0
            || (self.owner_head_hash.is_some() && self.owner_sample_digest.is_some()))
            && (self.receipt_file_len == 0
                || (self.receipt_head_hash.is_some() && self.receipt_sample_digest.is_some()))
    }
}

fn canonical_cache_key(state_dir: &Path) -> PathBuf {
    fs::canonicalize(state_dir).unwrap_or_else(|_| state_dir.to_path_buf())
}

fn verified_owner_cache() -> &'static Mutex<VerifiedOwnerCache> {
    static CACHE: OnceLock<Mutex<VerifiedOwnerCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(VerifiedOwnerCache::default()))
}

fn lookup_verified_owner_cache(
    state_dir: &Path,
    fingerprint: &DiskCheckpointFingerprint,
) -> Option<OwnerState> {
    if !fingerprint.is_cacheable() {
        return None;
    }
    let key = canonical_cache_key(state_dir);
    #[allow(unused_mut)]
    let mut cache = verified_owner_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let hit = cache.entries.get(&key).and_then(|entry| {
        if entry.fingerprint == *fingerprint {
            Some(entry.rebuilt_state.clone())
        } else {
            None
        }
    });
    if let Some(state) = hit {
        #[cfg(test)]
        {
            cache.hits += 1;
        }
        return Some(state);
    }
    None
}

fn store_verified_owner_cache(
    state_dir: &Path,
    fingerprint: DiskCheckpointFingerprint,
    rebuilt_state: OwnerState,
) {
    if !fingerprint.is_cacheable() {
        invalidate_verified_owner_cache(state_dir);
        return;
    }
    let key = canonical_cache_key(state_dir);
    let mut cache = verified_owner_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    cache.entries.insert(
        key,
        VerifiedOwnerCheckpoint {
            fingerprint,
            rebuilt_state,
        },
    );
}

fn invalidate_verified_owner_cache(state_dir: &Path) {
    let key = canonical_cache_key(state_dir);
    let mut cache = verified_owner_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    cache.entries.remove(&key);
}

/// Rebuild from the verifiable hash chain on EVERY admission. Never treat a
/// truncated/malformed/unknown transition as a clean state.
fn rebuild(events: &EventLog) -> Result<OwnerState, String> {
    let verified = events.verify(STREAM)?;
    if !verified.ok {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: owner EventLog verification failed at {:?}",
            verified.broken_at,
        ));
    }
    let mut state = OwnerState::default();
    for event in events.read(STREAM, None, None)? {
        let kind = event
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| "HZ_PRECONDITION_FAILED: owner event type missing".to_string())?;
        let payload = event
            .get("payload")
            .ok_or_else(|| "HZ_PRECONDITION_FAILED: owner event payload missing".to_string())?;
        let effect_id = payload
            .get("effectId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "HZ_PRECONDITION_FAILED: owner effectId invalid".to_string())?;
        match kind {
            "owner.prepare" => {
                if !state.seen.insert(effect_id.to_string()) {
                    return Err("HZ_PRECONDITION_FAILED: duplicate owner effect id in log".into());
                }
                let version = payload["details"]["protocolVersion"].as_u64();
                match version {
                    None | Some(1) => {}
                    Some(2) => {
                        state.prepare_v2.insert(effect_id.into());
                    }
                    Some(other) => {
                        return Err(format!(
                            "HZ_PRECONDITION_FAILED: unsupported owner protocolVersion {other}"
                        ))
                    }
                }
                state.unresolved.insert(effect_id.into(), "prepared".into());
            }
            "owner.executing" => {
                if !state.prepare_v2.contains(effect_id)
                    || state.unresolved.get(effect_id).map(String::as_str) != Some("prepared")
                {
                    return Err(
                        "HZ_PRECONDITION_FAILED: orphan or duplicate owner executing marker".into(),
                    );
                }
                state
                    .unresolved
                    .insert(effect_id.into(), "executing".into());
            }
            "owner.released" => {
                let phase = state.unresolved.get(effect_id).map(String::as_str);
                let reason = payload["details"]["reason"].as_str().unwrap_or("");
                // Prepare-only clean release (**349**): still requires v2 prepare boundary.
                // Executed-UNKNOWN attested abandon (**655**): clears executing or UNKNOWN
                // without claiming settled — never auto-settle from disk.
                let prepare_only = phase == Some("prepared")
                    && state.prepare_v2.contains(effect_id)
                    && reason == "prepare_only_no_execute_marker";
                let executed_abandon = (phase == Some("executing") || phase == Some("UNKNOWN"))
                    && reason == "executed_unknown_attested_abandon";
                if !prepare_only && !executed_abandon {
                    return Err(
                        "HZ_PRECONDITION_FAILED: owner release lacks a valid prepare-only or attested executed-UNKNOWN boundary"
                            .into(),
                    );
                }
                state.unresolved.remove(effect_id);
            }
            "owner.settled" | "owner.unknown" => {
                let prior = state
                    .unresolved
                    .get(effect_id)
                    .ok_or_else(|| "HZ_PRECONDITION_FAILED: orphan owner settlement".to_string())?;
                let expected = if state.prepare_v2.contains(effect_id) {
                    "executing"
                } else {
                    "prepared"
                };
                let v2_ok = state.prepare_v2.contains(effect_id)
                    && (prior == "executing" || prior == "UNKNOWN");
                if state.prepare_v2.contains(effect_id) {
                    if !v2_ok {
                        return Err(
                            "HZ_PRECONDITION_FAILED: duplicate or out-of-order owner settlement"
                                .into(),
                        );
                    }
                } else if prior != expected {
                    return Err(
                        "HZ_PRECONDITION_FAILED: duplicate or out-of-order owner settlement".into(),
                    );
                }
                if kind == "owner.settled" {
                    state.unresolved.remove(effect_id);
                } else {
                    state.unresolved.insert(effect_id.into(), "UNKNOWN".into());
                }
            }
            _ => {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: unexpected owner event type {kind}"
                ))
            }
        }
        state.count += 1;
    }
    Ok(state)
}

/// Chain-integrity alone is insufficient: receipt.effectId and postimage
/// sidecars are outside the canonical receipt hash. Every owner settlement
/// must match its exact kernel-issued receipt and the prepare intent digest.
/// This runs under OwnerLock and obtains a receipt-file lock for a coherent
/// verified snapshot. Unrelated legacy receipts are allowed.
fn verify_settlement_receipt_links(events: &EventLog, receipts: &Receipts) -> Result<(), String> {
    let records = receipts.read_verified()?;
    let mut by_id: BTreeMap<&str, &Value> = BTreeMap::new();
    for receipt in &records {
        let id = receipt["id"].as_str().ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: owner receipt linkage: missing receipt id".to_string()
        })?;
        if by_id.insert(id, receipt).is_some() {
            return Err(
                "HZ_PRECONDITION_FAILED: owner receipt linkage: duplicate receipt id".into(),
            );
        }
    }
    let mut prepared: BTreeMap<String, (Value, Value, Value, Value)> = BTreeMap::new();
    let mut used: BTreeSet<String> = BTreeSet::new();
    for event in events.read(STREAM, None, None)? {
        let kind = event["type"].as_str().unwrap_or("");
        let effect_id = event["payload"]["effectId"].as_str().ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: owner receipt linkage: event has no effectId".to_string()
        })?;
        let details = &event["payload"]["details"];
        if kind == "owner.prepare" {
            prepared.insert(
                effect_id.to_string(),
                (
                    details["argsDigest"].clone(),
                    details["dispatchKind"].clone(),
                    details["guardLeaseId"].clone(),
                    details["guardLeaseIds"].clone(),
                ),
            );
        }
        if kind != "owner.settled" {
            continue;
        }
        let receipt_id = details["receiptId"].as_str().ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: owner receipt linkage: settlement receipt id missing"
                .to_string()
        })?;
        let receipt = by_id.get(receipt_id).ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: owner receipt linkage: settlement receipt absent".to_string()
        })?;
        let Some((args_digest, dispatch_kind, guard_lease_id, guard_lease_ids)) =
            prepared.get(effect_id)
        else {
            return Err(
                "HZ_PRECONDITION_FAILED: owner receipt linkage: settlement without prepare".into(),
            );
        };
        if !used.insert(receipt_id.to_string())
            || receipt["id"] != details["receiptId"]
            || receipt["seq"] != details["receiptSeq"]
            || receipt["hash"] != details["receiptHash"]
            || receipt["resultDigest"] != details["resultDigest"]
            || receipt["argsDigest"] != *args_digest
            || receipt["tool"] != *dispatch_kind
            || (matches!(
                event["payload"]["details"]["guardDecision"].as_str(),
                Some("allow" | "ask")
            )
                && (receipt["leaseId"] != *guard_lease_id
                    || details["guardLeaseId"] != *guard_lease_id
                    || details["guardLeaseIds"] != *guard_lease_ids))
            || receipt["effectId"] != json!(effect_id)
            || receipt["action"] != json!("effect.execute")
        {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: owner receipt linkage: settlement and receipt disagree for {effect_id}"
            ));
        }
    }
    Ok(())
}

fn path_entry_present_stable(path: &Path) -> Result<bool, String> {
    for _ in 0..2 {
        match fs::symlink_metadata(path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Ok(_) => {}
            Err(e) => {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: cannot observe path presence: {e}"
                ));
            }
        }
    }
    Ok(true)
}

/// Archive independently observed shell stdout/stderr digests into the same
/// OwnerLog CAS used for file postimages. This is stream capture evidence only
/// — it does **not** prove shell filesystem or network side effects (P0-2 reduced).
fn settled_stream_evidence(
    state_dir: &Path,
    out: &Value,
    kind: &str,
) -> Result<Option<Value>, String> {
    if kind != "shell.exec" {
        return Ok(None);
    }
    let exit_code = out
        .get("exitCode")
        .and_then(Value::as_i64)
        .ok_or_else(|| "HZ_PRECONDITION_FAILED: settled shell.exec missing exitCode".to_string())?;
    let mut evidence = json!({ "exitCode": exit_code });
    for (name, digest_key, hex_key) in [
        ("stdout", "stdoutDigest", "stdoutHex"),
        ("stderr", "stderrDigest", "stderrHex"),
    ] {
        let digest = out
            .get(digest_key)
            .and_then(Value::as_str)
            .ok_or_else(|| {
                format!(
                    "HZ_PRECONDITION_FAILED: settled shell.exec missing {digest_key} for streamEvidence"
                )
            })?;
        if digest.len() != 64
            || !digest
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: settled shell.exec {digest_key} invalid"
            ));
        }
        let hex = out.get(hex_key).and_then(Value::as_str).ok_or_else(|| {
            format!(
                "HZ_PRECONDITION_FAILED: settled shell.exec missing {hex_key} for streamEvidence archive"
            )
        })?;
        let bytes = crate::canon::hex_decode(hex)?;
        if crate::canon::sha256_bytes(&bytes) != digest {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: settled shell.exec {name} hex/digest mismatch"
            ));
        }
        crate::effect_history::archive_captured_bytes(state_dir, digest, &bytes)?;
        evidence[name] = json!({
            "digest": digest,
            "archive": digest,
            "archivedBytes": bytes.len(),
        });
    }
    Ok(Some(evidence))
}

/// Record the kernel-observed file postimage as a signed OwnerLog fact. These
/// evidence items are *not* a historical blob snapshot: later kernel effects
/// may legitimately supersede them. The standalone replay verifier compares
/// only the last settled observation per path against fresh disk reads.
fn settled_file_evidence(params: &Value, out: &Value, kind: &str) -> Result<Value, String> {
    if kind == "fs.batch" {
        let paths = out
            .get("writePaths")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: settled fs.batch missing writePaths".to_string()
            })?;
        let digests = out
            .get("contentDigests")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: settled fs.batch missing contentDigests".to_string()
            })?;
        if paths.len() != digests.len() || paths.is_empty() {
            return Err(
                "HZ_PRECONDITION_FAILED: settled fs.batch writePaths/contentDigests mismatch"
                    .into(),
            );
        }
        let mut records = Vec::with_capacity(paths.len());
        for (path_v, digest_v) in paths.iter().zip(digests.iter()) {
            let target = path_v.as_str().ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: settled fs.batch writePath must be a string".to_string()
            })?;
            if !Path::new(target).is_absolute() {
                return Err(
                    "HZ_PRECONDITION_FAILED: postimage evidence path must be absolute".into(),
                );
            }
            // Null digest = delete (or unstable observe): require independent absence (**631**).
            if digest_v.is_null() {
                if !crate::effect_absent_reconstruct::independently_absent(Path::new(target))? {
                    return Err(
                        "HZ_PRECONDITION_FAILED: settled fs.batch null digest requires absent path"
                            .into(),
                    );
                }
                records.push(json!({"path": target, "state": "absent"}));
                continue;
            }
            let digest = digest_v.as_str().ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: settled fs.batch missing independent digest".to_string()
            })?;
            records.push(json!({"path": target, "state": "present", "digest": digest}));
        }
        return Ok(Value::Array(records));
    }
    if kind == "shell.exec" {
        let Some(rows) = out.get("shellPostimages") else {
            return Ok(json!([]));
        };
        let rows = rows.as_array().ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: settled shell.exec shellPostimages must be an array"
                .to_string()
        })?;
        let mut records = Vec::with_capacity(rows.len());
        for row in rows {
            let target = row["path"].as_str().ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: shell fs postimage missing path".to_string()
            })?;
            if !Path::new(target).is_absolute() {
                return Err(
                    "HZ_PRECONDITION_FAILED: postimage evidence path must be absolute".into(),
                );
            }
            let state = row["state"].as_str().ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: shell fs postimage state invalid".to_string()
            })?;
            match state {
                "absent" => {
                    if !crate::effect_absent_reconstruct::independently_absent(Path::new(target))? {
                        return Err(
                            "HZ_PRECONDITION_FAILED: shell fs postimage not independently absent"
                                .into(),
                        );
                    }
                    records.push(json!({"path": target, "state": "absent", "via": row.get("via")}));
                }
                "present" => {
                    let digest = row["digest"].as_str().ok_or_else(|| {
                        "HZ_PRECONDITION_FAILED: shell fs postimage missing digest".to_string()
                    })?;
                    if row.get("entryKind").and_then(Value::as_str) == Some("directory") {
                        if digest != crate::effect_evidence::DIRECTORY_POSTIMAGE_DIGEST {
                            return Err(
                                "HZ_PRECONDITION_FAILED: shell mkdir postimage digest invalid"
                                    .into(),
                            );
                        }
                        if !path_entry_present_stable(Path::new(target))? {
                            return Err(
                                "HZ_PRECONDITION_FAILED: shell mkdir postimage not independently present"
                                    .into(),
                            );
                        }
                        records.push(json!({
                            "path": target,
                            "state": "present",
                            "digest": digest,
                            "entryKind": "directory",
                            "via": row.get("via"),
                        }));
                    } else {
                        let obs =
                            crate::receipt_postimage::observe_file_postimage(Path::new(target));
                        if !obs.observation_stable {
                            return Err(
                                "HZ_PRECONDITION_FAILED: shell fs postimage settle observe unstable"
                                    .into(),
                            );
                        }
                        let observed = obs.digest.as_deref().ok_or_else(|| {
                            "HZ_PRECONDITION_FAILED: shell fs postimage missing observed digest"
                                .to_string()
                        })?;
                        if observed != digest {
                            return Err(
                                "HZ_PRECONDITION_FAILED: shell fs postimage digest mismatch at settle"
                                    .into(),
                            );
                        }
                        records.push(json!({
                            "path": target,
                            "state": "present",
                            "digest": digest,
                            "via": row.get("via"),
                        }));
                    }
                }
                _ => {
                    return Err("HZ_PRECONDITION_FAILED: shell fs postimage state unknown".into());
                }
            }
        }
        return Ok(Value::Array(records));
    }
    let field = match kind {
        "fs.write" => "writePath",
        "fs.edit" => "editPath",
        "fs.delete" => "deletePath",
        "fs.rename" => "renameToPath",
        _ => return Ok(json!([])),
    };
    let target = out.get(field).and_then(Value::as_str).ok_or_else(|| {
        format!("HZ_PRECONDITION_FAILED: settled {kind} missing kernel postimage path")
    })?;
    if !Path::new(target).is_absolute() {
        return Err("HZ_PRECONDITION_FAILED: postimage evidence path must be absolute".into());
    }
    let mut records = Vec::new();
    if kind == "fs.delete" {
        // A dangling symlink is not an absent resource.
        if !crate::effect_absent_reconstruct::independently_absent(Path::new(target))? {
            return Err("HZ_PRECONDITION_FAILED: delete postimage not independently absent".into());
        }
        records.push(json!({"path": target, "state": "absent"}));
    } else {
        let digest = out
            .get("contentDigest")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: settled file mutation missing independent digest"
                    .to_string()
            })?;
        records.push(json!({"path": target, "state": "present", "digest": digest}));
    }
    if kind == "fs.rename" {
        let root = params
            .get("sandboxRoot")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: rename evidence missing sandboxRoot".to_string()
            })?;
        let raw = params
            .get("dispatch")
            .and_then(|v| v.get("spec"))
            .and_then(|v| v.get("from"))
            .and_then(Value::as_str)
            .ok_or_else(|| "HZ_PRECONDITION_FAILED: rename evidence missing from".to_string())?;
        let from = Path::new(raw);
        let candidate = if from.is_absolute() {
            from.to_path_buf()
        } else {
            Path::new(root).join(from)
        };
        let _resolved = crate::guard::lexical_resolve(&candidate).ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: rename evidence cannot resolve source".to_string()
        })?;
        // Check the SOURCE SPELLING with lstat, not the resolved target:
        // a dangling symlink at source must not be mistaken for an absent
        // post-rename path, nor be omitted from later replay checks.
        if !crate::effect_absent_reconstruct::independently_absent(&candidate)? {
            return Err("HZ_PRECONDITION_FAILED: rename source not independently absent".into());
        }
        records.push(json!({
            "path": candidate.to_string_lossy(), "state": "absent",
        }));
    }
    Ok(json!(records))
}

/// Independent *latest-state* verifier plus nested CAS history (**356**) and
/// superseded overwrite replay report (**654**). Latest paths are checked
/// against today's disk; prior archived present versions are classified in
/// `history.overwriteReplay` without consulting workspace bytes. Legacy rows
/// without archives remain UNVERIFIABLE; shell FS/net observe still OPEN.
pub fn verify_latest_postimages(
    events: &EventLog,
    receipts: &Receipts,
    state_dir: &Path,
) -> Result<Value, String> {
    let _lock = OwnerLock::acquire(state_dir)?;
    let state = rebuild(events)?;
    verify_settlement_receipt_links(events, receipts)?;
    let owner_events = events.read(STREAM, None, None)?;
    let history =
        crate::effect_history::verify_history(state_dir, &owner_events, state.unresolved.len());
    let mut latest: BTreeMap<String, (String, String, Option<String>, Option<String>)> =
        BTreeMap::new();
    let mut legacy_unverifiable = 0usize;
    let mut unsupported_effects = 0usize;
    let mut stream_checked = 0usize;
    let mut stream_failures: Vec<Value> = Vec::new();
    let mut settlements: BTreeMap<String, Value> = BTreeMap::new();
    for event in &owner_events {
        if event["type"] != "owner.settled" {
            continue;
        }
        let id = event["payload"]["effectId"]
            .as_str()
            .ok_or_else(|| "HZ_PRECONDITION_FAILED: owner evidence has no effect id".to_string())?;
        let details = event["payload"]["details"].clone();
        settlements.insert(id.to_string(), details.clone());
        let details = &details;
        let Some(evidence) = details.get("postimages") else {
            legacy_unverifiable += 1;
            continue;
        };
        let rows = evidence.as_array().ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: owner postimage evidence must be an array".to_string()
        })?;
        if rows.is_empty() {
            // Settled shell with only streamEvidence when argv had no reduced FS
            // shape; arbitrary shell filesystem/network remain OPEN (P0-2 reduced).
            match details.get("streamEvidence") {
                Some(stream) => {
                    match crate::effect_history::verify_stream_evidence(state_dir, stream) {
                        Ok(n) => stream_checked += n,
                        Err(reason) => stream_failures.push(json!({
                            "effectId": id,
                            "reason": reason,
                        })),
                    }
                }
                None => {
                    unsupported_effects += 1;
                }
            }
        }
        for row in rows {
            let p = row["path"]
                .as_str()
                .filter(|p| Path::new(p).is_absolute())
                .ok_or_else(|| {
                    "HZ_PRECONDITION_FAILED: owner postimage evidence path invalid".to_string()
                })?;
            let state = row["state"].as_str().ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: owner postimage evidence state invalid".to_string()
            })?;
            let digest = match state {
                "present" => Some(
                    row["digest"]
                        .as_str()
                        .filter(|v| {
                            v.len() == 64
                                && v.bytes()
                                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                        })
                        .ok_or_else(|| {
                            "HZ_PRECONDITION_FAILED: owner postimage evidence digest invalid"
                                .to_string()
                        })?
                        .to_string(),
                ),
                "absent" => None,
                _ => {
                    return Err(
                        "HZ_PRECONDITION_FAILED: owner postimage evidence state unknown".into(),
                    )
                }
            };
            let entry_kind = row
                .get("entryKind")
                .and_then(Value::as_str)
                .map(str::to_string);
            latest.insert(
                p.to_string(),
                (id.to_string(), state.to_string(), digest, entry_kind),
            );
        }
    }
    let mut mismatches = Vec::new();
    let mut absence_reconstructed: Vec<Value> = Vec::new();
    let mut absence_uncertain: Vec<Value> = Vec::new();
    for (path, (id, expected_state, expected_digest, expected_entry_kind)) in &latest {
        let actual_state = if fs::symlink_metadata(path)
            .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
        {
            "absent"
        } else {
            "present"
        };
        let mut observed_digest = None;
        let stable = if expected_state == "present" && actual_state == "present" {
            if expected_entry_kind.as_deref() == Some("directory") {
                let probe = || match fs::symlink_metadata(path) {
                    Ok(_) => Some(true),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some(false),
                    Err(_) => None,
                };
                probe() == Some(true) && probe() == Some(true)
            } else {
                let obs = crate::receipt_postimage::observe_file_postimage(Path::new(path));
                observed_digest = obs.digest;
                obs.observation_stable
            }
        } else if expected_state == "absent" {
            let classification =
                crate::effect_absent_reconstruct::classify_independent_absence(Path::new(path));
            match classification {
                crate::effect_absent_reconstruct::AbsenceClassification::ExplicitAbsent => {
                    absence_reconstructed.push(json!({
                        "effectId": id,
                        "path": path,
                        "classification": "explicit_absent",
                        "source": "independent_probe",
                    }));
                    true
                }
                crate::effect_absent_reconstruct::AbsenceClassification::IdentityUncertain
                | crate::effect_absent_reconstruct::AbsenceClassification::Unstable => {
                    absence_uncertain.push(json!({
                        "effectId": id,
                        "path": path,
                        "classification": crate::effect_absent_reconstruct::absence_classification_label(classification),
                    }));
                    false
                }
                crate::effect_absent_reconstruct::AbsenceClassification::Present => false,
            }
        } else {
            // Two independent lstat probes; permission errors must not look
            // like an absent file (and dangling symlinks are present).
            let probe = || match fs::symlink_metadata(path) {
                Ok(_) => Some("present"),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some("absent"),
                Err(_) => None,
            };
            probe() == Some(actual_state) && probe() == Some(actual_state)
        };
        let digest_ok = if expected_entry_kind.as_deref() == Some("directory") {
            expected_digest.as_deref() == Some(crate::effect_evidence::DIRECTORY_POSTIMAGE_DIGEST)
        } else if expected_state == "present" {
            observed_digest.as_ref() == expected_digest.as_ref()
        } else {
            true
        };
        if !stable || actual_state != expected_state || !digest_ok {
            let mut row = json!({
                "effectId": id,
                "path": path,
                "expectedState": expected_state,
                "observedState": actual_state,
                "expectedDigest": expected_digest,
                "observedDigest": observed_digest,
                "observationStable": stable,
            });
            if expected_state == "absent" {
                let classification =
                    crate::effect_absent_reconstruct::classify_independent_absence(Path::new(path));
                row["absenceClassification"] = json!(
                    crate::effect_absent_reconstruct::absence_classification_label(classification)
                );
            }
            mismatches.push(row);
        }
    }
    let absence_reconstruct = json!({
        "ok": absence_uncertain.is_empty(),
        "reconstructed": absence_reconstructed.len(),
        "paths": absence_reconstructed,
        "uncertain": absence_uncertain,
        "scope": "latest_settled_absent_paths_only",
    });
    let historical_overwrite_replayed = history
        .pointer("/overwriteReplay/checked")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let receipt_rows = receipts.read_verified()?;
    let mut nested_observe = crate::effect_nested_observe::verify_nested_child_observe(
        &receipt_rows,
        &settlements,
        state_dir,
    );
    crate::effect_nested_observe::enrich_nested_observe_with_deleted_reconstruction(
        &mut nested_observe,
        &owner_events,
        state_dir,
    );
    let nested_ok = nested_observe.get("ok").and_then(Value::as_bool) == Some(true);
    let legacy_classify =
        crate::effect_legacy_unverifiable::build_legacy_classify_report(&owner_events);
    let legacy_classify_ok = legacy_classify.get("ok").and_then(Value::as_bool) == Some(true);
    Ok(json!({
        "ok": mismatches.is_empty()
            && stream_failures.is_empty()
            && legacy_unverifiable == 0
            && unsupported_effects == 0
            && state.unresolved.is_empty()
            && history["ok"] == true
            && nested_ok
            && absence_reconstruct["ok"] == true
            && legacy_classify_ok,
        "checked": latest.len(),
        "streamChecked": stream_checked,
        "streamFailures": stream_failures,
        "history": history,
        // Ruling **654**: count of superseded CAS present versions independently re-observed.
        "historicalOverwriteReplayed": historical_overwrite_replayed,
        "legacyUnverifiable": legacy_unverifiable,
        "unsupportedEffects": unsupported_effects,
        "unresolved": state.unresolved.len(),
        "mismatches": mismatches,
        "absenceReconstruct": absence_reconstruct,
        "nestedObserve": nested_observe,
        "legacyClassify": legacy_classify,
        "scope": "latest_settled_file_postimage_only",
    }))
}

fn recovery_playbook_for(state: &OwnerState) -> Value {
    let mut rows = Vec::new();
    for (id, phase) in &state.unresolved {
        let row = match phase.as_str() {
            "prepared" if state.prepare_v2.contains(id) => json!({
                "effectId": id,
                "phase": phase,
                "recommended": "effect.owner.recover",
                "mode": "prepare_only",
                "note": "v2 prepare-only crash without owner.executing; never auto-releases"
            }),
            "executing" | "UNKNOWN" => json!({
                "effectId": id,
                "phase": phase,
                "options": [
                    {
                        "mode": "executed_unknown_abandon",
                        "attestation": "abandon_unobserved_execution",
                        "outcome": "clears fence; terminal unknown; no success receipt"
                    },
                    {
                        "mode": "executed_unknown_observe_settle",
                        "attestation": "independent_postimage_proves_success",
                        "outcome": "issues owner.settled when replay params match prepare and disk independently proves fs.write/fs.edit/fs.delete intent",
                        "requiresReplayParams": true
                    }
                ],
                "note": "never silent auto-settle; explicit attestation required"
            }),
            _ => continue,
        };
        rows.push(row);
    }
    json!(rows)
}

fn status_json(state: OwnerState) -> Value {
    let unresolved_ids: Vec<_> = state.unresolved.keys().take(32).cloned().collect();
    let recoverable_ids: Vec<_> = state
        .unresolved
        .iter()
        .filter(|(id, phase)| phase.as_str() == "prepared" && state.prepare_v2.contains(*id))
        .take(32)
        .map(|(id, _)| id.clone())
        .collect();
    // Ruling **655**: executing / durable UNKNOWN — clearable only via attested abandon.
    let executed_unknown_ids: Vec<_> = state
        .unresolved
        .iter()
        .filter(|(_, phase)| {
            let p = phase.as_str();
            p == "executing" || p == "UNKNOWN"
        })
        .take(32)
        .map(|(id, _)| id.clone())
        .collect();
    json!({
        "blocked": !state.unresolved.is_empty(),
        "unresolved": state.unresolved.len(),
        "unresolvedIds": unresolved_ids,
        "recoverableIds": recoverable_ids,
        "executedUnknownIds": executed_unknown_ids,
        "recoveryPlaybook": recovery_playbook_for(&state),
        "events": state.count,
    })
}

pub fn status(events: &EventLog, state_dir: &Path) -> Result<Value, String> {
    let _lock = OwnerLock::acquire(state_dir)?;
    Ok(status_json(rebuild(events)?))
}

/// P0-3 cross-process R170 reconciliation barrier: acquires the OS-level
/// `OwnerLock`, rebuilds `owner:effects` from the verified hash chain using the
/// caller's `AnchorConfig`-backed `EventLog` and `Receipts`, verifies the receipt
/// chain and settlement-receipt links, and returns whether any unresolved effect
/// blocks downstream reconciliation.
pub fn check_reconcile_barrier(
    events: &EventLog,
    receipts: &Receipts,
    state_dir: &Path,
) -> Result<Value, String> {
    let _lock = OwnerLock::acquire(state_dir)?;
    let state = rebuild(events)?;
    let receipt_state = receipts.verify()?;
    if !receipt_state.ok {
        return Err(
            "HZ_PRECONDITION_FAILED: reconcile.gate cannot verify broken receipt chain".into(),
        );
    }
    verify_settlement_receipt_links(events, receipts)?;
    let unresolved_ids: Vec<String> = state.unresolved.keys().cloned().collect();
    Ok(json!({
        "blocked": !state.unresolved.is_empty(),
        "unresolvedCount": state.unresolved.len(),
        "unresolvedIds": unresolved_ids,
        "receiptsVerified": receipt_state.count,
    }))
}

fn prepare_row_for(
    events: &EventLog,
    effect_id: &str,
) -> Result<(String, String, Value, Value), String> {
    for event in events.read(STREAM, None, None)? {
        if event["type"].as_str() != Some("owner.prepare") {
            continue;
        }
        if event["payload"]["effectId"].as_str() != Some(effect_id) {
            continue;
        }
        let details = &event["payload"]["details"];
        let args_digest = details["argsDigest"].as_str().ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: owner prepare missing argsDigest".to_string()
        })?;
        let dispatch_kind = details["dispatchKind"].as_str().ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: owner prepare missing dispatchKind".to_string()
        })?;
        return Ok((
            args_digest.to_string(),
            dispatch_kind.to_string(),
            details["guardLeaseId"].clone(),
            details["guardLeaseIds"].clone(),
        ));
    }
    Err(format!(
        "HZ_PRECONDITION_FAILED: owner recovery refused for {effect_id}: no owner.prepare row"
    ))
}

#[allow(clippy::too_many_arguments)]
fn record_settled_owner_effect(
    events: &EventLog,
    receipts: &Receipts,
    state_dir: &Path,
    id: &str,
    kind: &str,
    params: &Value,
    out: &Value,
    args_digest: &str,
    guard_lease_id: &Value,
    guard_lease_ids: &Value,
    recovery: Option<(&str, &str)>,
) -> Result<Value, String> {
    let postimages = match settled_file_evidence(params, out, kind) {
        Ok(postimages) => postimages,
        Err(error) => {
            record(
                events,
                "owner.unknown",
                id,
                json!({
                    "cause": "postimage_evidence_unstable", "detail": error, "terminal": "unknown",
                }),
            )?;
            return Err(error);
        }
    };
    let postimages = match crate::effect_history::archive_postimages(state_dir, &postimages) {
        Ok(archive) => archive,
        Err(error) => {
            record(
                events,
                "owner.unknown",
                id,
                json!({"cause": "historical_postimage_archive_failed", "detail": error, "terminal": "unknown"}),
            )?;
            return Err(error);
        }
    };
    let stream_evidence = match settled_stream_evidence(state_dir, out, kind) {
        Ok(evidence) => evidence,
        Err(error) => {
            record(
                events,
                "owner.unknown",
                id,
                json!({
                    "cause": "stream_evidence_archive_failed",
                    "detail": error,
                    "terminal": "unknown",
                }),
            )?;
            return Err(error);
        }
    };
    let mut binding = out.clone();
    if let Some(obj) = binding.as_object_mut() {
        obj.remove("stdoutHex");
        obj.remove("stderrHex");
    }
    let digest = binding
        .get("resultDigest")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| crate::canon::sha256_hex(&crate::canon::canonical_json(&binding)));
    let terminal =
        if kind == "shell.exec" && binding.get("exitCode").and_then(Value::as_i64) != Some(0) {
            "failed"
        } else {
            "succeeded"
        };
    let guard_lease_rpc = if guard_lease_id.is_null() {
        None
    } else {
        guard_lease_id.as_str().map(str::to_string)
    };
    let receipt = receipts.issue(&json!({
        "action": "effect.execute", "tool": kind,
        "argsDigest": args_digest, "resultDigest": digest, "effectId": id,
        "leaseId": guard_lease_rpc,
    }))?;
    let receipt_id = receipt["id"]
        .as_str()
        .ok_or_else(|| "HZ_PRECONDITION_FAILED: receipt missing id after issue".to_string())?;
    let receipt_seq = receipt["seq"]
        .as_u64()
        .ok_or_else(|| "HZ_PRECONDITION_FAILED: receipt missing seq after issue".to_string())?;
    let mut settled_details = json!({
        "resultDigest": digest,
        "receiptId": receipt_id,
        "receiptSeq": receipt_seq,
        "receiptHash": receipt["hash"],
        "postimages": postimages,
        "terminal": terminal,
        "guardDecision": "ask",
        "guardLeaseId": guard_lease_id,
        "guardLeaseIds": guard_lease_ids,
    });
    if let Some(stream) = stream_evidence {
        settled_details["streamEvidence"] = stream;
    }
    if kind == "shell.exec" {
        if let Some(argv_val) = params
            .get("dispatch")
            .and_then(|v| v.get("spec"))
            .and_then(|v| v.get("argv"))
            .cloned()
        {
            settled_details["argv"] = argv_val.clone();
            let argv: Vec<String> = argv_val
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|x| x.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let side = crate::effect_evidence::classify_shell_argv_side_effect(&argv);
            settled_details["shellSideEffectClass"] =
                json!(crate::effect_evidence::shell_side_effect_class_label(side));
        }
    }
    if let Some((recovery_mode, recovery_attestation)) = recovery {
        settled_details["recoveryMode"] = json!(recovery_mode);
        settled_details["recoveryAttestation"] = json!(recovery_attestation);
    }
    record(events, "owner.settled", id, settled_details)?;
    Ok(json!({
        "ownerReceiptId": receipt_id,
        "ownerReceiptSeq": receipt_seq,
        "ownerResultDigest": digest,
        "terminal": terminal,
    }))
}

/// Narrow clean release for v2 PREPARE-only crash (**349**), plus attested
/// executed-UNKNOWN abandon (**655**), plus explicit observe-and-settle when
/// independent postimage proves intent (**714**/**721** partial). Acquiring the SAME
/// OS lock as execute proves no concurrent owner is between phases.
/// Duplicate effect IDs remain reserved after release (no reexecution).
pub fn recover(
    events: &EventLog,
    receipts: &Receipts,
    state_dir: &Path,
    effect_id: &str,
    mode: Option<&str>,
    attestation: Option<&str>,
    replay_params: Option<&Value>,
) -> Result<Value, String> {
    if effect_id.trim().is_empty() {
        return Err(
            "HZ_PRECONDITION_FAILED: effect.owner.recover.effectId must be non-empty".into(),
        );
    }
    let _lock = OwnerLock::acquire(state_dir)?;
    invalidate_verified_owner_cache(state_dir);
    let state = rebuild(events)?;
    verify_settlement_receipt_links(events, receipts)?;
    let mode = mode.unwrap_or("prepare_only");
    if mode == "executed_unknown_abandon" {
        if attestation != Some("abandon_unobserved_execution") {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: owner recovery refused for {effect_id}: executed-UNKNOWN abandon requires attestation=abandon_unobserved_execution"
            ));
        }
        let phase = state.unresolved.get(effect_id).map(String::as_str);
        if phase != Some("executing") && phase != Some("UNKNOWN") {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: owner recovery refused for {effect_id}: executed-UNKNOWN abandon needs phase executing or UNKNOWN (got {})",
                phase.unwrap_or("none")
            ));
        }
        if phase == Some("executing") {
            record(
                events,
                "owner.unknown",
                effect_id,
                json!({
                    "protocolVersion": 2,
                    "cause": "unobserved_after_executing",
                    "terminal": "unknown"
                }),
            )?;
        }
        record(
            events,
            "owner.released",
            effect_id,
            json!({
                "protocolVersion": 2,
                "reason": "executed_unknown_attested_abandon",
                "terminal": "unknown",
                "attestation": "abandon_unobserved_execution"
            }),
        )?;
        let after = rebuild(events)?;
        let mut value = status_json(after);
        value["released"] = json!(true);
        value["clearedExecutedUnknown"] = json!(true);
        value["effectId"] = json!(effect_id);
        return Ok(value);
    }
    if mode == "executed_unknown_observe_settle" {
        if attestation != Some("independent_postimage_proves_success") {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: owner recovery refused for {effect_id}: observe-settle requires attestation=independent_postimage_proves_success"
            ));
        }
        let phase = state.unresolved.get(effect_id).map(String::as_str);
        if phase != Some("executing") && phase != Some("UNKNOWN") {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: owner recovery refused for {effect_id}: observe-settle needs phase executing or UNKNOWN (got {})",
                phase.unwrap_or("none")
            ));
        }
        let replay_params = replay_params.ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: owner observe-settle requires replay effect.execute params (sandboxRoot + dispatch)".to_string()
        })?;
        let sandbox_root = replay_params
            .get("sandboxRoot")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: owner observe-settle requires sandboxRoot".to_string()
            })?;
        let dispatch = replay_params.get("dispatch").cloned().ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: owner observe-settle requires dispatch".to_string()
        })?;
        let replay = json!({
            "effectId": effect_id,
            "sandboxRoot": sandbox_root,
            "dispatch": dispatch,
        });
        let replay_digest = crate::canon::sha256_hex(&crate::canon::canonical_json(&replay));
        let (args_digest, dispatch_kind, guard_lease_id, guard_lease_ids) =
            prepare_row_for(events, effect_id)?;
        if replay_digest != args_digest {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: owner observe-settle replay params digest mismatch for {effect_id}"
            ));
        }
        let kind = dispatch
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        if kind != dispatch_kind.to_ascii_lowercase() {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: owner observe-settle dispatch kind mismatch for {effect_id}"
            ));
        }
        let observed = match kind.as_str() {
            "fs.write" => effect_host::observe_intended_fs_write_settlement(&replay)?,
            "fs.edit" => effect_host::observe_intended_fs_edit_settlement(&replay)?,
            "fs.delete" => effect_host::observe_intended_fs_delete_settlement(&replay)?,
            "fs.rename" => effect_host::observe_intended_fs_rename_settlement(&replay)?,
            "fs.batch" => effect_host::observe_intended_fs_batch_settlement(&replay)?,
            "shell.exec" => effect_host::observe_intended_shell_exec_settlement(&replay)?,
            "git.commit" => effect_host::observe_intended_git_commit_settlement(&replay)?,
            _ => {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: owner observe-settle for {effect_id} supports fs.write, fs.edit, fs.delete, fs.rename, fs.batch, git.commit, reduced shell FS postimage settle, and caller-asserted read-only shell.exec only (got {kind})"
                ));
            }
        };
        if observed.get("verdict").and_then(Value::as_str) != Some("settled")
            || observed.get("resultDigestStable").and_then(Value::as_bool) != Some(true)
        {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: owner observe-settle for {effect_id}: disk does not independently prove dispatch intent"
            ));
        }
        let settle_meta = record_settled_owner_effect(
            events,
            receipts,
            state_dir,
            effect_id,
            &kind,
            &replay,
            &observed,
            &args_digest,
            &guard_lease_id,
            &guard_lease_ids,
            Some((mode, attestation.unwrap_or(""))),
        )?;
        let after = rebuild(events)?;
        let mut value = status_json(after);
        value["settled"] = json!(true);
        value["observedRecovery"] = json!(true);
        value["effectId"] = json!(effect_id);
        value["ownerReceiptId"] = settle_meta["ownerReceiptId"].clone();
        value["terminal"] = settle_meta["terminal"].clone();
        return Ok(value);
    }
    if mode != "prepare_only" {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: effect.owner.recover.mode {mode:?} unknown; expected prepare_only, executed_unknown_abandon, or executed_unknown_observe_settle"
        ));
    }
    if !state.prepare_v2.contains(effect_id)
        || state.unresolved.get(effect_id).map(String::as_str) != Some("prepared")
    {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: owner recovery refused for {effect_id}: execution may have started, effect is UNKNOWN, or record predates v2"
        ));
    }
    record(
        events,
        "owner.released",
        effect_id,
        json!({
            "protocolVersion": 2,
            "reason": "prepare_only_no_execute_marker",
            "terminal": "interrupted"
        }),
    )?;
    let after = rebuild(events)?;
    let mut value = status_json(after);
    value["released"] = json!(true);
    value["effectId"] = json!(effect_id);
    Ok(value)
}

pub fn verify(events: &EventLog, receipts: &Receipts, state_dir: &Path) -> Result<Value, String> {
    let _lock = OwnerLock::acquire(state_dir)?;
    let state = rebuild(events)?;
    let receipt_state = receipts.verify()?;
    if !receipt_state.ok {
        return Err("HZ_PRECONDITION_FAILED: owner cannot verify broken receipt chain".into());
    }
    verify_settlement_receipt_links(events, receipts)?;
    let history = crate::effect_history::verify_history(
        state_dir,
        &events.read(STREAM, None, None)?,
        state.unresolved.len(),
    );
    if history["failures"]
        .as_array()
        .is_some_and(|rows| !rows.is_empty())
    {
        return Err(
            "HZ_PRECONDITION_FAILED: historical postimage archive verification failed".into(),
        );
    }
    Ok(json!({
        "ok": true,
        "historicalArchivedChecked": history["checked"],
        "historicalLegacyUnverifiable": history["legacyUnverifiable"],
        "events": state.count,
        "unresolved": state.unresolved.len(),
        "blocked": !state.unresolved.is_empty(),
        "receiptsVerified": receipt_state.count,
    }))
}

pub fn is_mutating(params: &Value) -> bool {
    let kind = params
        .get("dispatch")
        .and_then(|d| d.get("kind"))
        .and_then(Value::as_str)
        .unwrap_or("");
    matches!(
        kind.to_ascii_lowercase().as_str(),
        "fs.write"
            | "fs.edit"
            | "fs.delete"
            | "fs.rename"
            | "fs.batch"
            | "shell.exec"
            | "hook.exec"
            | "mcp.invoke"
            | "home.write"
            | "git.commit"
            | "sqlite.exec"
    )
}

/// A caller's arbitrary sandboxRoot is never proof of permission to
/// rewrite the kernel's own OwnerLog, receipt chain, lockfile or policy.
/// Resolve all file targets symlink-aware; check BOTH rename endpoints.
/// Refuse unreadable walks before creating an owner prepare row.
fn refuse_one_kernel_state_path(
    state_dir: &Path,
    root: &Path,
    raw: &str,
    allow_compaction_ledger: bool,
) -> Result<(), String> {
    let raw_path = Path::new(raw);
    let candidate = if raw_path.is_absolute() {
        raw_path.to_path_buf()
    } else {
        root.join(raw_path)
    };
    let resolved = crate::guard::lexical_resolve(&candidate)
        .ok_or_else(|| "HZ_PRECONDITION_FAILED: mutation target cannot be resolved".to_string())?;
    let state_resolved = crate::guard::lexical_resolve(state_dir).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: kernel state directory cannot be resolved".to_string()
    })?;
    // Rulings 1370/1378: single fs.write may land the TS-owned compaction
    // ledger / chain head and spawn ledger at the state root;
    // fs.batch/fs.rename/git.commit may not.
    let ledger_leaf = resolved
        .parent()
        .is_some_and(|parent| parent == state_resolved.as_path())
        && resolved
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|name| {
                if cfg!(windows) {
                    name.eq_ignore_ascii_case("compactions.jsonl")
                        || name.eq_ignore_ascii_case("compactions.jsonl.head")
                        || name.eq_ignore_ascii_case("spawns.jsonl")
                } else {
                    name == "compactions.jsonl"
                        || name == "compactions.jsonl.head"
                        || name == "spawns.jsonl"
                }
            });
    if allow_compaction_ledger && ledger_leaf {
        return Ok(());
    }
    if resolved == state_resolved
        || resolved.starts_with(&state_resolved)
        || state_resolved.starts_with(&resolved)
    {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: kernel-state-protected: {} overlaps protected kernel state",
            raw
        ));
    }
    Ok(())
}

fn refuse_kernel_state_target(state_dir: &Path, params: &Value, kind: &str) -> Result<(), String> {
    let sandbox = params
        .get("sandboxRoot")
        .and_then(Value::as_str)
        .unwrap_or("");
    let root = Path::new(sandbox);
    if kind == "hook.exec" {
        if let Some(cwd) = params
            .get("dispatch")
            .and_then(|v| v.get("spec"))
            .and_then(|v| v.get("cwd"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            let candidate = if Path::new(cwd).is_absolute() {
                Path::new(cwd).to_path_buf()
            } else {
                root.join(cwd)
            };
            let resolved = crate::guard::lexical_resolve(&candidate).ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: hook.exec cwd cannot be resolved".to_string()
            })?;
            let state_resolved = crate::guard::lexical_resolve(state_dir).ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: kernel state directory cannot be resolved".to_string()
            })?;
            if resolved == state_resolved || resolved.starts_with(&state_resolved) {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: kernel-state-protected: hook.exec cwd {} overlaps protected kernel state",
                    cwd
                ));
            }
        }
        return Ok(());
    }
    if kind == "mcp.invoke" {
        // Refuse any path-like argument in mcp.invoke targeting the kernel state directory.
        let state_resolved = crate::guard::lexical_resolve(state_dir).ok_or_else(|| {
            "HZ_PRECONDITION_FAILED: kernel state directory cannot be resolved".to_string()
        })?;
        let state_str = state_resolved.to_string_lossy();
        let state_raw = state_dir.to_string_lossy();
        if let Some(args) = params
            .get("dispatch")
            .and_then(|v| v.get("spec"))
            .and_then(|v| v.get("args"))
        {
            let serialized = args.to_string();
            if (!state_str.is_empty() && serialized.contains(state_str.as_ref()))
                || (!state_raw.is_empty() && serialized.contains(state_raw.as_ref()))
                || serialized.contains(".hz/state/kernel")
                || serialized.contains(".hzcode/kernel")
            {
                return Err(
                    "HZ_PRECONDITION_FAILED: kernel-state-protected: mcp.invoke args reference protected kernel state"
                        .to_string(),
                );
            }
        }
        return Ok(());
    }
    if kind == "fs.batch" {
        let ops = crate::effect_host::parse_fs_batch_write_ops(params)?;
        for op in ops {
            let op_kind = op.get("kind").and_then(Value::as_str).unwrap_or("");
            if op_kind.eq_ignore_ascii_case("fs.rename") {
                for field in ["from", "to"] {
                    let raw = op
                        .get(field)
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| {
                            format!("HZ_PRECONDITION_FAILED: missing mutation target {field}")
                        })?;
                    refuse_one_kernel_state_path(state_dir, root, raw, false)?;
                }
                continue;
            }
            let raw = op
                .get("path")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    "HZ_PRECONDITION_FAILED: missing mutation target path".to_string()
                })?;
            refuse_one_kernel_state_path(state_dir, root, raw, false)?;
        }
        return Ok(());
    }
    if kind == "git.commit" {
        for (raw, _sha) in crate::effect_host::parse_git_commit_files(params)? {
            refuse_one_kernel_state_path(state_dir, root, &raw, false)?;
        }
        return Ok(());
    }
    let spec = params.get("dispatch").and_then(|v| v.get("spec"));
    let fields: &[&str] = if kind == "fs.rename" {
        &["from", "to"]
    } else {
        &["path"]
    };
    for field in fields {
        let Some(raw) = spec
            .and_then(|v| v.get(*field))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: missing mutation target {field}"
            ));
        };
        refuse_one_kernel_state_path(state_dir, root, raw, kind == "fs.write")?;
    }
    Ok(())
}

/// Without verified product network/FS confinement, raw kernel shell.exec
/// cannot be an arbitrary-program bypass. Only known output-only programs and
/// the reduced FS argv shapes (**669**/**686**) are accepted; scripts, interpreters,
/// git, curl and user binaries refuse.
fn refuse_unconfined_shell(params: &Value) -> Result<(), String> {
    let argv_arr = params
        .get("dispatch")
        .and_then(|v| v.get("spec"))
        .and_then(|v| v.get("argv"))
        .and_then(Value::as_array);
    if let Some(argv_val) = argv_arr {
        let argv: Vec<String> = argv_val
            .iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect();
        if crate::effect_evidence::parse_reduced_shell_fs_mutate_argv(&argv).is_some() {
            return Ok(());
        }
    }
    let program = argv_arr
        .and_then(|v| v.first())
        .and_then(Value::as_str)
        .unwrap_or("");
    const SAFE: &[&str] = &[
        "echo",
        "/bin/echo",
        "/usr/bin/echo",
        "true",
        "/bin/true",
        "/usr/bin/true",
        "false",
        "/bin/false",
        "/usr/bin/false",
        "pwd",
        "/bin/pwd",
        "/usr/bin/pwd",
    ];
    if !SAFE.contains(&program) {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: unconfined shell.exec program {:?} refused by kernel; routed egress and filesystem confinement are not proven",
            program
        ));
    }
    Ok(())
}

/// Product SQLite files the runtime owns: canonical `.hz/state/<name>.db`
/// and legacy `.hzcode/db.sqlite` (or `.hzcode/<name>.db`). Not `app.db`.
fn workspace_product_sqlite_db(root: &Path, resolved: &Path) -> bool {
    let Some(name) = resolved.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let product_file = name == "db.sqlite" || name.ends_with(".db");
    if !product_file {
        return false;
    }
    let Some(parent) = resolved.parent() else {
        return false;
    };
    parent == root.join(".hz").join("state") || parent == root.join(".hzcode")
}

/// Authorize an effect *inside* the same owner admission lock as execute
/// and settlement. A caller's previous guard.check result (or claimed leaseId)
/// is not authority: it may be stale, consumed, or minted in another process.
///
/// The existing Guard vocabulary has one mutating file kind, fs.write. Edits,
/// deletes and both rename endpoints map to that kind; inventing fs.edit or
/// fs.rename would make malformed policy rules silently inapplicable.
/// A shell request checks the exact argv-derived target as shell.exec, even
/// though its present kernel implementation permits only output-only commands.
/// No ask/deny ever creates a durable prepare or executes a primitive.
fn authorize_direct_effect(
    guard: &Guard,
    params: &Value,
    kind: &str,
    guard_scope: &str,
) -> Result<Vec<String>, String> {
    let session_id = params
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let mut targets: Vec<(String, String)> = Vec::new();
    let mut sqlite_product_state = false;
    if kind == "mcp.invoke" {
        let spec = params
            .get("dispatch")
            .and_then(|v| v.get("spec"))
            .ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: mcp.invoke authorization requires spec".to_string()
            })?;
        let server_id = spec
            .get("serverId")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: mcp.invoke authorization requires non-empty serverId"
                    .to_string()
            })?;
        let list_only = spec
            .get("listOnly")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let tool_name = if list_only {
            spec.get("toolName")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("*list*")
        } else {
            spec.get("toolName")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| {
                    "HZ_PRECONDITION_FAILED: mcp.invoke authorization requires non-empty toolName"
                        .to_string()
                })?
        };
        targets.push((
            "mcp.invoke".to_string(),
            format!("{server_id}:{tool_name}"),
        ));
    } else if kind == "shell.exec" || kind == "hook.exec" {
        let _root = params
            .get("sandboxRoot")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                format!("HZ_PRECONDITION_FAILED: {kind} authorization requires sandboxRoot")
            })?;
        let argv = params
            .get("dispatch")
            .and_then(|v| v.get("spec"))
            .and_then(|v| v.get("argv"))
            .and_then(Value::as_array)
            .ok_or_else(|| {
                format!("HZ_PRECONDITION_FAILED: {kind} authorization requires argv")
            })?;
        if argv.is_empty() || argv.iter().any(|v| v.as_str().is_none_or(str::is_empty)) {
            return Err(format!("HZ_PRECONDITION_FAILED: {kind} authorization argv invalid"));
        }
        let target = argv
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" ");
        targets.push(("shell.exec".to_string(), target));
    } else if kind == "fs.batch" {
        let root = params
            .get("sandboxRoot")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: effect.execute sandboxRoot required for authorization"
                    .to_string()
            })?;
        let root = Path::new(root);
        let ops = crate::effect_host::parse_fs_batch_write_ops(params)?;
        for op in ops {
            let op_kind = op.get("kind").and_then(Value::as_str).unwrap_or("");
            // Guard vocabulary only knows fs.write for file mutations; edit/
            // delete/rename endpoints map to that kind (same as single-op path).
            let fields: &[&str] = if op_kind.eq_ignore_ascii_case("fs.rename") {
                &["from", "to"]
            } else {
                &["path"]
            };
            for field in fields {
                let raw = op
                    .get(*field)
                    .and_then(Value::as_str)
                    .filter(|v| !v.is_empty())
                    .ok_or_else(|| {
                        format!("HZ_PRECONDITION_FAILED: mutation authorization missing {field}")
                    })?;
                let path = Path::new(raw);
                let candidate = if path.is_absolute() {
                    path.to_path_buf()
                } else {
                    root.join(path)
                };
                if !crate::guard::path_contained_in(root, &candidate) {
                    return Err(
                        "HZ_PRECONDITION_FAILED: Guard mutation target path outside sandboxRoot"
                            .into(),
                    );
                }
                let resolved = crate::guard::lexical_resolve(&candidate).ok_or_else(|| {
                    "HZ_PRECONDITION_FAILED: Guard target cannot resolve".to_string()
                })?;
                targets.push((
                    "fs.write".to_string(),
                    resolved.to_string_lossy().into_owned(),
                ));
            }
        }
    } else if kind == "git.commit" {
        // Guard vocabulary maps each pinned file to fs.write (batch precedent,
        // ruling 1304); the executor itself pins digests + containment again.
        let root = params
            .get("sandboxRoot")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: effect.execute sandboxRoot required for authorization"
                    .to_string()
            })?;
        let root = Path::new(root);
        for (raw, _sha) in crate::effect_host::parse_git_commit_files(params)? {
            let candidate = root.join(&raw);
            if !crate::guard::path_contained_in(root, &candidate) {
                return Err(
                    "HZ_PRECONDITION_FAILED: Guard mutation target path outside sandboxRoot".into(),
                );
            }
            let resolved = crate::guard::lexical_resolve(&candidate)
                .ok_or_else(|| "HZ_PRECONDITION_FAILED: Guard target cannot resolve".to_string())?;
            targets.push((
                "fs.write".to_string(),
                resolved.to_string_lossy().into_owned(),
            ));
        }
    } else if kind == "sqlite.exec" {
        let root = params
            .get("sandboxRoot")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: effect.execute sandboxRoot required for authorization"
                    .to_string()
            })?;
        let root = Path::new(root);
        let spec = params
            .get("dispatch")
            .and_then(|v| v.get("spec"))
            .ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: sqlite.exec authorization requires spec".to_string()
            })?;
        let raw = spec
            .get("path")
            .and_then(Value::as_str)
            .filter(|v| !v.is_empty())
            .ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: mutation authorization missing path".to_string()
            })?;
        let path = Path::new(raw);
        let candidate = if path.is_absolute() {
            path.to_path_buf()
        } else {
            root.join(path)
        };
        if !crate::guard::path_contained_in(root, &candidate) {
            return Err(
                "HZ_PRECONDITION_FAILED: Guard mutation target path outside sandboxRoot".into(),
            );
        }
        let resolved = crate::guard::lexical_resolve(&candidate)
            .ok_or_else(|| "HZ_PRECONDITION_FAILED: Guard target cannot resolve".to_string())?;
        targets.push((
            "sqlite.exec".to_string(),
            resolved.to_string_lossy().into_owned(),
        ));
        // Product stores live under `.hz/state` or legacy `.hzcode`. With no
        // sqlite.exec rule, admit those the same way as an in-workspace
        // fs.write (default allow). Arbitrary `app.db` stays sqlite.exec-only.
        sqlite_product_state = workspace_product_sqlite_db(root, &resolved);
    } else {
        let root = params
            .get("sandboxRoot")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: effect.execute sandboxRoot required for authorization"
                    .to_string()
            })?;
        let root = Path::new(root);
        let spec = params
            .get("dispatch")
            .and_then(|v| v.get("spec"))
            .ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: file authorization requires spec".to_string()
            })?;
        let fields: &[&str] = if kind == "fs.rename" {
            &["from", "to"]
        } else {
            &["path"]
        };
        for field in fields {
            let raw = spec
                .get(field)
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
                .ok_or_else(|| {
                    format!("HZ_PRECONDITION_FAILED: mutation authorization missing {field}")
                })?;
            let path = Path::new(raw);
            let candidate = if path.is_absolute() {
                path.to_path_buf()
            } else {
                root.join(path)
            };
            // Never send a lexical escape or an unresolvable symlink walk to
            // policy as "workspace". The Guard decision is in addition to,
            // not a substitute for, the actual primitive's containment check.
            if !crate::guard::path_contained_in(root, &candidate) {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: Guard mutation target {field} outside sandboxRoot"
                ));
            }
            let resolved = crate::guard::lexical_resolve(&candidate)
                .ok_or_else(|| "HZ_PRECONDITION_FAILED: Guard target cannot resolve".to_string())?;
            targets.push((
                "fs.write".to_string(),
                resolved.to_string_lossy().into_owned(),
            ));
        }
    }
    if targets.len() > 1 {
        return guard.authorize_targets_atomic(&targets, guard_scope, session_id);
    }
    let mut admitted_leases = Vec::new();
    for (guard_kind, target) in targets {
        let mut decision = guard
            .check(
                &GuardAction {
                    kind: guard_kind.clone(),
                    target: target.clone(),
                },
                Some(guard_scope),
                &[],
                session_id,
            )
            .map_err(|e| format!("HZ_PRECONDITION_FAILED: Guard policy invalid: {e}"))?;
        if decision.decision != "ask" {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: Guard {}: {}",
                decision.decision, decision.reason
            ));
        }
        let missing_lease = decision
            .lease_id
            .as_ref()
            .filter(|s| !s.is_empty())
            .is_none();
        if missing_lease
            && guard_kind == "sqlite.exec"
            && sqlite_product_state
            && decision.reason.contains("no allow rule")
        {
            decision = guard
                .check(
                    &GuardAction {
                        kind: "fs.write".to_string(),
                        target: target.clone(),
                    },
                    Some("workspace"),
                    &[],
                    session_id,
                )
                .map_err(|e| format!("HZ_PRECONDITION_FAILED: Guard policy invalid: {e}"))?;
            if decision.decision != "ask" {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: Guard {}: {}",
                    decision.decision, decision.reason
                ));
            }
        }
        let Some(lease_id) = decision.lease_id.filter(|s| !s.is_empty()) else {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: Guard {}: {}",
                decision.decision, decision.reason
            ));
        };
        admitted_leases.push(lease_id);
    }
    Ok(admitted_leases)
}

/// The kernel's durable five-step mutation seam. The OS lock is held across
/// the entire effect, independent postimage/digest observation and settlement.
/// A crash after prepare leaves a durably observable unresolved record; all
/// later kernel-owned mutations refuse until independently reconciled.
#[allow(dead_code)]
pub fn execute(
    events: &EventLog,
    receipts: &Receipts,
    state_dir: &Path,
    params: &Value,
    guard: &Guard,
    ledger: &mut HermeticEffectLedger,
) -> Result<Value, String> {
    execute_with_scope(events, receipts, state_dir, params, guard, ledger, "workspace")
}

pub fn execute_with_scope(
    events: &EventLog,
    receipts: &Receipts,
    state_dir: &Path,
    params: &Value,
    guard: &Guard,
    ledger: &mut HermeticEffectLedger,
    guard_scope: &str,
) -> Result<Value, String> {
    if !is_mutating(params) {
        return effect_host::execute_params(params, ledger);
    }
    let id = params
        .get("effectId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "effect.execute.effectId must be a non-empty string".to_string())?;
    // The kernel primitive accepts case-insensitive names: owner admission
    // MUST normalize in the identical way, or FS.WRITE bypasses the lock.
    let canonical_kind = params
        .get("dispatch")
        .and_then(|d| d.get("kind"))
        .and_then(Value::as_str)
        .ok_or_else(|| "effect.execute.dispatch.kind must be a non-empty string".to_string())?
        .to_ascii_lowercase();
    let kind = canonical_kind.as_str();
    // Do not create a pending row for a known ineligible shape: there is no
    // eligible kernel execute path, and the pure Rust dispatcher will refuse it.
    if (kind == "hook.exec" || kind == "mcp.invoke") && !effect_host::kernel_extended_enabled() {
        return effect_host::execute_params(params, ledger);
    }
    if kind != "mcp.invoke"
        && params
            .get("sandboxRoot")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .is_none()
    {
        if kind == "hook.exec" {
            return Err(
                "HZ_PRECONDITION_FAILED: effect.execute hook.exec requires non-empty sandboxRoot"
                    .to_string(),
            );
        }
        return effect_host::execute_params(params, ledger);
    }
    // Structural kernel state protection and unconfined shell refusal are
    // authorization prerequisites, not post-execution observations.
    if kind == "shell.exec" {
        refuse_unconfined_shell(params)?;
    } else if kind == "hook.exec" {
        refuse_kernel_state_target(state_dir, params, kind)?;
        // hooks.json under EXTENDED runs user argv through hz-sandbox-exec
        // (**984**). Without a wrap helper, keep the SAFE-program refuse so
        // bare bash/node cannot bypass confinement honesty.
        if !effect_host::hook_exec_sandbox_wrap_available() {
            refuse_unconfined_shell(params)?;
        }
    } else {
        refuse_kernel_state_target(state_dir, params, kind)?;
    }

    let _lock = OwnerLock::acquire(state_dir)?;
    let entry_fp = DiskCheckpointFingerprint::capture(state_dir);
    let mut state = if let Some(cached) = lookup_verified_owner_cache(state_dir, &entry_fp) {
        if !cached.unresolved.is_empty() {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: OwnerLog UNKNOWN: {} unresolved effect(s); mutation denied",
                cached.unresolved.len(),
            ));
        }
        if cached.seen.contains(id) {
            return Err(
                "HZ_PRECONDITION_FAILED: duplicate EffectHost effectId (replay cannot execute twice)"
                    .into(),
            );
        }
        cached
    } else {
        let rebuilt = rebuild(events)?;
        if !rebuilt.unresolved.is_empty() {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: OwnerLog UNKNOWN: {} unresolved effect(s); mutation denied",
                rebuilt.unresolved.len(),
            ));
        }
        if rebuilt.seen.contains(id) {
            return Err(
                "HZ_PRECONDITION_FAILED: duplicate EffectHost effectId (replay cannot execute twice)"
                    .into(),
            );
        }
        let receipt_verify = receipts.verify()?;
        if !receipt_verify.ok {
            return Err("HZ_PRECONDITION_FAILED: receipt chain broken; mutation denied".into());
        }
        verify_settlement_receipt_links(events, receipts)?;
        store_verified_owner_cache(state_dir, entry_fp, rebuilt.clone());
        rebuilt
    };
    // A stale Bun patch/AST projection must be rejected BEFORE durable prepare,
    // so an ineligible preimage cannot poison OwnerLog with a fake UNKNOWN.
    effect_host::verify_expected_preimage(params, kind)?;
    // This Guard policy decision is made under the same cross-process lock
    // as prepare→execute→observe→settle. A separate caller-supplied guard.check
    // answer or leaseId is NEVER trusted as evidence of permission.
    let guard_lease_ids = authorize_direct_effect(guard, params, kind, guard_scope)?;
    // Legacy receipt v1 hashes at most one leaseId. Preserve its terminal
    // field, but record ALL consumed approval leases in the hashed OwnerLog
    // prepare/settle rows (rename can require two distinct approvals).
    let guard_lease_id = guard_lease_ids.last().cloned();
    // Hash a canonical projection of `{effectId, sandboxRoot, dispatch}` so
    // session-scoped `execute` (which carries `sessionId`) matches `recover`
    // replay digest verification identically.
    let canonical_args = json!({
        "effectId": id,
        "sandboxRoot": params.get("sandboxRoot").cloned().unwrap_or(Value::Null),
        "dispatch": params.get("dispatch").cloned().unwrap_or(Value::Null),
    });
    let args_digest = crate::canon::sha256_hex(&crate::canon::canonical_json(&canonical_args));
    // Invalidate before mutating disk so any crash/error before clean settlement
    // forces a full fail-closed rebuild on the next admission.
    invalidate_verified_owner_cache(state_dir);
    record(
        events,
        "owner.prepare",
        id,
        json!({
            "dispatchKind": kind,
            "argsDigest": args_digest,
            "protocolVersion": 2,
            "guardDecision": "ask",
            "guardLeaseId": guard_lease_id,
            "guardLeaseIds": guard_lease_ids,
        }),
    )?;
    state.seen.insert(id.to_string());
    state.prepare_v2.insert(id.to_string());
    state.unresolved.insert(id.to_string(), "prepared".into());
    state.count += 1;

    // Debug-only deterministic crash injection after durable prepare. The
    // kernel exits without running destructors or writing a settlement, while
    // the OS releases the cross-process flock. Release builds omit this hook.
    #[cfg(debug_assertions)]
    if std::env::var("HZ_EFFECT_OWNER_FAULT_AFTER_PREPARE")
        .ok()
        .as_deref()
        == Some("1")
    {
        std::process::exit(86);
    }

    // The only boundary after which any mutation may occur. If the process
    // dies with this marker, independent replay must remain UNKNOWN even if
    // the disk happens to resemble the preimage (ABA cannot be ruled out).
    record(
        events,
        "owner.executing",
        id,
        json!({ "protocolVersion": 2 }),
    )?;
    state.unresolved.insert(id.to_string(), "executing".into());
    state.count += 1;
    #[cfg(debug_assertions)]
    if std::env::var("HZ_EFFECT_OWNER_FAULT_AFTER_EXECUTING")
        .ok()
        .as_deref()
        == Some("1")
    {
        std::process::exit(87);
    }

    let result = effect_host::execute_params(params, ledger);
    #[cfg(debug_assertions)]
    if std::env::var("HZ_EFFECT_OWNER_FAULT_BEFORE_OWNER_SETTLE")
        .ok()
        .as_deref()
        == Some("1")
    {
        if let Ok(ref out) = result {
            if out.get("verdict").and_then(Value::as_str) == Some("settled")
                && out.get("resultDigestStable").and_then(Value::as_bool) == Some(true)
            {
                std::process::exit(88);
            }
        }
    }
    match result {
        Ok(mut out)
            if out.get("verdict").and_then(Value::as_str) == Some("settled")
                && out.get("resultDigestStable").and_then(Value::as_bool) == Some(true) =>
        {
            let settle_meta = record_settled_owner_effect(
                events,
                receipts,
                state_dir,
                id,
                kind,
                params,
                &out,
                &args_digest,
                &json!(guard_lease_id),
                &json!(guard_lease_ids),
                None,
            )?;
            state.unresolved.remove(id);
            state.count += 1;
            let settled_fp = DiskCheckpointFingerprint::capture(state_dir);
            store_verified_owner_cache(state_dir, settled_fp, state);
            out["ownerReceiptId"] = settle_meta["ownerReceiptId"].clone();
            out["ownerReceiptSeq"] = settle_meta["ownerReceiptSeq"].clone();
            out["ownerResultDigest"] = settle_meta["ownerResultDigest"].clone();
            out["ownerLogSettled"] = json!(true);
            if let Some(lease_id) = &guard_lease_id {
                out["ownerGuardLeaseId"] = json!(lease_id);
            }
            out["ownerGuardLeaseIds"] = json!(guard_lease_ids);
            Ok(out)
        }
        Ok(out) => {
            record(
                events,
                "owner.unknown",
                id,
                json!({"cause": "missing_or_unstable_independent_observation", "terminal": "unknown"}),
            )?;
            Ok(out)
        }
        Err(error) => {
            // Even if the tool claims failure, the kernel cannot prove it never
            // changed disk before the error. A terminal UNKNOWN blocks replay.
            record(
                events,
                "owner.unknown",
                id,
                json!({"cause": "execute_error", "terminal": "unknown"}),
            )?;
            Err(error)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::eventlog::AnchorConfig;
    #[test]
    fn tamper_and_unpaired_owner_rows_are_never_clean() {
        let root = std::env::temp_dir().join(format!("hz-owner-unit-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let events = EventLog::new_with_anchor(&root, AnchorConfig::default());
        assert_eq!(status(&events, &root).unwrap()["blocked"], false);
        record(&events, "owner.prepare", "pending", json!({})).unwrap();
        let receipts = Receipts::new_with_anchor(&root, AnchorConfig::default(), None);
        // Legacy v1 had no "executing" marker, so an unpaired preparation
        // might ALREADY have executed: it cannot be released as clean.
        let refused = recover(&events, &receipts, &root, "pending", None, None, None).unwrap_err();
        assert!(refused.contains("execution may have started"), "{refused}");
        assert_eq!(status(&events, &root).unwrap()["recoverableIds"], json!([]));
        assert_eq!(status(&events, &root).unwrap()["unresolved"], 1);
        assert_eq!(status(&events, &root).unwrap()["blocked"], true);
        record(&events, "owner.settled", "pending", json!({})).unwrap();
        assert_eq!(status(&events, &root).unwrap()["blocked"], false);
        record(&events, "owner.settled", "pending", json!({})).unwrap();
        assert!(status(&events, &root).is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn session_scoped_prepare_digest_matches_recover_observe_settle() {
        let root = std::env::temp_dir().join(format!(
            "hz-owner-session-recover-{}",
            uuid::Uuid::new_v4()
        ));
        let sandbox = root.join("ws");
        fs::create_dir_all(&sandbox).unwrap();
        let events = EventLog::new_with_anchor(&root, AnchorConfig::default());
        let receipts = Receipts::new_with_anchor(&root, AnchorConfig::default(), None);

        // Simulate a session-scoped execute that crashed in `executing` after
        // writing the intended file to disk.
        let dispatch = json!({
            "kind": "fs.write",
            "spec": { "path": "hello.txt", "text": "world" }
        });
        let exec_params = json!({
            "effectId": "eff-sess-1",
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": dispatch,
            "sessionId": "session-abc"
        });
        let canonical_args = json!({
            "effectId": "eff-sess-1",
            "sandboxRoot": exec_params["sandboxRoot"],
            "dispatch": exec_params["dispatch"],
        });
        let args_digest =
            crate::canon::sha256_hex(&crate::canon::canonical_json(&canonical_args));
        record(
            &events,
            "owner.prepare",
            "eff-sess-1",
            json!({
                "dispatchKind": "fs.write",
                "argsDigest": args_digest,
                "protocolVersion": 2,
                "guardDecision": "allow",
                "guardLeaseId": Value::Null,
                "guardLeaseIds": []
            }),
        )
        .unwrap();
        record(
            &events,
            "owner.executing",
            "eff-sess-1",
            json!({ "protocolVersion": 2 }),
        )
        .unwrap();
        fs::write(sandbox.join("hello.txt"), b"world").unwrap();

        let replay = json!({
            "sandboxRoot": sandbox.to_string_lossy(),
            "dispatch": exec_params["dispatch"],
        });
        let settled = recover(
            &events,
            &receipts,
            &root,
            "eff-sess-1",
            Some("executed_unknown_observe_settle"),
            Some("independent_postimage_proves_success"),
            Some(&replay),
        )
        .expect("session-scoped recover must match canonical argsDigest");
        assert_eq!(settled["settled"], json!(true));
        assert_eq!(status(&events, &root).unwrap()["blocked"], false);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn check_reconcile_barrier_reports_clean_and_blocked_states() {
        let root = std::env::temp_dir().join(format!(
            "hz-reconcile-barrier-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        fs::create_dir_all(&root).unwrap();

        let events = EventLog::new_with_anchor(&root, crate::eventlog::AnchorConfig::default());
        let receipts = Receipts::new_with_anchor(&root, crate::eventlog::AnchorConfig::default(), None);

        let clean = check_reconcile_barrier(&events, &receipts, &root).expect("clean barrier check");
        assert_eq!(clean["blocked"], json!(false));
        assert_eq!(clean["unresolvedCount"], json!(0));
        assert_eq!(clean["unresolvedIds"], json!([]));

        record(
            &events,
            "owner.prepare",
            "eff-barrier-1",
            json!({
                "dispatchKind": "fs.write",
                "argsDigest": "abc",
                "protocolVersion": 2,
                "guardDecision": "allow",
                "guardLeaseId": Value::Null,
                "guardLeaseIds": []
            }),
        )
        .unwrap();

        let blocked = check_reconcile_barrier(&events, &receipts, &root).expect("blocked barrier check");
        assert_eq!(blocked["blocked"], json!(true));
        assert_eq!(blocked["unresolvedCount"], json!(1));
        assert_eq!(blocked["unresolvedIds"], json!(["eff-barrier-1"]));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn extended_hook_exec_and_mcp_invoke_are_classified_mutating_and_require_guard() {
        let _env_guard = crate::effect_host::EXTENDED_ENV_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        assert!(is_mutating(&json!({
            "dispatch": { "kind": "hook.exec", "spec": { "argv": ["echo", "hi"] } }
        })));
        assert!(is_mutating(&json!({
            "dispatch": { "kind": "mcp.invoke", "spec": { "serverId": "s", "toolName": "t" } }
        })));

        let root = std::env::temp_dir().join(format!(
            "hz-owner-ext-guard-{}",
            uuid::Uuid::new_v4()
        ));
        let sandbox = root.join("ws");
        fs::create_dir_all(&sandbox).unwrap();
        let events = EventLog::new_with_anchor(&root, AnchorConfig::default());
        let receipts = Receipts::new_with_anchor(&root, AnchorConfig::default(), None);
        let guard = Guard::new(&root);
        let mut ledger = HermeticEffectLedger::default();

        std::env::set_var("HZ_EFFECT_HOST_KERNEL_EXTENDED", "1");

        // Without hz-sandbox-exec wrap, unconfined bash is refused before prepare.
        // With wrap available (**984**), the SAFE refuse is skipped and Guard still asks.
        let err_bash = execute(
            &events,
            &receipts,
            &root,
            &json!({
                "effectId": "eff-hook-unconfined",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "hook.exec", "spec": { "argv": ["bash", "-c", "id"] } }
            }),
            &guard,
            &mut ledger,
        )
        .unwrap_err();
        if effect_host::hook_exec_sandbox_wrap_available() {
            assert!(
                err_bash.contains("Guard ask") || err_bash.contains("denied"),
                "sandboxed hook.exec must still hit Guard: {err_bash}"
            );
            assert!(
                !err_bash.contains("unconfined"),
                "sandboxed hook.exec must not use unconfined refuse: {err_bash}"
            );
        } else {
            assert!(err_bash.contains("unconfined"), "{err_bash}");
        }

        // Allowed safe program without a Guard lease must fail closed at Guard::check (ask).
        let err_guard_hook = execute(
            &events,
            &receipts,
            &root,
            &json!({
                "effectId": "eff-hook-no-lease",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": { "kind": "hook.exec", "spec": { "argv": ["echo", "ok"] } }
            }),
            &guard,
            &mut ledger,
        )
        .unwrap_err();
        assert!(err_guard_hook.contains("Guard ask"), "{err_guard_hook}");

        // mcp.invoke without a Guard lease must fail closed at Guard::check (never bypass OwnerLock/Guard).
        let err_guard_mcp = execute(
            &events,
            &receipts,
            &root,
            &json!({
                "effectId": "eff-mcp-no-lease",
                "dispatch": {
                    "kind": "mcp.invoke",
                    "spec": { "serverId": "srv-1", "toolName": "do_thing" }
                }
            }),
            &guard,
            &mut ledger,
        )
        .unwrap_err();
        assert!(err_guard_mcp.contains("Guard ask"), "{err_guard_mcp}");

        std::env::remove_var("HZ_EFFECT_HOST_KERNEL_EXTENDED");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn checkpoint_cache_accelerates_incremental_mutations_and_fails_closed_on_tamper() {
        let root = std::env::temp_dir().join(format!(
            "hz-owner-checkpoint-{}",
            uuid::Uuid::new_v4()
        ));
        let state = root.join("state");
        let sandbox = root.join("ws");
        fs::create_dir_all(&state).unwrap();
        fs::create_dir_all(&sandbox).unwrap();
        let events = EventLog::new_with_anchor(&state, AnchorConfig::default());
        let receipts = Receipts::new_with_anchor(&state, AnchorConfig::default(), None);
        let guard = Guard::new(&state);
        let mut ledger = HermeticEffectLedger::default();

        let hits_before = verified_owner_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .hits;

        for i in 0..25usize {
            let out = execute(
                &events,
                &receipts,
                &state,
                &json!({
                    "effectId": format!("eff-inc-{i}"),
                    "sandboxRoot": sandbox.to_string_lossy(),
                    "dispatch": {
                        "kind": "fs.write",
                        "spec": {
                            "path": "counter.txt",
                            "text": format!("step-{i}\n")
                        }
                    }
                }),
                &guard,
                &mut ledger,
            )
            .expect("incremental mutation must settle");
            assert_eq!(out["verdict"], json!("settled"));
            assert_eq!(out["ownerLogSettled"], json!(true));
        }

        let hits_after = verified_owner_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .hits;
        assert!(
            hits_after - hits_before >= 24,
            "expected incremental checkpoint cache hits (>= 24), got {}",
            hits_after - hits_before
        );

        // Duplicate effectId must still be rejected while hitting the cache.
        let dup_err = execute(
            &events,
            &receipts,
            &state,
            &json!({
                "effectId": "eff-inc-0",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "fs.write",
                    "spec": { "path": "counter.txt", "text": "dup\n" }
                }
            }),
            &guard,
            &mut ledger,
        )
        .unwrap_err();
        assert!(dup_err.contains("duplicate EffectHost effectId"), "{dup_err}");

        // Full independent verify must agree with the incrementally cached state.
        let verified = verify(&events, &receipts, &state).expect("full verify");
        assert_eq!(verified["ok"], json!(true));
        assert_eq!(verified["events"], json!(25 * 3));

        // 1. Tampering with owner `.head` must invalidate cache and fail closed.
        let ohead = owner_head_path(&state);
        let orig_ohead = fs::read_to_string(&ohead).expect("owner head exists");
        fs::write(&ohead, format!(r#"{{"hash":"{}","seq":75}}"#, "0".repeat(64))).unwrap();
        let tamper_head_err = execute(
            &events,
            &receipts,
            &state,
            &json!({
                "effectId": "eff-after-head-tamper",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "fs.write",
                    "spec": { "path": "counter.txt", "text": "blocked\n" }
                }
            }),
            &guard,
            &mut ledger,
        )
        .unwrap_err();
        assert!(
            tamper_head_err.contains("HZ_PRECONDITION_FAILED"),
            "owner head tamper must fail closed: {tamper_head_err}"
        );
        fs::write(&ohead, orig_ohead).unwrap();

        // Re-warm cache with one valid mutation, then tamper with the owner log file.
        execute(
            &events,
            &receipts,
            &state,
            &json!({
                "effectId": "eff-rewarm-1",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "fs.write",
                    "spec": { "path": "counter.txt", "text": "rewarm\n" }
                }
            }),
            &guard,
            &mut ledger,
        )
        .expect("rewarm after restoring head");

        // 2. External append/corruption to `owner%3Aeffects.jsonl` changes file length,
        // invalidates cache, and fails closed.
        let olog = owner_log_path(&state);
        let orig_olog = fs::read_to_string(&olog).expect("owner log exists");
        fs::write(&olog, format!("{orig_olog}{{\"corrupt\":true}}\n")).unwrap();
        let tamper_log_err = execute(
            &events,
            &receipts,
            &state,
            &json!({
                "effectId": "eff-after-log-tamper",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "fs.write",
                    "spec": { "path": "counter.txt", "text": "blocked2\n" }
                }
            }),
            &guard,
            &mut ledger,
        )
        .unwrap_err();
        assert!(
            tamper_log_err.contains("HZ_PRECONDITION_FAILED"),
            "owner log tamper must fail closed: {tamper_log_err}"
        );
        fs::write(&olog, orig_olog).unwrap();

        // 3. Tampering with `receipts.jsonl.head` must invalidate cache and fail closed.
        execute(
            &events,
            &receipts,
            &state,
            &json!({
                "effectId": "eff-rewarm-2",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "fs.write",
                    "spec": { "path": "counter.txt", "text": "rewarm2\n" }
                }
            }),
            &guard,
            &mut ledger,
        )
        .expect("rewarm after restoring log");

        let rhead = receipt_head_path(&state);
        fs::write(&rhead, format!(r#"{{"hash":"{}","seq":27}}"#, "f".repeat(64))).unwrap();
        let tamper_rhead_err = execute(
            &events,
            &receipts,
            &state,
            &json!({
                "effectId": "eff-after-rhead-tamper",
                "sandboxRoot": sandbox.to_string_lossy(),
                "dispatch": {
                    "kind": "fs.write",
                    "spec": { "path": "counter.txt", "text": "blocked3\n" }
                }
            }),
            &guard,
            &mut ledger,
        )
        .unwrap_err();
        assert!(
            tamper_rhead_err.contains("HZ_PRECONDITION_FAILED"),
            "receipt head tamper must fail closed: {tamper_rhead_err}"
        );

        let _ = fs::remove_dir_all(&root);
    }
}
