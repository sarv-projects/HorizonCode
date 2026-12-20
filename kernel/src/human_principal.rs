//! Human vs parent-control attribution and Ed25519 cryptographic human-principal
//! verification on permission mints (rulings **682**, **719**, Wave A / Track A1).
//!
//! When a `guard.lease` or `guard.grant` request includes `humanSig`, the kernel
//! verifies the Ed25519 signature over `canonical_human_approval_payload(...)`,
//! enforces pinned public-key matching when configured, and rejects replayed
//! nonces via a bounded in-memory set (4096 entries). On success the minted
//! lease/grant is stamped `principal:"human"` and `principalVerified:true`.
//! Any invalid, tampered, or replayed signature fails closed.
//!
//! When `HZ_HUMAN_PRINCIPAL_STRICT=1`, unsigned `principal:"human"` claims and
//! unsigned parent-control mints are refused at the kernel boundary.
//!
//! Never shell-net `enforced`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use ring::signature::{UnparsedPublicKey, ED25519};
use serde_json::Value;
use uuid::Uuid;

use crate::os_file_lock::ExclusiveOsFileLock;

pub const HUMAN_APPROVAL_PRINCIPAL: &str = "human";
pub const PARENT_CONTROL_PRINCIPAL: &str = "parent";
pub const POLICY_ALLOW_PRINCIPAL: &str = "policy";
const HUMAN_PRINCIPAL_STRICT_ENV: &str = "HZ_HUMAN_PRINCIPAL_STRICT";
const HUMAN_PRINCIPAL_PUBKEY_ENV: &str = "HZ_HUMAN_PRINCIPAL_PUBKEY_HEX";
const REPLAY_NONCES_FILENAME: &str = ".human-replay-nonces.json";
const REPLAY_NONCES_LOCK_FILENAME: &str = ".human-replay-nonces.lock";
const REPLAY_LOCK_MAX_WAIT: Duration = Duration::from_secs(5);

/// Fixed 12-byte ASN.1 SubjectPublicKeyInfo (SPKI) DER prefix for Ed25519
/// (`302a300506032b6570032100`). Followed by the 32-byte raw public key.
const ED25519_SPKI_PREFIX: [u8; 12] = [
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
];
const MAX_REPLAY_NONCES: usize = 4096;
/// Maximum allowed clock skew / staleness for `humanIssuedAt` (+/- 5 minutes).
const MAX_ISSUED_AT_SKEW_MS: i64 = 5 * 60 * 1_000;

struct ReplayNonceCache {
    /// Maps consumed nonce -> issued_at_ms (Unix milliseconds).
    entries: HashMap<String, i64>,
    persist_path: Option<PathBuf>,
}

impl ReplayNonceCache {
    fn new() -> Self {
        Self {
            entries: HashMap::with_capacity(256),
            persist_path: None,
        }
    }

    fn contains(&self, nonce: &str) -> bool {
        self.entries.contains_key(nonce)
    }

    /// Prune nonces whose freshness window (`MAX_ISSUED_AT_SKEW_MS`) has elapsed.
    fn prune_expired(&mut self, now_ms: i64) {
        self.entries
            .retain(|_, issued_at_ms| now_ms.saturating_sub(*issued_at_ms) <= MAX_ISSUED_AT_SKEW_MS);
    }

    /// Insert a nonce with its `issued_at_ms`. Prunes expired nonces first when
    /// at capacity; if still at `MAX_REPLAY_NONCES` with live nonces, refuses
    /// fail-closed rather than evicting live nonces (A-28).
    fn insert_at(&mut self, nonce: String, issued_at_ms: i64, now_ms: i64) -> Result<(), String> {
        self.prune_expired(now_ms);
        if self.entries.contains_key(&nonce) {
            return Err(
                "HZ_PRECONDITION_FAILED: humanNonce already used (replayed human approval rejected)"
                    .to_string(),
            );
        }
        if self.entries.len() >= MAX_REPLAY_NONCES {
            return Err(
                "HZ_PRECONDITION_FAILED: replay nonce cache at capacity with live nonces; refusing new nonce"
                    .to_string(),
            );
        }
        self.entries.insert(nonce, issued_at_ms);
        Ok(())
    }

    fn lock_path_for(path: &Path) -> PathBuf {
        path.parent()
            .map(|p| p.join(REPLAY_NONCES_LOCK_FILENAME))
            .unwrap_or_else(|| PathBuf::from(REPLAY_NONCES_LOCK_FILENAME))
    }

    fn acquire_disk_lock(path: &Path) -> Result<ExclusiveOsFileLock, String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("cannot create {}: {}", parent.display(), e))?;
            crate::permm::private_dir(parent)
                .map_err(|e| format!("cannot secure {}: {}", parent.display(), e))?;
        }
        let lock_path = Self::lock_path_for(path);
        ExclusiveOsFileLock::acquire(&lock_path, REPLAY_LOCK_MAX_WAIT)
            .map_err(|e| format!("HZ_PRECONDITION_FAILED: cannot lock replay nonce store {}: {e}", lock_path.display()))
    }

    fn load_entries_from_disk(path: &Path, now_ms: i64) -> Result<HashMap<String, i64>, String> {
        let mut loaded = HashMap::with_capacity(256);
        if let Ok(meta) = std::fs::symlink_metadata(path) {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: replay nonce store {} must be a regular file",
                    path.display()
                ));
            }
            let text = std::fs::read_to_string(path).map_err(|e| {
                format!(
                    "HZ_PRECONDITION_FAILED: cannot read replay nonce store {}: {e}",
                    path.display()
                )
            })?;
            let val: Value = serde_json::from_str(&text).map_err(|e| {
                format!(
                    "HZ_PRECONDITION_FAILED: corrupt replay nonce store {}: {e}",
                    path.display()
                )
            })?;
            match val {
                Value::Object(map) => {
                    for (k, v) in map {
                        if !k.is_empty() {
                            if let Some(ts) = v.as_i64() {
                                loaded.insert(k, ts);
                            }
                        }
                    }
                }
                Value::Array(arr) => {
                    for item in arr {
                        if let Some(s) = item.as_str() {
                            if !s.is_empty() {
                                loaded.entry(s.to_string()).or_insert(now_ms);
                            }
                        } else if let Some(obj) = item.as_object() {
                            if let (Some(n), Some(ts)) = (
                                obj.get("nonce").and_then(Value::as_str),
                                obj.get("issuedAtMs").and_then(Value::as_i64),
                            ) {
                                if !n.is_empty() {
                                    loaded.insert(n.to_string(), ts);
                                }
                            }
                        }
                    }
                }
                _ => {
                    return Err(format!(
                        "HZ_PRECONDITION_FAILED: corrupt replay nonce store {}: expected JSON object or array",
                        path.display()
                    ));
                }
            }
        }
        Ok(loaded)
    }

    /// Configure optional disk-backed persistence (A-27).
    /// When `Some(dir)` is passed, loads existing nonces from
    /// `<dir>/.human-replay-nonces.json` under an exclusive OS lock so replay
    /// protection survives kernel restarts. Passing `None` disables persistence.
    fn configure_state_dir(&mut self, state_dir: Option<&Path>) -> Result<(), String> {
        let Some(dir) = state_dir else {
            self.persist_path = None;
            return Ok(());
        };
        let path = dir.join(REPLAY_NONCES_FILENAME);
        let _lock = Self::acquire_disk_lock(&path)?;
        let now_ms = crate::time::now_millis();
        let mut loaded = Self::load_entries_from_disk(&path, now_ms)?;
        loaded.retain(|_, ts| now_ms.saturating_sub(*ts) <= MAX_ISSUED_AT_SKEW_MS);
        self.entries = loaded;
        self.persist_path = Some(path);
        Ok(())
    }

    fn persist_locked(&self, path: &Path) -> Result<(), String> {
        if let Ok(meta) = std::fs::symlink_metadata(path) {
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: replay nonce store {} must not be a symlink",
                    path.display()
                ));
            }
        }
        let bytes = serde_json::to_vec(&self.entries)
            .map_err(|e| format!("cannot serialize replay nonces: {e}"))?;
        let tmp_name = format!(".human-replay-nonces.tmp.{}", Uuid::new_v4());
        let tmp_path = path
            .parent()
            .map(|p| p.join(&tmp_name))
            .unwrap_or_else(|| PathBuf::from(&tmp_name));
        crate::permm::write_new(&tmp_path, &bytes)
            .map_err(|e| format!("cannot write {}: {}", tmp_path.display(), e))?;
        if let Err(e) = std::fs::rename(&tmp_path, path) {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!("cannot atomically replace {}: {}", path.display(), e));
        }
        Ok(())
    }

    /// Load-merge-insert-save under `ExclusiveOsFileLock` when disk-backed (A-27/A-28).
    fn consume_at(&mut self, nonce: String, issued_at_ms: i64, now_ms: i64) -> Result<(), String> {
        if let Some(path) = self.persist_path.clone() {
            let _lock = Self::acquire_disk_lock(&path)?;
            let disk = Self::load_entries_from_disk(&path, now_ms)?;
            for (k, ts) in disk {
                self.entries
                    .entry(k)
                    .and_modify(|cur| {
                        if ts > *cur {
                            *cur = ts;
                        }
                    })
                    .or_insert(ts);
            }
            self.insert_at(nonce.clone(), issued_at_ms, now_ms)?;
            if let Err(err) = self.persist_locked(&path) {
                self.entries.remove(&nonce);
                return Err(err);
            }
            Ok(())
        } else {
            self.insert_at(nonce, issued_at_ms, now_ms)
        }
    }

    fn release(&mut self, nonce: &str) {
        if let Some(path) = self.persist_path.clone() {
            if let Ok(_lock) = Self::acquire_disk_lock(&path) {
                let now_ms = crate::time::now_millis();
                if let Ok(disk) = Self::load_entries_from_disk(&path, now_ms) {
                    for (k, ts) in disk {
                        self.entries.entry(k).or_insert(ts);
                    }
                }
                self.entries.remove(nonce);
                let _ = self.persist_locked(&path);
            }
        } else {
            self.entries.remove(nonce);
        }
    }
}

fn replay_nonce_cache() -> &'static Mutex<ReplayNonceCache> {
    static CACHE: OnceLock<Mutex<ReplayNonceCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(ReplayNonceCache::new()))
}

/// Enable disk-backed replay nonce persistence in `state_dir` (A-27).
/// Called from `main.rs` on startup so replay protection survives restarts.
pub fn set_replay_state_dir(state_dir: &Path) -> Result<(), String> {
    let mut cache = replay_nonce_cache()
        .lock()
        .map_err(|_| "HZ_PRECONDITION_FAILED: replay nonce lock poisoned".to_string())?;
    cache.configure_state_dir(Some(state_dir))
}

#[cfg(test)]
fn clear_replay_state_dir() {
    if let Ok(mut cache) = replay_nonce_cache().lock() {
        let _ = cache.configure_state_dir(None);
    }
}

pub fn human_principal_strict_enabled() -> bool {
    match std::env::var(HUMAN_PRINCIPAL_STRICT_ENV) {
        Ok(raw) => {
            let v = raw.trim().to_ascii_lowercase();
            v == "1" || v == "true" || v == "yes"
        }
        Err(_) => false,
    }
}

fn decode_hex(input: &str) -> Result<Vec<u8>, String> {
    let trimmed = input.trim();
    if trimmed.is_empty() || !trimmed.len().is_multiple_of(2) {
        return Err("invalid hex string length".to_string());
    }
    let bytes = trimmed.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.as_chunks::<2>().0 {
        let hi = hex_nibble(pair[0])?;
        let lo = hex_nibble(pair[1])?;
        out.push((hi << 4) | lo);
    }
    Ok(out)
}

fn hex_nibble(b: u8) -> Result<u8, String> {
    match b {
        b'0'..=b'9' => Ok(b - b'0'),
        b'a'..=b'f' => Ok(b - b'a' + 10),
        b'A'..=b'F' => Ok(b - b'A' + 10),
        _ => Err(format!("invalid hex character: 0x{:02x}", b)),
    }
}

/// Extract the raw 32-byte Ed25519 public key from either:
/// - 44-byte Ed25519 SPKI DER hex (`302a300506032b6570032100` + 32-byte key), or
/// - raw 32-byte public key hex.
fn extract_raw_ed25519_pubkey(pub_key_spki_hex: &str) -> Result<[u8; 32], String> {
    let bytes = decode_hex(pub_key_spki_hex)
        .map_err(|e| format!("HZ_PRECONDITION_FAILED: invalid human public key hex: {e}"))?;
    match bytes.len() {
        44 => {
            if bytes[..12] != ED25519_SPKI_PREFIX {
                return Err(
                    "HZ_PRECONDITION_FAILED: 44-byte public key does not have Ed25519 SPKI DER prefix 302a300506032b6570032100"
                        .to_string(),
                );
            }
            let mut raw = [0u8; 32];
            raw.copy_from_slice(&bytes[12..44]);
            Ok(raw)
        }
        32 => {
            let mut raw = [0u8; 32];
            raw.copy_from_slice(&bytes);
            Ok(raw)
        }
        other => Err(format!(
            "HZ_PRECONDITION_FAILED: expected 32-byte raw or 44-byte Ed25519 SPKI DER public key, got {other} bytes"
        )),
    }
}

/// Deterministic canonical payload signed by the human approval key.
/// Must match the TypeScript signer byte-for-byte.
pub fn canonical_human_approval_payload(
    intent_digest: &str,
    kind: &str,
    target: &str,
    session_id: &str,
    ttl_ms: u64,
    nonce: &str,
    issued_at: &str,
) -> String {
    format!(
        "hz-human-approval-v1\nintent={intent_digest}\nkind={kind}\ntarget={target}\nsession={session_id}\nttl_ms={ttl_ms}\nnonce={nonce}\nissued_at={issued_at}"
    )
}

/// Verify an Ed25519 signature over `payload_utf8` using either a 44-byte
/// Ed25519 SPKI DER hex public key or a raw 32-byte hex public key.
pub fn verify_human_approval_signature(
    pub_key_spki_hex: &str,
    sig_hex: &str,
    payload_utf8: &str,
) -> Result<(), String> {
    verify_ed25519_inner(pub_key_spki_hex, sig_hex, payload_utf8, "human approval")
}

/// Generic Ed25519 verification for other signed artifacts (managed policy,
/// ruling **1280**); `label` names the artifact in refusal messages.
pub fn verify_ed25519_signature(
    pub_key_spki_hex: &str,
    sig_hex: &str,
    payload_utf8: &str,
    label: &str,
) -> Result<(), String> {
    verify_ed25519_inner(pub_key_spki_hex, sig_hex, payload_utf8, label)
}

fn verify_ed25519_inner(
    pub_key_spki_hex: &str,
    sig_hex: &str,
    payload_utf8: &str,
    label: &str,
) -> Result<(), String> {
    let raw_pub = extract_raw_ed25519_pubkey(pub_key_spki_hex)?;
    let sig_bytes = decode_hex(sig_hex)
        .map_err(|e| format!("HZ_PRECONDITION_FAILED: invalid signature hex: {e}"))?;
    if sig_bytes.len() != 64 {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: Ed25519 signature must be 64 bytes, got {} bytes",
            sig_bytes.len()
        ));
    }
    let verifier = UnparsedPublicKey::new(&ED25519, &raw_pub);
    verifier
        .verify(payload_utf8.as_bytes(), &sig_bytes)
        .map_err(|_| {
            format!(
                "HZ_PRECONDITION_FAILED: Ed25519 {} signature verification failed",
                label
            )
        })
}

/// Read-only lookup of a pinned human-principal public key hex:
/// 1. `HZ_HUMAN_PRINCIPAL_PUBKEY_HEX` environment variable (if set and non-empty), or
/// 2. `~/.config/horizon/keys/human-approval.pub` (if present and non-empty).
pub fn pinned_human_pubkey_hex() -> Result<Option<String>, String> {
    if let Ok(raw) = std::env::var(HUMAN_PRINCIPAL_PUBKEY_ENV) {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Ok(Some(trimmed.to_string()));
        }
    }
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"));
    if let Some(home_dir) = home {
        let path = PathBuf::from(home_dir)
            .join(".config")
            .join("horizon")
            .join("keys")
            .join("human-approval.pub");
        if path.exists() {
            let contents = std::fs::read_to_string(&path).map_err(|e| {
                format!(
                    "HZ_PRECONDITION_FAILED: failed to read pinned human public key {}: {e}",
                    path.display()
                )
            })?;
            let trimmed = contents.trim();
            if !trimmed.is_empty() {
                return Ok(Some(trimmed.to_string()));
            }
        }
    }
    Ok(None)
}

pub struct HumanApprovalProof<'a> {
    pub sig_hex: &'a str,
    pub pub_key_hex: Option<&'a str>,
    pub nonce: &'a str,
    pub issued_at: &'a str,
    pub intent_digest: &'a str,
    pub kind: &'a str,
    pub target: &'a str,
    pub session_id: &'a str,
    pub ttl_ms: u64,
}

fn reject_control_delimiters(field: &str, value: &str) -> Result<(), String> {
    if value.bytes().any(|b| b == b'\n' || b == b'\r' || b == b'\0') {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: human approval field '{field}' must not contain CR, LF, or NUL"
        ));
    }
    Ok(())
}

fn parse_issued_at_millis(issued_at: &str) -> Result<i64, String> {
    let trimmed = issued_at.trim();
    if let Some(ms) = crate::time::parse_iso_millis(trimmed) {
        return Ok(ms);
    }
    if !trimmed.is_empty() && trimmed.bytes().all(|b| b.is_ascii_digit()) {
        if let Ok(raw) = trimmed.parse::<i64>() {
            // 13+ digits -> Unix milliseconds; 10 digits -> Unix seconds.
            if raw >= 1_000_000_000_000 {
                return Ok(raw);
            }
            if raw >= 1_000_000_000 {
                return raw.checked_mul(1_000).ok_or_else(|| {
                    "HZ_PRECONDITION_FAILED: humanIssuedAt timestamp overflow".to_string()
                });
            }
        }
    }
    Err(
        "HZ_PRECONDITION_FAILED: humanIssuedAt must be a valid ISO-8601 or Unix timestamp"
            .to_string(),
    )
}

fn verify_issued_at_freshness(issued_at: &str) -> Result<i64, String> {
    let issued_ms = parse_issued_at_millis(issued_at)?;
    let now_ms = crate::time::now_millis();
    let skew_ms = (now_ms - issued_ms).abs();
    if skew_ms > MAX_ISSUED_AT_SKEW_MS {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: humanIssuedAt outside allowed freshness window (skew {}ms > {}ms)",
            skew_ms, MAX_ISSUED_AT_SKEW_MS
        ));
    }
    Ok(issued_ms)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedHumanApproval {
    pub pinned_verified: bool,
    pub effective_pub_key_hex: String,
    pub nonce: String,
    pub issued_at_ms: u64,
    pub intent_digest: Option<String>,
}

/// Verify a human approval signature against pinned/supplied public key,
/// canonical payload, and the bounded in-memory replay-nonce set WITHOUT
/// consuming the nonce yet. Call `consume_human_approval_nonce` once
/// rate-limiting passes, and `release_human_approval_nonce` if persistence fails.
pub fn verify_human_approval_without_consuming(
    proof: &HumanApprovalProof<'_>,
) -> Result<VerifiedHumanApproval, String> {
    let nonce = proof.nonce.trim();
    if nonce.is_empty() {
        return Err(
            "HZ_PRECONDITION_FAILED: humanNonce must be a non-empty string when humanSig is provided"
                .to_string(),
        );
    }
    let issued_at = proof.issued_at.trim();
    if issued_at.is_empty() {
        return Err(
            "HZ_PRECONDITION_FAILED: humanIssuedAt must be a non-empty string when humanSig is provided"
                .to_string(),
        );
    }

    // Reject CR/LF/NUL in all canonical payload fields to eliminate delimiter collision
    // while preserving the exact `hz-human-approval-v1` wire format with TS.
    reject_control_delimiters("intentDigest", proof.intent_digest)?;
    reject_control_delimiters("kind", proof.kind)?;
    reject_control_delimiters("target", proof.target)?;
    reject_control_delimiters("sessionId", proof.session_id)?;
    reject_control_delimiters("humanNonce", nonce)?;
    reject_control_delimiters("humanIssuedAt", issued_at)?;

    // Enforce issued_at freshness against current kernel clock.
    let issued_ms = verify_issued_at_freshness(issued_at)?;

    // Resolve and validate public key (enforcing pin if configured, and requiring a
    // pinned key in HZ_HUMAN_PRINCIPAL_STRICT=1 mode).
    let pinned = pinned_human_pubkey_hex()?;
    let verified_against_pin = pinned.is_some();
    let effective_pub_hex: String = match (pinned, proof.pub_key_hex.map(str::trim).filter(|s| !s.is_empty())) {
        (Some(pinned_hex), Some(supplied_hex)) => {
            let pinned_raw = extract_raw_ed25519_pubkey(&pinned_hex)?;
            let supplied_raw = extract_raw_ed25519_pubkey(supplied_hex)?;
            if pinned_raw != supplied_raw {
                return Err(
                    "HZ_PRECONDITION_FAILED: humanPubKeyHex does not match pinned human principal public key"
                        .to_string(),
                );
            }
            pinned_hex
        }
        (Some(pinned_hex), None) => pinned_hex,
        (None, Some(supplied_hex)) => {
            if human_principal_strict_enabled() {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: {HUMAN_PRINCIPAL_STRICT_ENV}=1 requires a pinned human principal public key ({HUMAN_PRINCIPAL_PUBKEY_ENV} or ~/.config/horizon/keys/human-approval.pub)"
                ));
            }
            supplied_hex.to_string()
        }
        (None, None) => {
            return Err(
                "HZ_PRECONDITION_FAILED: humanPubKeyHex is required when humanSig is provided and no pinned public key is configured"
                    .to_string(),
            );
        }
    };

    // Fast-fail if nonce was already consumed (without consuming yet).
    {
        let cache = replay_nonce_cache()
            .lock()
            .map_err(|_| "HZ_PRECONDITION_FAILED: replay nonce lock poisoned".to_string())?;
        if cache.contains(nonce) {
            return Err(
                "HZ_PRECONDITION_FAILED: humanNonce already used (replayed human approval rejected)"
                    .to_string(),
            );
        }
    }

    let payload = canonical_human_approval_payload(
        proof.intent_digest,
        proof.kind,
        proof.target,
        proof.session_id,
        proof.ttl_ms,
        nonce,
        issued_at,
    );

    verify_human_approval_signature(&effective_pub_hex, proof.sig_hex, &payload)?;

    let intent_digest = {
        let trimmed = proof.intent_digest.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    };

    Ok(VerifiedHumanApproval {
        pinned_verified: verified_against_pin,
        effective_pub_key_hex: effective_pub_hex,
        nonce: nonce.to_string(),
        issued_at_ms: u64::try_from(issued_ms).unwrap_or(0),
        intent_digest,
    })
}

/// Atomically consume a verified human approval nonce, rejecting replays.
/// Persists to disk under `ExclusiveOsFileLock` when `set_replay_state_dir` is
/// configured, rolling back on I/O failure.
pub fn consume_human_approval_nonce(nonce: &str) -> Result<(), String> {
    let now_ms = crate::time::now_millis();
    consume_human_approval_nonce_with_issued_at(nonce, now_ms)
}

fn consume_human_approval_nonce_with_issued_at(
    nonce: &str,
    issued_at_ms: i64,
) -> Result<(), String> {
    let trimmed = nonce.trim();
    let now_ms = crate::time::now_millis();
    let mut cache = replay_nonce_cache()
        .lock()
        .map_err(|_| "HZ_PRECONDITION_FAILED: replay nonce lock poisoned".to_string())?;
    cache.consume_at(trimmed.to_string(), issued_at_ms, now_ms)
}

/// Roll back a consumed human approval nonce if durable persistence fails.
pub fn release_human_approval_nonce(nonce: &str) {
    if let Ok(mut cache) = replay_nonce_cache().lock() {
        cache.release(nonce.trim());
    }
}

/// Verify a human approval signature against pinned/supplied public key,
/// canonical payload, and the bounded in-memory replay-nonce set.
/// Always fails closed on any invalid, tampered, mismatched, or replayed proof.
///
/// Returns `Ok(true)` ONLY when verified against a configured pinned public key,
/// and `Ok(false)` when verified only against an unpinned caller-supplied key
/// (so callers never stamp `principalVerified: true` for a self-signed ephemeral key).
#[allow(dead_code)]
pub fn verify_and_consume_human_approval(proof: &HumanApprovalProof<'_>) -> Result<bool, String> {
    let verified = verify_human_approval_without_consuming(proof)?;
    let issued_at_ms = i64::try_from(verified.issued_at_ms).unwrap_or_else(|_| crate::time::now_millis());
    consume_human_approval_nonce_with_issued_at(&verified.nonce, issued_at_ms)?;
    Ok(verified.pinned_verified)
}

/// When the kernel is parent-control-bound (fd-3), stamp or refuse non-human mints.
pub fn normalize_parent_control_mint_principal(
    parent_control_bound: bool,
    principal: Option<String>,
) -> Result<Option<String>, String> {
    if !parent_control_bound {
        return Ok(principal);
    }
    if principal.as_deref() == Some(HUMAN_APPROVAL_PRINCIPAL) {
        return Ok(principal);
    }
    if human_principal_strict_enabled() {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: {HUMAN_PRINCIPAL_STRICT_ENV}=1 refuses parent-control guard.lease/guard.grant mint without principal:\"{HUMAN_APPROVAL_PRINCIPAL}\" — fd-3 proves controlling Bun parent only (ruling 352); cryptographic human identity remains OPEN"
        ));
    }
    Ok(Some(PARENT_CONTROL_PRINCIPAL.to_string()))
}

/// Resolve `(principal, principal_verified)` for `guard.lease` and `guard.grant`.
///
/// - When `human_sig_verified` is true, stamps `principal: "human"` and
///   `principal_verified: Some(true)`.
/// - When `human_sig_verified` is false and `HZ_HUMAN_PRINCIPAL_STRICT=1`,
///   refuses unsigned `principal: "human"` claims (fail closed).
/// - Otherwise preserves existing non-strict parent-control normalization.
pub fn resolve_mint_principal(
    parent_control_bound: bool,
    principal: Option<String>,
    human_sig_verified: bool,
) -> Result<(Option<String>, Option<bool>), String> {
    if human_sig_verified {
        return Ok((Some(HUMAN_APPROVAL_PRINCIPAL.to_string()), Some(true)));
    }
    if human_principal_strict_enabled()
        && principal.as_deref() == Some(HUMAN_APPROVAL_PRINCIPAL)
    {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: {HUMAN_PRINCIPAL_STRICT_ENV}=1 refuses unsigned principal:\"{HUMAN_APPROVAL_PRINCIPAL}\" mint without a valid Ed25519 humanSig (fd-3 proves controlling parent only, ruling 352)"
        ));
    }
    let normalized = normalize_parent_control_mint_principal(parent_control_bound, principal)?;
    Ok((normalized, None))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::rand::SystemRandom;
    use ring::signature::{Ed25519KeyPair, KeyPair};
    use std::sync::{Mutex, OnceLock};

    fn env_lock() -> &'static Mutex<()> {
        static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| Mutex::new(()))
    }

    struct EnvGuard {
        saved: Vec<(&'static str, Option<std::ffi::OsString>)>,
    }

    impl EnvGuard {
        fn isolate_clean() -> Self {
            let keys = [
                HUMAN_PRINCIPAL_STRICT_ENV,
                HUMAN_PRINCIPAL_PUBKEY_ENV,
                "HOME",
                "USERPROFILE",
            ];
            let saved = keys
                .iter()
                .map(|&k| (k, std::env::var_os(k)))
                .collect::<Vec<_>>();
            std::env::remove_var(HUMAN_PRINCIPAL_STRICT_ENV);
            std::env::remove_var(HUMAN_PRINCIPAL_PUBKEY_ENV);
            std::env::set_var("HOME", "/nonexistent-hz-test-home");
            std::env::set_var("USERPROFILE", "/nonexistent-hz-test-home");
            Self { saved }
        }
    }

    impl Drop for EnvGuard {
        fn drop(&mut self) {
            for (k, v) in &self.saved {
                match v {
                    Some(val) => std::env::set_var(k, val),
                    None => std::env::remove_var(k),
                }
            }
        }
    }

    fn encode_hex(bytes: &[u8]) -> String {
        let mut s = String::with_capacity(bytes.len() * 2);
        for b in bytes {
            use std::fmt::Write;
            let _ = write!(&mut s, "{:02x}", b);
        }
        s
    }

    fn gen_test_keypair() -> (Ed25519KeyPair, String, String) {
        let rng = SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).expect("generate ed25519 pkcs8");
        let kp = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).expect("parse ed25519 pkcs8");
        let (spki_hex, raw_hex) = {
            let raw_pub = kp.public_key().as_ref();
            assert_eq!(raw_pub.len(), 32);
            let mut spki = Vec::with_capacity(44);
            spki.extend_from_slice(&ED25519_SPKI_PREFIX);
            spki.extend_from_slice(raw_pub);
            (encode_hex(&spki), encode_hex(raw_pub))
        };
        (kp, spki_hex, raw_hex)
    }

    #[test]
    fn unbound_kernel_preserves_caller_principal() {
        let _g = env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvGuard::isolate_clean();
        assert_eq!(
            normalize_parent_control_mint_principal(false, None).unwrap(),
            None
        );
    }

    #[test]
    fn parent_bound_stamps_parent_when_not_human() {
        let _g = env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvGuard::isolate_clean();
        assert_eq!(
            normalize_parent_control_mint_principal(false, Some("human".into())).unwrap(),
            Some("human".into())
        );
        assert_eq!(
            normalize_parent_control_mint_principal(true, None).unwrap(),
            Some(PARENT_CONTROL_PRINCIPAL.to_string())
        );
        assert_eq!(
            normalize_parent_control_mint_principal(true, Some("human".into())).unwrap(),
            Some("human".into())
        );
    }

    #[test]
    fn strict_refuses_non_human_parent_mint() {
        let _g = env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvGuard::isolate_clean();
        std::env::set_var(HUMAN_PRINCIPAL_STRICT_ENV, "1");
        let err = normalize_parent_control_mint_principal(true, None).unwrap_err();
        assert!(err.contains(HUMAN_PRINCIPAL_STRICT_ENV), "{err}");
        assert!(err.contains("352"), "{err}");
    }

    #[test]
    fn valid_ed25519_spki_der_and_raw_signature_verify() {
        let _g = env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvGuard::isolate_clean();
        let (kp, spki_hex, raw_hex) = gen_test_keypair();
        assert_eq!(spki_hex.len(), 88);
        assert_eq!(raw_hex.len(), 64);

        let wire_check = canonical_human_approval_payload(
            "sha256:deadbeef",
            "shell.exec",
            "git status",
            "sess-1",
            60_000,
            "nonce-valid-spki-001",
            "2026-11-26T00:00:00Z",
        );
        assert_eq!(
            wire_check,
            "hz-human-approval-v1\nintent=sha256:deadbeef\nkind=shell.exec\ntarget=git status\nsession=sess-1\nttl_ms=60000\nnonce=nonce-valid-spki-001\nissued_at=2026-11-26T00:00:00Z"
        );

        let now = crate::time::now_iso();
        let payload = canonical_human_approval_payload(
            "sha256:deadbeef",
            "shell.exec",
            "git status",
            "sess-1",
            60_000,
            "nonce-valid-spki-001",
            &now,
        );
        let sig_hex = encode_hex(kp.sign(payload.as_bytes()).as_ref());

        verify_human_approval_signature(&spki_hex, &sig_hex, &payload)
            .expect("44-byte SPKI DER hex should verify");
        verify_human_approval_signature(&raw_hex, &sig_hex, &payload)
            .expect("32-byte raw hex should verify");

        let proof = HumanApprovalProof {
            sig_hex: &sig_hex,
            pub_key_hex: Some(&spki_hex),
            nonce: "nonce-valid-spki-001",
            issued_at: &now,
            intent_digest: "sha256:deadbeef",
            kind: "shell.exec",
            target: "git status",
            session_id: "sess-1",
            ttl_ms: 60_000,
        };
        let pinned_verified = verify_and_consume_human_approval(&proof)
            .expect("full approval proof with SPKI DER key should verify");
        assert!(
            !pinned_verified,
            "self-signed ephemeral key without pinned pubkey must never report pinned_verified=true"
        );
        let (_, verified_flag) = resolve_mint_principal(
            false,
            Some(HUMAN_APPROVAL_PRINCIPAL.to_string()),
            pinned_verified,
        )
        .expect("non-strict unpinned mint should still resolve without verified flag");
        assert_eq!(verified_flag, None);
    }

    #[test]
    fn tampered_payload_is_rejected() {
        let _g = env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvGuard::isolate_clean();
        let (kp, spki_hex, _) = gen_test_keypair();
        let now = crate::time::now_iso();
        let original = canonical_human_approval_payload(
            "sha256:abc",
            "shell.exec",
            "echo safe",
            "sess-2",
            30_000,
            "nonce-tamper-001",
            &now,
        );
        let sig_hex = encode_hex(kp.sign(original.as_bytes()).as_ref());

        let tampered = canonical_human_approval_payload(
            "sha256:abc",
            "shell.exec",
            "rm -rf /",
            "sess-2",
            30_000,
            "nonce-tamper-001",
            &now,
        );
        let err = verify_human_approval_signature(&spki_hex, &sig_hex, &tampered).unwrap_err();
        assert!(err.contains("verification failed"), "{err}");

        let proof = HumanApprovalProof {
            sig_hex: &sig_hex,
            pub_key_hex: Some(&spki_hex),
            nonce: "nonce-tamper-001",
            issued_at: &now,
            intent_digest: "sha256:abc",
            kind: "shell.exec",
            target: "rm -rf /",
            session_id: "sess-2",
            ttl_ms: 30_000,
        };
        assert!(verify_and_consume_human_approval(&proof).is_err());
    }

    #[test]
    fn replayed_nonce_is_rejected() {
        let _g = env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvGuard::isolate_clean();
        let (kp, spki_hex, _) = gen_test_keypair();
        let now = crate::time::now_iso();
        let payload = canonical_human_approval_payload(
            "sha256:replay",
            "fs.write",
            "/tmp/out.txt",
            "sess-3",
            15_000,
            "nonce-replay-001",
            &now,
        );
        let sig_hex = encode_hex(kp.sign(payload.as_bytes()).as_ref());

        let proof = HumanApprovalProof {
            sig_hex: &sig_hex,
            pub_key_hex: Some(&spki_hex),
            nonce: "nonce-replay-001",
            issued_at: &now,
            intent_digest: "sha256:replay",
            kind: "fs.write",
            target: "/tmp/out.txt",
            session_id: "sess-3",
            ttl_ms: 15_000,
        };
        verify_and_consume_human_approval(&proof).expect("first use of nonce should pass");
        let err = verify_and_consume_human_approval(&proof).unwrap_err();
        assert!(err.contains("replayed") || err.contains("already used"), "{err}");
    }

    #[test]
    fn strict_mode_rejects_unsigned_human_claim() {
        let _g = env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvGuard::isolate_clean();
        std::env::set_var(HUMAN_PRINCIPAL_STRICT_ENV, "1");
        let err_bound =
            resolve_mint_principal(true, Some("human".into()), false).unwrap_err();
        assert!(err_bound.contains("humanSig"), "{err_bound}");
        let err_unbound =
            resolve_mint_principal(false, Some("human".into()), false).unwrap_err();
        assert!(err_unbound.contains("humanSig"), "{err_unbound}");

        // Signed human approval succeeds and stamps principalVerified = Some(true).
        let (principal, verified) =
            resolve_mint_principal(true, Some("human".into()), true).unwrap();
        assert_eq!(principal.as_deref(), Some("human"));
        assert_eq!(verified, Some(true));
    }

    #[test]
    fn pinned_pubkey_mismatch_is_rejected() {
        let _g = env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvGuard::isolate_clean();
        let (_kp_pinned, pinned_spki_hex, _) = gen_test_keypair();
        let (kp_other, other_spki_hex, _) = gen_test_keypair();
        std::env::set_var(HUMAN_PRINCIPAL_PUBKEY_ENV, &pinned_spki_hex);

        let now = crate::time::now_iso();
        let payload = canonical_human_approval_payload(
            "sha256:pin",
            "shell.exec",
            "ls",
            "sess-4",
            10_000,
            "nonce-pin-001",
            &now,
        );
        let sig_hex = encode_hex(kp_other.sign(payload.as_bytes()).as_ref());
        let proof = HumanApprovalProof {
            sig_hex: &sig_hex,
            pub_key_hex: Some(&other_spki_hex),
            nonce: "nonce-pin-001",
            issued_at: &now,
            intent_digest: "sha256:pin",
            kind: "shell.exec",
            target: "ls",
            session_id: "sess-4",
            ttl_ms: 10_000,
        };
        let err = verify_and_consume_human_approval(&proof).unwrap_err();
        assert!(err.contains("pinned"), "{err}");
    }

    #[test]
    fn delimiter_injection_in_payload_fields_is_rejected() {
        let _g = env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvGuard::isolate_clean();
        let (kp, spki_hex, _) = gen_test_keypair();
        let now = crate::time::now_iso();
        for bad_target in ["echo ok\nsession=evil", "echo ok\rfoo", "echo\0ok"] {
            let payload = canonical_human_approval_payload(
                "sha256:delim",
                "shell.exec",
                bad_target,
                "sess-5",
                10_000,
                "nonce-delim-001",
                &now,
            );
            let sig_hex = encode_hex(kp.sign(payload.as_bytes()).as_ref());
            let proof = HumanApprovalProof {
                sig_hex: &sig_hex,
                pub_key_hex: Some(&spki_hex),
                nonce: "nonce-delim-001",
                issued_at: &now,
                intent_digest: "sha256:delim",
                kind: "shell.exec",
                target: bad_target,
                session_id: "sess-5",
                ttl_ms: 10_000,
            };
            let err = verify_and_consume_human_approval(&proof).unwrap_err();
            assert!(err.contains("CR, LF, or NUL"), "{err}");
        }
    }

    #[test]
    fn strict_mode_requires_pinned_pubkey_even_when_caller_supplies_one() {
        let _g = env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvGuard::isolate_clean();
        std::env::set_var(HUMAN_PRINCIPAL_STRICT_ENV, "1");
        let (kp, spki_hex, _) = gen_test_keypair();
        let now = crate::time::now_iso();
        let payload = canonical_human_approval_payload(
            "sha256:strict-pin",
            "shell.exec",
            "echo hi",
            "sess-6",
            10_000,
            "nonce-strict-pin-001",
            &now,
        );
        let sig_hex = encode_hex(kp.sign(payload.as_bytes()).as_ref());
        let proof = HumanApprovalProof {
            sig_hex: &sig_hex,
            pub_key_hex: Some(&spki_hex),
            nonce: "nonce-strict-pin-001",
            issued_at: &now,
            intent_digest: "sha256:strict-pin",
            kind: "shell.exec",
            target: "echo hi",
            session_id: "sess-6",
            ttl_ms: 10_000,
        };
        let err = verify_and_consume_human_approval(&proof).unwrap_err();
        assert!(err.contains("requires a pinned"), "{err}");

        // Once pinned, the same proof succeeds.
        std::env::set_var(HUMAN_PRINCIPAL_PUBKEY_ENV, &spki_hex);
        verify_and_consume_human_approval(&proof)
            .expect("strict mode should accept proof matching pinned pubkey");
    }

    #[test]
    fn stale_or_future_issued_at_is_rejected() {
        let _g = env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _env = EnvGuard::isolate_clean();
        let (kp, spki_hex, _) = gen_test_keypair();
        let stale = crate::time::iso_from_unix_millis(crate::time::now_millis() - 10 * 60 * 1_000);
        let future = crate::time::iso_from_unix_millis(crate::time::now_millis() + 10 * 60 * 1_000);

        for (tag, ts) in [("stale", stale), ("future", future)] {
            let payload = canonical_human_approval_payload(
                "sha256:skew",
                "shell.exec",
                "echo hi",
                "sess-7",
                10_000,
                &format!("nonce-skew-{tag}"),
                &ts,
            );
            let sig_hex = encode_hex(kp.sign(payload.as_bytes()).as_ref());
            let proof = HumanApprovalProof {
                sig_hex: &sig_hex,
                pub_key_hex: Some(&spki_hex),
                nonce: &format!("nonce-skew-{tag}"),
                issued_at: &ts,
                intent_digest: "sha256:skew",
                kind: "shell.exec",
                target: "echo hi",
                session_id: "sess-7",
                ttl_ms: 10_000,
            };
            let err = verify_and_consume_human_approval(&proof).unwrap_err();
            assert!(err.contains("freshness"), "{tag}: {err}");
        }
    }

    #[test]
    fn replay_nonce_store_persists_across_simulated_restart() {
        let _g = env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let dir = std::env::temp_dir().join(format!("hz-replay-persist-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();

        set_replay_state_dir(&dir).expect("configure replay state dir");
        let nonce = format!("nonce-restart-{}", Uuid::new_v4());
        consume_human_approval_nonce(&nonce).expect("first consume succeeds");
        assert!(dir.join(REPLAY_NONCES_FILENAME).is_file());

        // Simulate kernel restart by re-loading from disk (replaces in-memory cache).
        set_replay_state_dir(&dir).expect("reload replay state dir");
        let err = consume_human_approval_nonce(&nonce)
            .expect_err("replayed nonce must be rejected after restart");
        assert!(err.contains("already used"), "{err}");

        // Release removes from disk as well.
        release_human_approval_nonce(&nonce);
        set_replay_state_dir(&dir).expect("reload after release");
        consume_human_approval_nonce(&nonce).expect("released nonce can be consumed again");

        clear_replay_state_dir();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn replay_nonce_cache_refuses_new_nonce_instead_of_evicting_live_nonces() {
        let mut cache = ReplayNonceCache::new();
        let now_ms = 1_700_000_000_000i64;

        // Fill cache to capacity with live nonces.
        for i in 0..MAX_REPLAY_NONCES {
            cache
                .insert_at(format!("live-nonce-{i}"), now_ms, now_ms)
                .expect("live nonce within capacity should succeed");
        }

        // At capacity with live nonces -> MUST fail closed and NOT evict oldest live nonce.
        let err = cache
            .insert_at("overflow-nonce".to_string(), now_ms, now_ms)
            .expect_err("full live-nonce cache must refuse fail-closed");
        assert!(err.contains("capacity"), "{err}");
        assert!(
            cache.contains("live-nonce-0"),
            "oldest live nonce must NOT be evicted"
        );
        assert!(!cache.contains("overflow-nonce"));

        // Once time advances past MAX_ISSUED_AT_SKEW_MS, expired nonces are pruned and new inserts succeed.
        let later_ms = now_ms + MAX_ISSUED_AT_SKEW_MS + 1;
        cache
            .insert_at("fresh-after-expiry".to_string(), later_ms, later_ms)
            .expect("pruning expired nonces should free capacity");
        assert!(!cache.contains("live-nonce-0"));
        assert!(cache.contains("fresh-after-expiry"));
    }
}
