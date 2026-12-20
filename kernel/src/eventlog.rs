//! Append-only event log: `<state-dir>/events/<stream-sanitized>.jsonl`.
//!
//! Each line is a full `EventEnvelope` (see contracts.ts). The kernel assigns
//! `seq` (last+1, starting at 1), `prevHash` (last event's hash, `null` for the
//! first event) and `hash` (canonical-JSON sha256 over all other envelope fields).
//!
//! Concurrent appends are serialized with a never-unlinked exclusive OS file
//! lock (`<stream>.jsonl.lock` via `ExclusiveOsFileLock::acquire`), eliminating
//! age-based stale-takeover double-write windows across processes; the OS
//! releases the lock automatically on drop or process exit/crash.
//!
//! Every append also refreshes `<stream>.jsonl.head`: the seq and digest of the
//! last record, written atomically (temp file + rename). Append-time checks
//! verify the tail record + `.head` anchor on every append and periodically
//! re-verify a rotating embedded interior checkpoint (every 64 appends) to catch
//! in-place interior edits without O(N) per-append scans. Full-chain interior
//! tamper detection across every record (`seq` continuity, `prevHash` links,
//! recomputed canonical SHA-256 hashes, and `.head` anchor) is performed by
//! `log.verify` (`verify_chain`).
//!
//! The anchor digest is sha256 of the record's canonical preimage; when a key
//! is configured (`HZ_ANCHOR_KEY` hex), it is instead HMAC-SHA256(key, preimage)
//! and a legacy (unkeyed) anchor fails closed unless `HZ_ACCEPT_LEGACY_ANCHORS=1`
//! explicitly accepts it. The residual (an actor who can rewrite the log can
//! also delete or rewrite the anchor) is recorded in docs/28 §4, narrowed by
//! the keyed mode.

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime};

use serde_json::{json, Map, Value};
use uuid::Uuid;

use crate::canon::{hash_envelope, is_hash};
use crate::os_file_lock::ExclusiveOsFileLock;
use crate::permm;
use crate::time::now_iso;

pub const STREAM_FILE_SUFFIX: &str = ".jsonl";
pub const ANCHOR_KEY_FILENAME: &str = ".anchor.key";
pub const ANCHOR_LEGACY_COMPAT_FILENAME: &str = ".anchor.legacy-compat";
const MAX_EVENT_LINE_BYTES: usize = 16 * 1024 * 1024;
const LOCK_MAX_WAIT: Duration = Duration::from_secs(5);
/// Record and verify a rotating interior checkpoint every N appends on the warm
/// tail-cache path so in-place interior tampering is surfaced periodically in
/// O(1) without regressing append throughput. Full-chain interior verification
/// remains the responsibility of `log.verify` (`verify_chain`).
const INTERIOR_CHECKPOINT_INTERVAL: u64 = 64;
const MAX_EMBEDDED_CHECKPOINTS: usize = 32;

/* -------------------------------- anchors -------------------------------- */

/// Anchor mode for one state dir. `Default` = unkeyed: every byte on disk is
/// exactly what it was before keyed anchors existed.
#[derive(Debug, Clone, Default)]
pub struct AnchorConfig {
    /// HMAC-SHA256 key for `.head` anchors; `None` = plain sha256 (legacy).
    pub key: Option<Vec<u8>>,
    /// Explicit opt-in to accept legacy (unkeyed or absent) anchors while keyed.
    pub accept_legacy: bool,
}

impl AnchorConfig {
    /// A keyed config that still refuses legacy anchors (the shipped default when
    /// HZ_ANCHOR_KEY is set).
    pub fn keyed(key: Vec<u8>) -> AnchorConfig {
        AnchorConfig {
            key: Some(key),
            accept_legacy: false,
        }
    }

    pub fn key(&self) -> Option<&[u8]> {
        self.key.as_deref()
    }

    /// HZ_ANCHOR_KEY (hex, at least 32 chars) and HZ_ACCEPT_LEGACY_ANCHORS
    /// (truthy = 1/true/anything but 0/false/empty). A malformed key is an
    /// error, never a silent fall back to unkeyed mode.
    #[allow(dead_code)]
    pub fn from_env() -> Result<AnchorConfig, String> {
        let key = match std::env::var("HZ_ANCHOR_KEY") {
            Ok(raw) if !raw.trim().is_empty() => Some(parse_hex_key(raw.trim())?),
            _ => None,
        };
        Ok(AnchorConfig {
            key,
            accept_legacy: truthy_env("HZ_ACCEPT_LEGACY_ANCHORS"),
        })
    }

    /// Default-on keyed anchors (A-03):
    /// - If `HZ_ANCHOR_KEY` is `"off"` or `"0"`, run explicitly unkeyed.
    /// - If `HZ_ANCHOR_KEY` is set and non-empty, parse it as hex (fail closed if malformed).
    /// - Otherwise, load or create a persistent 32-byte random owner-only `.anchor.key`
    ///   in `state_dir` via `permm::write_new`. If existing `.head` anchor files already
    ///   existed before `.anchor.key` was created, enable `accept_legacy` for backward
    ///   compatibility with those pre-existing unkeyed chains while keying all new writes.
    pub fn from_env_or_state_dir(state_dir: &Path) -> Result<AnchorConfig, String> {
        let accept_legacy_env = truthy_env("HZ_ACCEPT_LEGACY_ANCHORS");
        if let Ok(raw) = std::env::var("HZ_ANCHOR_KEY") {
            let trimmed = raw.trim();
            if trimmed.eq_ignore_ascii_case("off") || trimmed == "0" {
                return Ok(AnchorConfig {
                    key: None,
                    accept_legacy: accept_legacy_env,
                });
            }
            if !trimmed.is_empty() {
                return Ok(AnchorConfig {
                    key: Some(parse_hex_key(trimmed)?),
                    accept_legacy: accept_legacy_env,
                });
            }
        }

        fs::create_dir_all(state_dir)
            .map_err(|e| format!("cannot create {}: {}", state_dir.display(), e))?;
        permm::private_dir(state_dir)
            .map_err(|e| format!("cannot secure {}: {}", state_dir.display(), e))?;
        let lock_path = state_dir.join(".keys-init.lock");
        let _lock = ExclusiveOsFileLock::acquire(&lock_path, LOCK_MAX_WAIT)
            .map_err(|e| format!("cannot lock {}: {}", lock_path.display(), e))?;

        let key_path = state_dir.join(ANCHOR_KEY_FILENAME);
        let legacy_compat_path = state_dir.join(ANCHOR_LEGACY_COMPAT_FILENAME);
        if key_path.is_file() {
            let text = fs::read_to_string(&key_path)
                .map_err(|e| format!("cannot read {}: {}", key_path.display(), e))?;
            let key = parse_hex_key(text.trim())
                .map_err(|_| format!("HZ_PRECONDITION_FAILED: invalid anchor key file {}", key_path.display()))?;
            let legacy_marker = legacy_compat_path.is_file();
            return Ok(AnchorConfig {
                key: Some(key),
                accept_legacy: accept_legacy_env || legacy_marker,
            });
        }

        let had_existing_head = has_existing_head_files(state_dir);
        let mut raw = [0u8; 32];
        {
            use ring::rand::{SecureRandom, SystemRandom};
            SystemRandom::new()
                .fill(&mut raw)
                .map_err(|_| "HZ_PRECONDITION_FAILED: cannot generate anchor key".to_string())?;
        }
        let hex: String = raw.iter().map(|b| format!("{b:02x}")).collect();
        permm::write_new(&key_path, hex.as_bytes())
            .map_err(|e| format!("cannot write {}: {}", key_path.display(), e))?;
        if had_existing_head {
            permm::write_new(&legacy_compat_path, b"1\n")
                .map_err(|e| format!("cannot write {}: {}", legacy_compat_path.display(), e))?;
        }
        Ok(AnchorConfig {
            key: Some(raw.to_vec()),
            accept_legacy: accept_legacy_env || had_existing_head,
        })
    }
}

fn has_existing_head_files(state_dir: &Path) -> bool {
    if state_dir.join("receipts.jsonl.head").is_file() {
        return true;
    }
    let events_dir = state_dir.join("events");
    if let Ok(entries) = fs::read_dir(&events_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file()
                && path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map(|n| n.ends_with(".head"))
                    .unwrap_or(false)
            {
                return true;
            }
        }
    }
    false
}

pub fn parse_hex_key(hex: &str) -> Result<Vec<u8>, String> {
    if !hex.len().is_multiple_of(2) || hex.len() < 32 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(
            "HZ_ANCHOR_KEY must be an even-length hex string of at least 32 characters".to_string(),
        );
    }
    let mut out = Vec::with_capacity(hex.len() / 2);
    for i in (0..hex.len()).step_by(2) {
        let byte = u8::from_str_radix(&hex[i..i + 2], 16)
            .map_err(|_| "HZ_ANCHOR_KEY must be an even-length hex string".to_string())?;
        out.push(byte);
    }
    Ok(out)
}

pub fn truthy_env(name: &str) -> bool {
    match std::env::var(name) {
        Ok(value) => {
            let trimmed = value.trim();
            !trimmed.is_empty() && trimmed != "0" && !trimmed.eq_ignore_ascii_case("false")
        }
        Err(_) => false,
    }
}

/// The canonical object a record's chain hash (and its anchor digest) covers.
pub fn record_preimage(kind: ChainKind, record: &Value) -> Value {
    match kind {
        ChainKind::Event => crate::canon::envelope_preimage(record),
        ChainKind::Receipt => crate::receipt_schema::preimage(record)
            .unwrap_or_else(|_| json!({"invalidReceiptSchema": true})),
    }
}

/// The digest an anchor stores for one record: sha256 of its canonical preimage
/// when unkeyed (equal to the record's own `hash`), HMAC-SHA256 when keyed.
pub fn anchor_digest(kind: ChainKind, record: &Value, key: Option<&[u8]>) -> String {
    crate::canon::anchor_digest(&record_preimage(kind, record), key)
}

/// The typed refusal for a legacy anchor while a key is configured. The
/// `HZ_PRECONDITION_FAILED` prefix is the registered wire vocabulary
/// (docs/07 §4.10.2); the phrase `legacy (unkeyed) anchor` is the stable marker.
fn legacy_anchor_refusal(detail: &str) -> String {
    format!(
        "HZ_PRECONDITION_FAILED: legacy (unkeyed) anchor: {} — HZ_ANCHOR_KEY is configured; set HZ_ACCEPT_LEGACY_ANCHORS=1 to accept it",
        detail
    )
}

#[derive(Debug, Clone)]
pub struct VerifyReport {
    pub ok: bool,
    /// Number of events that verified (before the first break, if any).
    pub count: u64,
    /// 1-based seq/line of the first broken link.
    pub broken_at: Option<u64>,
}

impl VerifyReport {
    pub fn to_json(&self) -> Value {
        let mut m = json!({ "ok": self.ok, "count": self.count });
        if let (Some(broken), Value::Object(map)) = (self.broken_at, &mut m) {
            map.insert("brokenAt".to_string(), json!(broken));
        }
        m
    }
}

pub struct EventLog {
    state_dir: PathBuf,
    anchor: AnchorConfig,
}

impl EventLog {
    pub fn new_with_anchor(state_dir: &Path, anchor: AnchorConfig) -> Self {
        let log = EventLog {
            state_dir: state_dir.to_path_buf(),
            anchor,
        };
        log.recover_existing_streams();
        log
    }

    fn recover_existing_streams(&self) {
        let dir = self.events_dir();
        let Ok(entries) = fs::read_dir(&dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let is_jsonl = path
                .file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.ends_with(STREAM_FILE_SUFFIX))
                .unwrap_or(false);
            if !is_jsonl || !path.is_file() {
                continue;
            }
            if let Ok(_lock) = LockFile::acquire(&path) {
                let _ = recover_torn_tail(&path);
            }
        }
    }

    fn events_dir(&self) -> PathBuf {
        self.state_dir.join("events")
    }

    /// Injective filename sanitization (`%` -> `%25`, `:` -> `%3A`, `/` -> `%2F`,
    /// `\` -> `%5C`, reserved/control bytes -> `%XX`). Two distinct stream names
    /// can never collide on the same `.jsonl` file, and traversal is rejected.
    pub fn sanitize(stream: &str) -> Result<String, String> {
        let s = stream.trim();
        if s.is_empty() {
            return Err("stream must be a non-empty string".to_string());
        }
        if s.contains("..") {
            return Err(format!("stream name is not allowed: {}", stream));
        }
        let mut sanitized = String::with_capacity(s.len());
        for b in s.bytes() {
            match b {
                b'%' | b':' | b'/' | b'\\' | b'<' | b'>' | b'"' | b'|' | b'?' | b'*' => {
                    sanitized.push_str(&format!("%{:02X}", b));
                }
                b if b < 0x20 || b == 0x7f => {
                    sanitized.push_str(&format!("%{:02X}", b));
                }
                _ => sanitized.push(b as char),
            }
        }
        if sanitized.contains("..") {
            return Err(format!("stream name is not allowed: {}", stream));
        }
        Ok(sanitized)
    }

    pub fn stream_path(&self, stream: &str) -> Result<PathBuf, String> {
        let name = Self::sanitize(stream)?;
        Ok(self
            .events_dir()
            .join(format!("{}{}", name, STREAM_FILE_SUFFIX)))
    }

    /// Append a caller-provided `EventSeed`; returns the completed envelope.
    pub fn append(&self, stream: &str, seed: &Value) -> Result<Value, String> {
        if stream.trim().is_empty() {
            return Err("stream must be a non-empty string".to_string());
        }
        let seed = seed
            .as_object()
            .ok_or_else(|| "event must be an object".to_string())?;
        if let Some(seed_stream) = seed.get("stream").and_then(|v| v.as_str()) {
            if seed_stream != stream {
                return Err(format!(
                    "event.stream ({}) does not match stream ({})",
                    seed_stream, stream
                ));
            }
        }
        let event_type = seed
            .get("type")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "event.type must be a non-empty string".to_string())?
            .to_string();
        let id = seed
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let ts = seed
            .get("ts")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(now_iso);
        let actor = match seed.get("actor") {
            Some(a) if a.is_object() => a.clone(),
            Some(a) if !a.is_null() => {
                return Err("event.actor must be an object {kind,id}".to_string())
            }
            _ => json!({ "kind": "system", "id": "kernel" }),
        };
        let payload = seed.get("payload").cloned().unwrap_or(Value::Null);

        let path = self.stream_path(stream)?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("cannot create {}: {}", parent.display(), e))?;
            permm::private_dir(parent)
                .map_err(|e| format!("cannot secure {}: {}", parent.display(), e))?;
        }
        let _lock = LockFile::acquire(&path)?;

        let (last_seq, prev_hash, tail_record) = tail_of(&path)?;
        ensure_anchor_matches(&path, ChainKind::Event, tail_record.as_ref(), &self.anchor)?;
        let mut envelope = Map::new();
        envelope.insert("id".to_string(), Value::String(id));
        envelope.insert("seq".to_string(), json!(last_seq + 1));
        envelope.insert("ts".to_string(), Value::String(ts));
        envelope.insert("stream".to_string(), Value::String(stream.to_string()));
        envelope.insert("type".to_string(), Value::String(event_type));
        envelope.insert("actor".to_string(), actor);
        envelope.insert("payload".to_string(), payload);
        envelope.insert(
            "prevHash".to_string(),
            match &prev_hash {
                Some(h) => Value::String(h.clone()),
                None => Value::Null,
            },
        );
        let envelope = Value::Object(envelope);
        let hash = hash_envelope(&envelope);
        let mut envelope = envelope;
        if let Value::Object(map) = &mut envelope {
            map.insert("hash".to_string(), Value::String(hash));
        }

        append_line(&path, &envelope)?;
        let anchor_hash = anchor_digest(ChainKind::Event, &envelope, self.anchor.key());
        write_head(&path, last_seq + 1, &anchor_hash)?;
        note_appended(&path, &envelope);
        Ok(envelope)
    }

    /// Read events with `seq >= fromSeq` (default 1), at most `limit` (default all).
    /// Streams lines incrementally with a bounded 16 MiB per-line cap so long-horizon
    /// logs do not load the entire file into memory.
    pub fn read(
        &self,
        stream: &str,
        from_seq: Option<u64>,
        limit: Option<usize>,
    ) -> Result<Vec<Value>, String> {
        let path = self.stream_path(stream)?;
        let from_seq = from_seq.unwrap_or(1);
        let is_full_read = from_seq <= 1 && limit.is_none();
        let file = match fs::File::open(&path) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if is_full_read {
                    match anchor_check(
                        &read_head(&path),
                        0,
                        None,
                        ChainKind::Event,
                        &self.anchor,
                        &path.display().to_string(),
                    ) {
                        AnchorCheck::Ok => {}
                        AnchorCheck::Breach(broken_at) => {
                            return Err(format!(
                                "HZ_PRECONDITION_FAILED: event stream {stream} anchor mismatch at seq {broken_at}"
                            ));
                        }
                        AnchorCheck::Legacy(msg) => {
                            if !self.anchor.accept_legacy {
                                return Err(msg);
                            }
                        }
                    }
                }
                return Ok(Vec::new());
            }
            Err(e) => return Err(format!("cannot read {}: {}", path.display(), e)),
        };
        let mut reader = BufReader::new(file);
        let mut out = Vec::new();
        let mut expected_seq: u64 = 1;
        let mut prev_hash: Option<String> = None;
        let mut count: u64 = 0;
        let mut last_record: Option<Value> = None;
        let mut buf: Vec<u8> = Vec::new();
        let mut index: usize = 0;
        loop {
            buf.clear();
            let mut limited = reader.by_ref().take((MAX_EVENT_LINE_BYTES + 1) as u64);
            let n = limited
                .read_until(b'\n', &mut buf)
                .map_err(|e| format!("cannot read {}: {}", path.display(), e))?;
            if n == 0 {
                break;
            }
            let line_num = index + 1;
            index += 1;
            if buf.len() > MAX_EVENT_LINE_BYTES {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: event stream {stream} line {line_num} exceeds maximum size ({MAX_EVENT_LINE_BYTES} bytes)"
                ));
            }
            let line = std::str::from_utf8(&buf).map_err(|e| {
                format!(
                    "HZ_PRECONDITION_FAILED: event stream {stream} is not valid UTF-8 at line {line_num} ({e})"
                )
            })?;
            if line.trim().is_empty() {
                continue;
            }
            // D-12: unlike the append-tail cache (which may skip a torn final
            // line), a READ is a claim about the log. Skipping an unparseable
            // record would hand back a shorter "clean" list than verify_chain
            // reports, so a corrupt record fails the read and names its line.
            let event = match serde_json::from_str::<Value>(line) {
                Ok(event) => event,
                Err(e) => {
                    return Err(format!(
                        "HZ_PRECONDITION_FAILED: event stream {stream} is corrupt at line {line_num} ({e}); refusing to skip it"
                    ));
                }
            };
            if let Some(rec_stream) = event.get("stream").and_then(|v| v.as_str()) {
                if rec_stream != stream {
                    return Err(format!(
                        "HZ_PRECONDITION_FAILED: event stream {stream} contains mismatched stream {rec_stream:?} at line {line_num}"
                    ));
                }
            }
            // A-25: Verify seq continuity, prevHash linkage, and canonical hash
            // integrity during EventLog::read so tampered records are never
            // returned silently.
            let seq = event.get("seq").and_then(|v| v.as_u64());
            if seq != Some(expected_seq) {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: event stream {stream} chain seq mismatch at line {line_num} (expected {expected_seq}, got {:?})",
                    seq
                ));
            }
            let stored_hash = event.get("hash").and_then(|v| v.as_str());
            if !stored_hash.map(is_hash).unwrap_or(false) {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: event stream {stream} invalid hash at seq {expected_seq}"
                ));
            }
            let prev_field = event.get("prevHash").cloned().unwrap_or(Value::Null);
            let prev_ok = match (&prev_hash, &prev_field) {
                (None, Value::Null) => true,
                (Some(expected), Value::String(actual)) => expected == actual,
                _ => false,
            };
            if !prev_ok {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: event stream {stream} broken prevHash link at seq {expected_seq}"
                ));
            }
            let recomputed = hash_envelope(&event);
            if Some(recomputed.as_str()) != stored_hash {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: event stream {stream} hash mismatch at seq {expected_seq}"
                ));
            }
            prev_hash = stored_hash.map(|s| s.to_string());
            let seq_val = expected_seq;
            expected_seq += 1;
            count += 1;
            if is_full_read {
                last_record = Some(event.clone());
            }

            if seq_val < from_seq {
                continue;
            }
            // Check the cap before pushing so `limit: 0` really means zero events.
            if let Some(limit) = limit {
                if out.len() >= limit {
                    break;
                }
            }
            out.push(event);
        }
        // A-25: On full reads, verify `.head` anchor consistency to detect
        // tail truncation or out-of-band anchor tampering.
        if is_full_read {
            match anchor_check(
                &read_head(&path),
                count,
                last_record.as_ref(),
                ChainKind::Event,
                &self.anchor,
                &path.display().to_string(),
            ) {
                AnchorCheck::Ok => {}
                AnchorCheck::Breach(broken_at) => {
                    return Err(format!(
                        "HZ_PRECONDITION_FAILED: event stream {stream} anchor mismatch at seq {broken_at}"
                    ));
                }
                AnchorCheck::Legacy(msg) => {
                    if !self.anchor.accept_legacy {
                        return Err(msg);
                    }
                }
            }
        }
        Ok(out)
    }

    /// Walk the chain, checking seq continuity, prevHash links and recomputed hashes.
    pub fn verify(&self, stream: &str) -> Result<VerifyReport, String> {
        let path = self.stream_path(stream)?;
        verify_chain(
            read_lines(&path)?,
            ChainKind::Event,
            read_head(&path),
            &self.anchor,
            &path.display().to_string(),
        )
    }
}

/// Generic chain verification, shared by the event log and the receipt log.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ChainKind {
    Event,
    Receipt,
}

/// The anchor verdict for one completed, internally consistent chain walk.
enum AnchorCheck {
    /// Anchor matches (or no key shines light on the case: legacy unkeyed mode).
    Ok,
    /// Chain and anchor disagree; the seq to report as broken.
    Breach(u64),
    /// A legacy (unkeyed or absent) anchor while a key is configured.
    Legacy(String),
}

pub fn verify_chain(
    lines: Vec<String>,
    kind: ChainKind,
    head: HeadState,
    anchor: &AnchorConfig,
    label: &str,
) -> Result<VerifyReport, String> {
    let mut expected_seq: u64 = 1;
    let mut prev_hash: Option<String> = None;
    let mut count: u64 = 0;
    let mut last_record: Option<Value> = None;
    let hash_of = |obj: &Value| match kind {
        ChainKind::Event => crate::canon::hash_envelope(obj),
        ChainKind::Receipt => crate::receipt_schema::hash(obj)
            .unwrap_or_else(|_| "invalid_receipt_schema".to_string()),
    };

    for line in lines {
        if line.trim().is_empty() {
            continue;
        }
        let record: Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(_) => {
                return Ok(VerifyReport {
                    ok: false,
                    count,
                    broken_at: Some(expected_seq),
                })
            }
        };
        let seq = record.get("seq").and_then(|v| v.as_u64());
        let stored_hash = record.get("hash").and_then(|v| v.as_str());
        if seq != Some(expected_seq) || !stored_hash.map(is_hash).unwrap_or(false) {
            return Ok(VerifyReport {
                ok: false,
                count,
                broken_at: Some(expected_seq),
            });
        }
        let prev_field = record.get("prevHash").cloned().unwrap_or(Value::Null);
        let prev_ok = match (&prev_hash, &prev_field) {
            (None, Value::Null) => true,
            (Some(expected), Value::String(actual)) => expected == actual,
            _ => false,
        };
        if !prev_ok {
            return Ok(VerifyReport {
                ok: false,
                count,
                broken_at: Some(expected_seq),
            });
        }
        let recomputed = hash_of(&record);
        if Some(recomputed.as_str()) != stored_hash {
            return Ok(VerifyReport {
                ok: false,
                count,
                broken_at: Some(expected_seq),
            });
        }
        prev_hash = stored_hash.map(|s| s.to_string());
        count += 1;
        expected_seq += 1;
        last_record = Some(record);
    }

    // The chain is internally consistent; now compare it against its anchor.
    match anchor_check(&head, count, last_record.as_ref(), kind, anchor, label) {
        AnchorCheck::Ok => Ok(VerifyReport {
            ok: true,
            count,
            broken_at: None,
        }),
        AnchorCheck::Breach(broken_at) => Ok(VerifyReport {
            ok: false,
            count,
            broken_at: Some(broken_at),
        }),
        AnchorCheck::Legacy(message) => {
            if anchor.accept_legacy {
                Ok(VerifyReport {
                    ok: true,
                    count,
                    broken_at: None,
                })
            } else {
                Err(message)
            }
        }
    }
}

/// Integrity anchor state for a chain file.
pub enum HeadState {
    /// No `.head` file: a chain written before anchors existed.
    Absent,
    /// The `.head` file exists but cannot be read or parsed.
    Invalid,
    /// The anchor: seq and hash of the last record.
    Present(u64, String),
}

/// Where a chain file's anchor lives: `<file>.head`.
pub fn head_path(path: &Path) -> PathBuf {
    PathBuf::from(format!("{}.head", path.display()))
}

/// Atomically publish a temp file `tmp` to `dst` using `std::fs::hard_link` +
/// unlink of `tmp`, falling back safely to `std::fs::rename` on `EXDEV`,
/// `AlreadyExists`, or Windows/unsupported filesystems, followed by a
/// best-effort parent-directory fsync on Unix.
pub fn publish_atomic_link(tmp: &Path, dst: &Path) -> Result<(), String> {
    if let Ok(f) = fs::File::open(tmp) {
        let _ = f.sync_data();
    }
    match fs::hard_link(tmp, dst) {
        Ok(()) => {
            let _ = fs::remove_file(tmp);
            crate::jsonl_append::sync_jsonl_parent_dir_best_effort(dst);
            Ok(())
        }
        Err(_) => {
            // Safe fallback on EXDEV (cross-device), AlreadyExists (replacing
            // an existing target like `.head`), or Windows/FS restrictions.
            fs::rename(tmp, dst)
                .map_err(|e| format!("cannot move {} to {}: {}", tmp.display(), dst.display(), e))?;
            crate::jsonl_append::sync_jsonl_parent_dir_best_effort(dst);
            Ok(())
        }
    }
}

/// Detect and truncate an incomplete or non-JSON final line in a JSONL file
/// (e.g. from a crash mid-write) while preserving all valid prior lines.
///
/// Returns `Ok(true)` if a torn tail was truncated, `Ok(false)` if the file
/// does not exist, is empty, or already ends cleanly with a valid JSON line.
pub fn recover_torn_tail(path: &Path) -> Result<bool, String> {
    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(format!("cannot read {}: {}", path.display(), e)),
    };
    if bytes.is_empty() {
        return Ok(false);
    }

    let truncate_to: Option<usize> = if !bytes.ends_with(b"\n") {
        // Incomplete final line (missing trailing newline): truncate back to
        // just after the last newline (or 0 if no newline exists).
        let last_nl = bytes.iter().rposition(|&b| b == b'\n');
        Some(last_nl.map(|idx| idx + 1).unwrap_or(0))
    } else {
        // Ends with `\n`: inspect the final line to ensure it is valid UTF-8
        // and valid JSON.
        let without_last_nl = &bytes[..bytes.len() - 1];
        let prev_nl = without_last_nl.iter().rposition(|&b| b == b'\n');
        let line_start = prev_nl.map(|idx| idx + 1).unwrap_or(0);
        let final_line = &without_last_nl[line_start..];
        let trimmed = final_line.strip_suffix(b"\r").unwrap_or(final_line);
        let is_valid = std::str::from_utf8(trimmed)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .is_some();
        if is_valid {
            None
        } else {
            Some(line_start)
        }
    };

    let Some(new_len) = truncate_to else {
        return Ok(false);
    };

    let file = fs::OpenOptions::new()
        .write(true)
        .open(path)
        .map_err(|e| format!("cannot open {} for torn-tail recovery: {}", path.display(), e))?;
    file.set_len(new_len as u64)
        .map_err(|e| format!("cannot truncate {}: {}", path.display(), e))?;
    file.sync_data()
        .map_err(|e| format!("cannot fsync {}: {}", path.display(), e))?;
    crate::jsonl_append::sync_jsonl_parent_dir_best_effort(path);
    cache_drop(path);
    Ok(true)
}

/// Persist the anchor after each append (write + sync_data + atomic publish, so it is durable and never torn).
pub fn write_head(path: &Path, seq: u64, hash: &str) -> Result<(), String> {
    let head = head_path(path);
    let tmp = PathBuf::from(format!("{}.tmp", head.display()));
    let body = serde_json::to_string(&json!({ "hash": hash, "seq": seq }))
        .map_err(|e| format!("cannot serialize anchor: {}", e))?;
    permm::write_new(&tmp, format!("{}\n", body).as_bytes())
        .map_err(|e| format!("cannot write {}: {}", tmp.display(), e))?;
    publish_atomic_link(&tmp, &head)
}

/// Read a chain file's anchor.
/// Only `NotFound` maps to `HeadState::Absent`; permission/I/O errors return
/// `HeadState::Invalid` so inaccessible evidence never looks like an absent anchor.
pub fn read_head(path: &Path) -> HeadState {
    let head = head_path(path);
    let text = match fs::read_to_string(&head) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return HeadState::Absent,
        Err(_) => return HeadState::Invalid,
    };
    let Ok(value) = serde_json::from_str::<Value>(text.trim()) else {
        return HeadState::Invalid;
    };
    match (
        value.get("seq").and_then(|v| v.as_u64()),
        value.get("hash").and_then(|v| v.as_str()),
    ) {
        (Some(seq), Some(hash)) => HeadState::Present(seq, hash.to_string()),
        _ => HeadState::Invalid,
    }
}

/// Refuse to extend a chain whose tail disagrees with its anchor: appending
/// onto a truncated or rewritten tail would silently bless the edit.
///
/// Keyed mode compares the anchor against HMAC-SHA256(key, tail preimage); a
/// legacy anchor over an intact tail is refused too (a rewriter could simply
/// keep the old unkeyed anchor) unless `accept_legacy` was set explicitly.
pub fn ensure_anchor_matches(
    path: &Path,
    kind: ChainKind,
    tail: Option<&Value>,
    anchor: &AnchorConfig,
) -> Result<(), String> {
    let tail_seq = tail
        .and_then(|record| record.get("seq").and_then(|v| v.as_u64()))
        .unwrap_or(0);
    let tail_hash = tail.and_then(|record| record.get("hash").and_then(|v| v.as_str()));
    let key = anchor.key();
    match read_head(path) {
        HeadState::Absent => {
            if key.is_some() && tail_seq > 0 && !anchor.accept_legacy {
                return Err(legacy_anchor_refusal(&format!(
                    "chain {} has {} record(s) but no anchor",
                    path.display(),
                    tail_seq
                )));
            }
            Ok(())
        }
        HeadState::Invalid => Err(format!(
            "chain anchor for {} is unreadable; refusing to append",
            path.display()
        )),
        HeadState::Present(seq, hash) => {
            if seq == tail_seq {
                if tail_seq == 0 {
                    return Ok(());
                }
                if let (Some(key), Some(record)) = (key, tail) {
                    if anchor_digest(kind, record, Some(key)) == hash {
                        return Ok(());
                    }
                    if tail_hash == Some(hash.as_str()) {
                        // An unkeyed anchor over an intact tail: legacy shape.
                        if anchor.accept_legacy {
                            return Ok(());
                        }
                        return Err(legacy_anchor_refusal(&format!(
                            "chain {} is anchored with an unkeyed anchor",
                            path.display()
                        )));
                    }
                } else if let (None, Some(tail_hash)) = (key, tail_hash) {
                    if tail_hash == hash {
                        return Ok(());
                    }
                }
            }
            Err(format!(
                "chain tail (seq {}, hash {:?}) disagrees with its anchor (seq {}, hash {}); refusing to append",
                tail_seq, tail_hash, seq, hash
            ))
        }
    }
}

/// Compare a completed, internally consistent walk of `count` records against
/// its anchor. Returns the anchor verdict (Ok / Breach(seq) / Legacy(message)).
fn anchor_check(
    head: &HeadState,
    count: u64,
    last: Option<&Value>,
    kind: ChainKind,
    anchor: &AnchorConfig,
    label: &str,
) -> AnchorCheck {
    match head {
        HeadState::Absent => {
            // Unkeyed: an absent anchor is a legacy chain. Keyed: a non-empty
            // chain without its anchor has lost exactly the material the key
            // protects, so it fails closed.
            if anchor.key().is_some() && count > 0 {
                AnchorCheck::Legacy(legacy_anchor_refusal(&format!(
                    "chain {} has {} record(s) but no anchor",
                    label, count
                )))
            } else {
                AnchorCheck::Ok
            }
        }
        HeadState::Invalid => AnchorCheck::Breach(count + 1),
        HeadState::Present(seq, hash) => {
            if *seq > count {
                return AnchorCheck::Breach(count + 1); // records were removed from the tail
            }
            if *seq < count {
                return AnchorCheck::Breach(seq + 1); // records exist the anchor never saw
            }
            if count == 0 {
                return AnchorCheck::Ok;
            }
            let Some(record) = last else {
                return AnchorCheck::Breach(count);
            };
            match anchor.key() {
                None => {
                    if record.get("hash").and_then(|v| v.as_str()) != Some(hash.as_str()) {
                        AnchorCheck::Breach(count) // the tail record was rewritten
                    } else {
                        AnchorCheck::Ok
                    }
                }
                Some(key) => {
                    if anchor_digest(kind, record, Some(key)) == *hash {
                        return AnchorCheck::Ok;
                    }
                    let stored = record.get("hash").and_then(|v| v.as_str());
                    if stored == Some(hash.as_str()) {
                        AnchorCheck::Legacy(legacy_anchor_refusal(&format!(
                            "chain {} is anchored with an unkeyed anchor",
                            label
                        )))
                    } else {
                        AnchorCheck::Breach(count)
                    }
                }
            }
        }
    }
}

/// (seq, hash, last well-formed record) of the file, or (0, None, None) for an
/// empty/absent file. The record itself is needed to recompute a keyed anchor.
///
/// A per-process cache keeps appends linear: appending to a chain used to read
/// and parse every record on every append (measured 1.25 ms at 200 records →
/// 12.3 ms at 2,200). The cache is keyed by path and stores the file state
/// (len, mtime) it describes, the offset just past the last complete line, and
/// the tail record. On a (len, mtime) match the cached tail is NOT trusted
/// blindly: an in-place rewrite that preserves byte length and lands within the
/// same mtime tick leaves (len, mtime) unchanged, so the cached last-record
/// region is cheaply re-read from disk and its `seq`/`hash` confirmed to still
/// match the cached entry before the tail is served. If that re-read fails,
/// does not parse, or disagrees (the same-length/same-mtime-tick forgery), the
/// entry is dropped and the whole file is rescanned so the real (tampered) tail
/// is seen and the append is refused by the anchor check. When the file grew,
/// only the delta from the cached offset is parsed and must chain
/// (first new record's `prevHash` equals the cached hash); on shrink, rewrite,
/// an unchainable delta or any read error the whole file is rescanned exactly
/// as before. `note_appended` refreshes the entry after this process appends.
/// The append lockfile still serializes writers, so the cache only ever skips
/// work this process can prove is redundant.
pub fn tail_of(path: &Path) -> Result<(u64, Option<String>, Option<Value>), String> {
    let meta = match fs::metadata(path) {
        Ok(meta) => Some(meta),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        // A chain that exists but cannot be stat'ed is unreadable material:
        // refuse rather than pretending it is empty (fail closed).
        Err(e) => return Err(format!("cannot read {}: {}", path.display(), e)),
    };
    let (len, mtime) = match &meta {
        Some(meta) => (meta.len(), meta.modified().ok()),
        None => (0, None),
    };

    if let Some(entry) = cache_get(path) {
        // (len, mtime) match: likely unchanged, but an in-place rewrite that
        // preserves byte length within the same mtime tick leaves both equal.
        // Re-read only the cached last-record region and confirm it still
        // matches before trusting the cached tail; otherwise drop and rescan.
        // On every INTERIOR_CHECKPOINT_INTERVAL-th append, also verify a
        // rotating embedded interior checkpoint in O(1) so in-place interior
        // tampering is surfaced during warm-cache appends without regressing
        // throughput. Full-chain interior verification remains in `log.verify`.
        if entry.len == len && entry.mtime == mtime {
            if cached_tail_still_on_disk(path, &entry) {
                verify_periodic_interior_checkpoint(path, &entry)?;
                return Ok((entry.seq, entry.hash.clone(), entry.record.clone()));
            }
            cache_drop(path);
        } else if meta.is_some() && entry.len == len {
            // Same byte length with a newer mtime can indicate an in-place
            // rewrite; run the rotating interior checkpoint check before rescan.
            verify_periodic_interior_checkpoint(path, &entry)?;
        }
        // The file grew: read only the new bytes; the delta must chain.
        if meta.is_some() && entry.len < len {
            if let Some(entry) = extend_tail_from_delta(path, &entry, len, mtime) {
                cache_put(path, entry.clone());
                return Ok((entry.seq, entry.hash, entry.record));
            }
        }
    }

    // Never seen, shrank, rewritten, unchainable or unreadable: full rescan.
    let entry = full_tail_scan(path, len, mtime, meta.is_some())?;
    cache_put(path, entry.clone());
    Ok((entry.seq, entry.hash, entry.record))
}

/// Embedded checkpoint of one interior chain record, storing its byte range
/// and canonical content digest so warm-cache appends can re-verify a rotating
/// interior sample in O(1) without scanning the entire file.
#[derive(Clone)]
struct InteriorCheckpoint {
    offset: u64,
    len: u64,
    seq: u64,
    hash: String,
    prev_hash: Option<String>,
    content_digest: String,
}

/// One chain file's tail as of `len`/`mtime`; `line_end` is the offset just
/// past the last complete (`\n`-terminated) line — where a delta starts.
#[derive(Clone)]
struct TailCacheEntry {
    len: u64,
    mtime: Option<SystemTime>,
    line_end: u64,
    seq: u64,
    hash: Option<String>,
    record: Option<Value>,
    checkpoints: Vec<InteriorCheckpoint>,
}

fn checkpoint_content_digest(record: &Value) -> String {
    crate::canon::sha256_hex(&crate::canon::canonical_json(record))
}

fn recomputed_record_hash(record: &Value) -> Option<String> {
    if record.get("stream").is_some() {
        Some(hash_envelope(record))
    } else if record.get("action").is_some() && record.get("tool").is_some() {
        crate::receipt_schema::hash(record).ok()
    } else {
        None
    }
}

fn maybe_record_checkpoint(
    checkpoints: &mut Vec<InteriorCheckpoint>,
    offset: u64,
    len: u64,
    record: &Value,
) {
    let Some(seq) = record.get("seq").and_then(|v| v.as_u64()) else {
        return;
    };
    if seq != 1 && seq % INTERIOR_CHECKPOINT_INTERVAL != 0 {
        return;
    }
    let Some(hash) = record.get("hash").and_then(|v| v.as_str()) else {
        return;
    };
    let prev_hash = record
        .get("prevHash")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let cp = InteriorCheckpoint {
        offset,
        len,
        seq,
        hash: hash.to_string(),
        prev_hash,
        content_digest: checkpoint_content_digest(record),
    };
    if let Some(existing) = checkpoints.iter_mut().find(|c| c.seq == seq) {
        *existing = cp;
        return;
    }
    if checkpoints.len() < MAX_EMBEDDED_CHECKPOINTS {
        checkpoints.push(cp);
    } else {
        // Keep index 0 (seq 1 genesis checkpoint) pinned; rotate remaining slots.
        let slot = 1 + (((seq / INTERIOR_CHECKPOINT_INTERVAL) as usize)
            % (MAX_EMBEDDED_CHECKPOINTS - 1));
        checkpoints[slot] = cp;
    }
}

fn verify_interior_checkpoint(path: &Path, cp: &InteriorCheckpoint) -> bool {
    if cp.len == 0 {
        return false;
    }
    let Ok(mut file) = File::open(path) else {
        return false;
    };
    if file.seek(SeekFrom::Start(cp.offset)).is_err() {
        return false;
    }
    let mut buf = vec![0u8; cp.len as usize];
    if file.read_exact(&mut buf).is_err() {
        return false;
    }
    let Ok(text) = String::from_utf8(buf) else {
        return false;
    };
    let Some(body) = text.strip_suffix('\n') else {
        return false;
    };
    let Ok(value) = serde_json::from_str::<Value>(body) else {
        return false;
    };
    let seq = value.get("seq").and_then(|v| v.as_u64());
    let hash = value.get("hash").and_then(|v| v.as_str());
    let prev_hash = value.get("prevHash").and_then(|v| v.as_str());
    seq == Some(cp.seq)
        && hash == Some(cp.hash.as_str())
        && prev_hash == cp.prev_hash.as_deref()
        && checkpoint_content_digest(&value) == cp.content_digest
        && recomputed_record_hash(&value).as_deref() == Some(cp.hash.as_str())
}

fn verify_periodic_interior_checkpoint(
    path: &Path,
    entry: &TailCacheEntry,
) -> Result<(), String> {
    if entry.seq <= 1
        || !entry.seq.is_multiple_of(INTERIOR_CHECKPOINT_INTERVAL)
        || entry.checkpoints.is_empty()
    {
        return Ok(());
    }
    let idx = ((entry.seq / INTERIOR_CHECKPOINT_INTERVAL) as usize - 1) % entry.checkpoints.len();
    let cp = &entry.checkpoints[idx];
    if !verify_interior_checkpoint(path, cp) {
        cache_drop(path);
        return Err(format!(
            "HZ_PRECONDITION_FAILED: interior chain checkpoint mismatch at seq {} in {}; run log.verify for full-chain audit",
            cp.seq,
            path.display()
        ));
    }
    Ok(())
}

fn tail_cache() -> &'static Mutex<HashMap<PathBuf, TailCacheEntry>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, TailCacheEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cache_get(path: &Path) -> Option<TailCacheEntry> {
    tail_cache().lock().ok()?.get(path).cloned()
}

fn cache_put(path: &Path, entry: TailCacheEntry) {
    if let Ok(mut cache) = tail_cache().lock() {
        cache.insert(path.to_path_buf(), entry);
    }
}

fn cache_drop(path: &Path) {
    if let Ok(mut cache) = tail_cache().lock() {
        cache.remove(path);
    }
}

/// Remember the record this process just appended, so the next append can skip
/// the file read entirely. If the file did not end at a line boundary before
/// the append (a partial line from a crashed writer), the new record is glued
/// to it and is not a complete line: drop the cache and let the next append
/// rescan instead of inventing a tail.
pub fn note_appended(path: &Path, record: &Value) {
    let Ok(meta) = fs::metadata(path) else {
        cache_drop(path);
        return;
    };
    let prev = cache_get(path);
    let ended_at_line_boundary = prev
        .as_ref()
        .map(|entry| entry.len == entry.line_end)
        .unwrap_or(false);
    if !ended_at_line_boundary {
        cache_drop(path);
        return;
    }
    let prev_line_end = prev.as_ref().map(|e| e.line_end).unwrap_or(0);
    let mut checkpoints = prev.map(|e| e.checkpoints).unwrap_or_default();
    let new_len = meta.len();
    if new_len > prev_line_end {
        maybe_record_checkpoint(&mut checkpoints, prev_line_end, new_len - prev_line_end, record);
    }
    cache_put(
        path,
        TailCacheEntry {
            len: new_len,
            mtime: meta.modified().ok(),
            line_end: new_len,
            seq: record.get("seq").and_then(|v| v.as_u64()).unwrap_or(0),
            hash: record
                .get("hash")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            record: Some(record.clone()),
            checkpoints,
        },
    );
}

/// Parse the whole file once; mirrors the historical `tail_of` walk exactly.
fn full_tail_scan(
    path: &Path,
    len: u64,
    mtime: Option<SystemTime>,
    exists: bool,
) -> Result<TailCacheEntry, String> {
    if !exists {
        return Ok(TailCacheEntry {
            len: 0,
            mtime: None,
            line_end: 0,
            seq: 0,
            hash: None,
            record: None,
            checkpoints: Vec::new(),
        });
    }
    let bytes = fs::read(path).map_err(|e| format!("cannot read {}: {}", path.display(), e))?;
    let text =
        String::from_utf8(bytes).map_err(|e| format!("cannot read {}: {}", path.display(), e))?;
    let (seq, hash, record, checkpoints) = tail_from_text(&text);
    let line_end = match text.rfind('\n') {
        Some(index) => index as u64 + 1,
        None => 0,
    };
    Ok(TailCacheEntry {
        len,
        mtime,
        line_end,
        seq,
        hash,
        record,
        checkpoints,
    })
}

/// The last well-formed record of a full chain text: exact port of the old
/// per-append walk (`seq >= last_seq` means a later same-seq record wins),
/// also populating embedded interior checkpoints in the same single pass.
fn tail_from_text(text: &str) -> (u64, Option<String>, Option<Value>, Vec<InteriorCheckpoint>) {
    let mut last_seq = 0u64;
    let mut last_hash = None;
    let mut last_record = None;
    let mut checkpoints = Vec::new();
    let mut offset = 0u64;
    for line in text.split_inclusive('\n') {
        let complete = line.ends_with('\n');
        let line_len = line.len() as u64;
        let line_start = offset;
        offset += line_len;
        let body = if complete {
            &line[..line.len() - 1]
        } else {
            line
        };
        let Ok(value) = serde_json::from_str::<Value>(body) else {
            continue;
        };
        if complete {
            maybe_record_checkpoint(&mut checkpoints, line_start, line_len, &value);
        }
        if let Some(seq) = value.get("seq").and_then(|v| v.as_u64()) {
            if seq >= last_seq {
                last_seq = seq;
                last_hash = value
                    .get("hash")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                last_record = Some(value);
            }
        }
    }
    (last_seq, last_hash, last_record, checkpoints)
}

/// Extend a cached tail by reading only `[entry.line_end, len)`. Returns `None`
/// when the delta cannot be trusted (open/read error, non-UTF-8, an unparseable
/// first line, or a first record that does not chain onto the cached hash), in
/// which case the caller falls back to a full rescan.
fn extend_tail_from_delta(
    path: &Path,
    entry: &TailCacheEntry,
    len: u64,
    mtime: Option<SystemTime>,
) -> Option<TailCacheEntry> {
    if entry.line_end > len {
        return None;
    }
    let mut file = File::open(path).ok()?;
    file.seek(SeekFrom::Start(entry.line_end)).ok()?;
    let mut buf = vec![0u8; (len - entry.line_end) as usize];
    file.read_exact(&mut buf).ok()?;
    let text = String::from_utf8(buf).ok()?;

    let mut seq = entry.seq;
    let mut hash = entry.hash.clone();
    let mut record = entry.record.clone();
    let mut checkpoints = entry.checkpoints.clone();
    let mut first = true;
    let mut delta_line_end = 0u64;
    let mut offset = 0u64;
    for line in text.split_inclusive('\n') {
        let complete = line.ends_with('\n');
        let line_start = offset;
        let line_len = line.len() as u64;
        let body = if complete {
            &line[..line.len() - 1]
        } else {
            line
        };
        if complete {
            delta_line_end = offset + line_len;
        }
        offset += line_len;
        if body.is_empty() {
            continue; // blank separators are not records
        }
        let Ok(value) = serde_json::from_str::<Value>(body) else {
            if first {
                return None; // cannot prove the chain continues: rescan
            }
            continue; // mirror the full walk: malformed lines are skipped
        };
        let Some(value_seq) = value.get("seq").and_then(|v| v.as_u64()) else {
            if first {
                return None;
            }
            continue;
        };
        if first {
            let prev = value.get("prevHash").cloned().unwrap_or(Value::Null);
            let chains = match (&entry.hash, &prev) {
                (None, Value::Null) => true,
                (Some(expected), Value::String(actual)) => expected == actual,
                _ => false,
            };
            if !chains || value_seq != entry.seq + 1 {
                return None; // the delta does not continue this chain: rescan
            }
            first = false;
        }
        if complete {
            maybe_record_checkpoint(
                &mut checkpoints,
                entry.line_end + line_start,
                line_len,
                &value,
            );
        }
        if value_seq >= seq {
            seq = value_seq;
            hash = value
                .get("hash")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            record = Some(value);
        }
    }
    Some(TailCacheEntry {
        len,
        mtime,
        line_end: entry.line_end + delta_line_end,
        seq,
        hash,
        record,
        checkpoints,
    })
}

/// Cheaply confirm the cached tail record is still the one on disk when
/// (len, mtime) matched. An in-place rewrite that preserves byte length and
/// lands in the same mtime tick is invisible to the (len, mtime) key, so we
/// re-read ONLY the last record's byte region (the serialized-record-plus-`\n`
/// span ending at `entry.line_end`, via the same narrow open+seek+read_exact
/// `extend_tail_from_delta` uses), parse it, and
/// require its `seq` and `hash` to still equal the cached entry's. Returns
/// `false` on any read/parse error or disagreement, so the caller drops the
/// stale entry and falls back to a full rescan (which sees the tampered tail).
fn cached_tail_still_on_disk(path: &Path, entry: &TailCacheEntry) -> bool {
    // An empty chain has no last-record bytes to re-validate; trust the entry
    // only if it genuinely described an empty file ending at a line boundary.
    let Some(record) = &entry.record else {
        return entry.len == 0 && entry.line_end == 0;
    };
    // The cached tail's last line is `<serialized record>\n`, written just past
    // `line_end`'s preceding complete line. Its serialized length lets us read
    // exactly that record's byte region `[start, line_end)` and no more.
    let Ok(serialized) = serde_json::to_string(record) else {
        return false;
    };
    // The record plus its trailing newline must fit inside the cached file; the
    // last line starts one line-length-plus-newline before the last boundary.
    let line_bytes = serialized.len() as u64 + 1;
    if entry.line_end > entry.len || line_bytes > entry.line_end {
        return false;
    }
    let start = entry.line_end - line_bytes;
    let Ok(mut file) = File::open(path) else {
        return false;
    };
    if file.seek(SeekFrom::Start(start)).is_err() {
        return false;
    }
    let mut buf = vec![0u8; line_bytes as usize];
    if file.read_exact(&mut buf).is_err() {
        return false;
    }
    let Ok(text) = String::from_utf8(buf) else {
        return false;
    };
    // The region is the last record line plus its trailing newline.
    let Some(body) = text.strip_suffix('\n') else {
        return false;
    };
    let Ok(value) = serde_json::from_str::<Value>(body) else {
        return false;
    };
    let seq = value.get("seq").and_then(|v| v.as_u64());
    let hash = value
        .get("hash")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    // The record's identity (seq + hash) must still match what we cached; an
    // in-place same-length rewrite that changes the hash is caught here.
    seq == Some(entry.seq) && hash == entry.hash
}

pub fn read_lines(path: &Path) -> Result<Vec<String>, String> {
    let file = match File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("cannot read {}: {}", path.display(), e)),
    };
    let reader = BufReader::new(file);
    let mut lines = Vec::new();
    for line in reader.lines() {
        match line {
            Ok(l) => lines.push(l),
            Err(e) => return Err(format!("cannot read {}: {}", path.display(), e)),
        }
    }
    Ok(lines)
}

fn append_line(path: &Path, value: &Value) -> Result<(), String> {
    let line = serde_json::to_string(value).map_err(|e| format!("cannot serialize: {}", e))?;
    let mut file = permm::append_options()
        .open(path)
        .map_err(|e| format!("cannot open {}: {}", path.display(), e))?;
    file.write_all(line.as_bytes())
        .and_then(|_| file.write_all(b"\n"))
        .and_then(|_| file.flush())
        .map_err(|e| format!("cannot append to {}: {}", path.display(), e))?;
    crate::jsonl_append::sync_jsonl_append(path, &file)
        .map_err(|e| format!("cannot fsync {}: {}", path.display(), e))?;
    Ok(())
}

/// Exclusive OS file lock holding `<path>.lock` via `ExclusiveOsFileLock`.
/// Never unlinked on drop; the OS releases the lock automatically on drop or
/// process exit/crash, eliminating age-based stale-takeover double-write windows.
pub struct LockFile {
    _lock: ExclusiveOsFileLock,
}

impl LockFile {
    pub fn acquire(target: &Path) -> Result<LockFile, String> {
        let lock_path = PathBuf::from(format!("{}.lock", target.display()));
        let lock = ExclusiveOsFileLock::acquire(&lock_path, LOCK_MAX_WAIT)?;
        Ok(LockFile { _lock: lock })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("hz-eventlog-{}-{}", tag, Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("scratch dir");
        dir
    }

    /// The tail cache must not change semantics at scale: 20k appends through
    /// one EventLog (cache warm after every one) still form a verifiable chain.
    #[test]
    fn tail_cache_keeps_a_20k_chain_verifiable() {
        let dir = scratch("cache-20k");
        let log = EventLog::new_with_anchor(&dir, AnchorConfig::default());
        let stream = "session:cache-20k";
        for i in 0..20_000u64 {
            log.append(
                stream,
                &json!({ "type": "message.delta", "payload": { "i": i } }),
            )
            .unwrap_or_else(|e| panic!("append {} failed: {}", i, e));
        }
        let report = log.verify(stream).expect("verify");
        assert!(report.ok, "20k chain must verify: {:?}", report.to_json());
        assert_eq!(report.count, 20_000);
        let _ = fs::remove_dir_all(&dir);
    }

    /// A warm cache must not hide a truncated tail: the append still refuses.
    #[test]
    fn warm_cache_still_refuses_a_truncated_tail() {
        let dir = scratch("cache-truncate");
        let log = EventLog::new_with_anchor(&dir, AnchorConfig::default());
        let stream = "session:cache-truncate";
        for i in 0..3u64 {
            log.append(
                stream,
                &json!({ "type": "message.delta", "payload": { "i": i } }),
            )
            .expect("append");
        }
        let path = log.stream_path(stream).expect("stream path");
        let text = fs::read_to_string(&path).expect("read chain");
        let lines: Vec<&str> = text.lines().collect();
        let truncated = format!("{}\n", lines[..lines.len() - 1].join("\n"));
        fs::write(&path, &truncated).expect("truncate");

        let err = log
            .append(
                stream,
                &json!({ "type": "message.delta", "payload": { "i": 9 } }),
            )
            .expect_err("a truncated tail must not be extended");
        assert!(err.contains("anchor"), "unexpected refusal: {}", err);
        assert_eq!(fs::read_to_string(&path).unwrap(), truncated);
        let _ = fs::remove_dir_all(&dir);
    }

    /// D-12: a malformed record is a corrupt stream, not a record to skip. An
    /// unverified reader must not see a shorter "clean" log than verify reports.
    #[test]
    fn read_refuses_a_malformed_record_instead_of_skipping_it() {
        let dir = scratch("read-corrupt");
        let log = EventLog::new_with_anchor(&dir, AnchorConfig::default());
        let stream = "session:read-corrupt";
        for i in 0..3u64 {
            log.append(
                stream,
                &json!({ "type": "message.delta", "payload": { "i": i } }),
            )
            .expect("append");
        }
        let path = log.stream_path(stream).expect("stream path");
        let text = fs::read_to_string(&path).expect("read chain");
        let mut lines: Vec<String> = text.lines().map(|line| line.to_string()).collect();
        lines[1] = "{\"not\": an event".to_string();
        fs::write(&path, format!("{}\n", lines.join("\n"))).expect("corrupt middle record");

        let err = log
            .read(stream, None, None)
            .expect_err("a corrupt record must fail the read");
        assert!(err.contains("corrupt"), "unexpected refusal: {}", err);
        assert!(
            err.contains("line 2"),
            "the refusal must name the line: {}",
            err
        );
        let _ = fs::remove_dir_all(&dir);
    }

    /// A warm cache must not hide a rewritten tail: appending is still refused.
    #[test]
    fn warm_cache_still_refuses_a_rewritten_tail() {
        let dir = scratch("cache-rewrite");
        let log = EventLog::new_with_anchor(&dir, AnchorConfig::default());
        let stream = "session:cache-rewrite";
        for i in 0..3u64 {
            log.append(
                stream,
                &json!({ "type": "message.delta", "payload": { "i": i } }),
            )
            .expect("append");
        }
        let path = log.stream_path(stream).expect("stream path");
        let text = fs::read_to_string(&path).expect("read chain");
        let mut lines: Vec<String> = text.lines().map(|line| line.to_string()).collect();
        let mut forged: Value = serde_json::from_str(&lines[2]).expect("parse last record");
        forged["hash"] = json!("deadbeef".repeat(8));
        lines[2] = serde_json::to_string(&forged).expect("serialize");
        fs::write(&path, format!("{}\n", lines.join("\n"))).expect("rewrite tail");

        let err = log
            .append(
                stream,
                &json!({ "type": "message.delta", "payload": { "i": 9 } }),
            )
            .expect_err("a rewritten tail must not be extended");
        assert!(err.contains("anchor"), "unexpected refusal: {}", err);
        let _ = fs::remove_dir_all(&dir);
    }

    /// Periodic embedded interior checkpoints must catch an in-place interior
    /// tamper (same byte length, untouched tail & anchor) on the warm-cache
    /// append path without needing an O(N) scan on every append.
    #[test]
    fn warm_cache_periodic_checkpoint_detects_interior_tamper() {
        let dir = scratch("cache-interior-checkpoint");
        let log = EventLog::new_with_anchor(&dir, AnchorConfig::default());
        let stream = "session:cache-interior-checkpoint";
        for i in 0..INTERIOR_CHECKPOINT_INTERVAL {
            log.append(
                stream,
                &json!({ "type": "message.delta", "payload": { "msg": format!("val-{i:04}") } }),
            )
            .expect("append");
        }
        let path = log.stream_path(stream).expect("stream path");
        let text = fs::read_to_string(&path).expect("read chain");
        let mut lines: Vec<String> = text.lines().map(|line| line.to_string()).collect();
        // Tamper with seq 1 payload in-place with identical byte length, leaving
        // the tail record and `.head` anchor completely untouched.
        let orig_len = lines[0].len();
        lines[0] = lines[0].replacen("val-0000", "tampered", 1);
        assert_eq!(lines[0].len(), orig_len);
        fs::write(&path, format!("{}\n", lines.join("\n"))).expect("tamper interior");

        let err = log
            .append(
                stream,
                &json!({ "type": "message.delta", "payload": { "msg": "after" } }),
            )
            .expect_err("interior checkpoint tamper must refuse append");
        assert!(
            err.contains("interior chain checkpoint mismatch"),
            "unexpected refusal: {err}"
        );
        // Full log.verify also catches the interior tamper at seq 1.
        let report = log.verify(stream).expect("verify");
        assert!(!report.ok);
        assert_eq!(report.broken_at, Some(1));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn publish_atomic_link_creates_and_replaces_target_cleaning_tmp() {
        let dir = scratch("atomic-link");
        let tmp1 = dir.join("anchor.tmp");
        let dst = dir.join("anchor.head");

        // Initial publish (hard_link + unlink path)
        fs::write(&tmp1, b"{\"seq\":1}\n").unwrap();
        publish_atomic_link(&tmp1, &dst).expect("initial atomic publish");
        assert!(!tmp1.exists(), "tmp should be unlinked after publish");
        assert_eq!(fs::read_to_string(&dst).unwrap(), "{\"seq\":1}\n");

        // Replacement publish (dst exists -> safe rename fallback)
        let tmp2 = dir.join("anchor2.tmp");
        fs::write(&tmp2, b"{\"seq\":2}\n").unwrap();
        publish_atomic_link(&tmp2, &dst).expect("replacement atomic publish");
        assert!(!tmp2.exists(), "tmp2 should be moved/unlinked after publish");
        assert_eq!(fs::read_to_string(&dst).unwrap(), "{\"seq\":2}\n");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn recover_torn_tail_truncates_incomplete_or_non_json_final_line_preserving_prior() {
        let dir = scratch("torn-tail");
        let path = dir.join("stream.jsonl");

        // Missing file -> Ok(false)
        assert!(!recover_torn_tail(&path).unwrap());

        // Clean file -> Ok(false), untouched
        let clean = "{\"seq\":1,\"ok\":true}\n{\"seq\":2,\"ok\":true}\n";
        fs::write(&path, clean).unwrap();
        assert!(!recover_torn_tail(&path).unwrap());
        assert_eq!(fs::read_to_string(&path).unwrap(), clean);

        // Incomplete final line (missing trailing newline) -> truncated, prior lines intact
        let torn_no_nl = format!("{}{}", clean, "{\"seq\":3,\"partial\":");
        fs::write(&path, &torn_no_nl).unwrap();
        assert!(recover_torn_tail(&path).unwrap());
        assert_eq!(fs::read_to_string(&path).unwrap(), clean);

        // Non-JSON final line ending with newline -> truncated, prior lines intact
        let torn_bad_json = format!("{}not-valid-json\n", clean);
        fs::write(&path, &torn_bad_json).unwrap();
        assert!(recover_torn_tail(&path).unwrap());
        assert_eq!(fs::read_to_string(&path).unwrap(), clean);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn anchor_config_from_env_or_state_dir_creates_key_and_preserves_legacy_heads() {
        // Guard against ambient HZ_ANCHOR_KEY in the test environment.
        let prev = std::env::var("HZ_ANCHOR_KEY").ok();
        std::env::remove_var("HZ_ANCHOR_KEY");

        // 1. Fresh state dir -> creates persistent 32-byte .anchor.key, accept_legacy=false.
        let fresh = scratch("a03-fresh");
        let cfg1 = AnchorConfig::from_env_or_state_dir(&fresh).expect("create anchor key");
        assert!(fresh.join(ANCHOR_KEY_FILENAME).is_file());
        assert_eq!(cfg1.key().map(|k| k.len()), Some(32));
        assert!(!cfg1.accept_legacy);
        let cfg2 = AnchorConfig::from_env_or_state_dir(&fresh).expect("reload anchor key");
        assert_eq!(cfg1.key(), cfg2.key());

        // 2. Existing unkeyed chain (.head present, no .anchor.key yet) -> creates key AND
        //    sets accept_legacy=true so existing unkeyed chains still verify/append.
        let legacy = scratch("a03-legacy");
        let legacy_log = EventLog::new_with_anchor(&legacy, AnchorConfig::default());
        legacy_log
            .append("session:leg", &json!({ "type": "session.start", "payload": {} }))
            .expect("legacy append");
        assert!(!legacy.join(ANCHOR_KEY_FILENAME).exists());
        let upgraded = AnchorConfig::from_env_or_state_dir(&legacy).expect("upgrade anchor key");
        assert!(legacy.join(ANCHOR_KEY_FILENAME).is_file());
        assert!(upgraded.key().is_some());
        assert!(upgraded.accept_legacy);
        let upgraded_log = EventLog::new_with_anchor(&legacy, upgraded);
        assert!(upgraded_log.verify("session:leg").unwrap().ok);
        upgraded_log
            .append("session:leg", &json!({ "type": "session.end", "payload": {} }))
            .expect("append onto legacy chain after upgrade");

        if let Some(v) = prev {
            std::env::set_var("HZ_ANCHOR_KEY", v);
        }
        let _ = fs::remove_dir_all(&fresh);
        let _ = fs::remove_dir_all(&legacy);
    }

    #[test]
    fn eventlog_read_rejects_tampered_seq_prevhash_or_hash() {
        let dir = scratch("a25-read-verify");
        let log = EventLog::new_with_anchor(&dir, AnchorConfig::default());
        let stream = "session:a25";
        log.append(stream, &json!({ "type": "session.start", "payload": { "n": 1 } }))
            .unwrap();
        log.append(stream, &json!({ "type": "message.delta", "payload": { "n": 2 } }))
            .unwrap();
        assert_eq!(log.read(stream, None, None).unwrap().len(), 2);

        let path = log.stream_path(stream).unwrap();
        let orig = fs::read_to_string(&path).unwrap();

        // 1. Tamper payload (breaks hash integrity).
        let tampered_hash = orig.replacen("\"n\":2", "\"n\":9", 1);
        fs::write(&path, &tampered_hash).unwrap();
        let err = log.read(stream, None, None).unwrap_err();
        assert!(err.contains("hash mismatch"), "{err}");

        // 2. Tamper seq continuity (skip seq 1 -> 5).
        let mut lines: Vec<Value> = orig
            .lines()
            .map(|l| serde_json::from_str::<Value>(l).unwrap())
            .collect();
        lines[1]["seq"] = json!(5);
        let tampered_seq = lines
            .iter()
            .map(|v| serde_json::to_string(v).unwrap())
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        fs::write(&path, &tampered_seq).unwrap();
        let err = log.read(stream, None, None).unwrap_err();
        assert!(err.contains("seq mismatch"), "{err}");

        // 3. Tamper prevHash linkage.
        let mut lines2: Vec<Value> = orig
            .lines()
            .map(|l| serde_json::from_str::<Value>(l).unwrap())
            .collect();
        lines2[1]["prevHash"] = json!("0".repeat(64));
        let tampered_prev = lines2
            .iter()
            .map(|v| serde_json::to_string(v).unwrap())
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        fs::write(&path, &tampered_prev).unwrap();
        let err = log.read(stream, None, None).unwrap_err();
        assert!(err.contains("prevHash"), "{err}");

        // 4. Restore valid log, then truncate tail (or tamper .head) -> full read rejects anchor mismatch.
        fs::write(&path, &orig).unwrap();
        assert_eq!(log.read(stream, None, None).unwrap().len(), 2);
        let first_line = orig.lines().next().unwrap();
        fs::write(&path, format!("{first_line}\n")).unwrap();
        let err = log.read(stream, None, None).unwrap_err();
        assert!(err.contains("anchor mismatch"), "{err}");

        let _ = fs::remove_dir_all(&dir);
    }
}
