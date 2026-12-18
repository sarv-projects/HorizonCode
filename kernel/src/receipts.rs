//! Append-only receipt log: `<state-dir>/receipts.jsonl`.
//!
//! Same chaining rules as the event log: `seq` (last+1 from 1), `prevHash`
//! (previous receipt hash, `null` first) and `hash` = sha256 of canonical JSON of
//! every other field. `leaseId` is omitted when the caller did not supply one.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Map, Value};
use uuid::Uuid;

use crate::eventlog::{
    anchor_digest, ensure_anchor_matches, read_head, tail_of, verify_chain, AnchorConfig,
    ChainKind, LockFile, VerifyReport,
};
use crate::permm;
use crate::receipt_schema;
use crate::time::now_iso;

pub struct Receipts {
    path: PathBuf,
    anchor: AnchorConfig,
    /// Kernel-held issuer key; stamps are not forgeable from ambient Bun alone.
    issuer_key: Option<Vec<u8>>,
}

impl Receipts {
    pub fn new_with_anchor(
        state_dir: &Path,
        anchor: AnchorConfig,
        issuer_key: Option<Vec<u8>>,
    ) -> Self {
        Receipts {
            path: state_dir.join("receipts.jsonl"),
            anchor,
            issuer_key,
        }
    }

    /// Issue a receipt for a completed action; returns the chained receipt.
    pub fn issue(&self, input: &Value) -> Result<Value, String> {
        let input = input
            .as_object()
            .ok_or_else(|| "receipt params must be an object".to_string())?;
        let required = |key: &str| -> Result<String, String> {
            input
                .get(key)
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .ok_or_else(|| format!("receipt.{} must be a non-empty string", key))
        };
        let action = required("action")?;
        let tool = required("tool")?;
        let args_digest = required("argsDigest")?;
        let result_digest = required("resultDigest")?;
        let lease_id = match input.get("leaseId") {
            Some(v) if !v.is_null() => Some(
                v.as_str()
                    .map(|s| s.to_string())
                    .ok_or_else(|| "receipt.leaseId must be a string".to_string())?,
            ),
            _ => None,
        };
        let postimage_digest = match input.get("postimageDigest") {
            Some(v) if !v.is_null() => {
                let raw = v
                    .as_str()
                    .ok_or_else(|| "receipt.postimageDigest must be a string".to_string())?;
                if !is_valid_postimage_digest(raw) {
                    return Err(
                        "HZ_PRECONDITION_FAILED: receipt.postimageDigest must be 64 hex chars or sha256:<64 hex chars>"
                            .to_string(),
                    );
                }
                Some(raw.to_string())
            }
            _ => None,
        };
        let postimage_path = match input.get("postimagePath") {
            Some(v) if !v.is_null() => Some(
                v.as_str()
                    .map(|s| s.to_string())
                    .ok_or_else(|| "receipt.postimagePath must be a string".to_string())?,
            ),
            _ => None,
        };
        let v2 = receipt_schema::issue_v2(&Value::Object(input.clone()))?;
        let effect_id = match input.get("effectId") {
            Some(v) if !v.is_null() => Some(
                v.as_str()
                    .map(|s| s.to_string())
                    .ok_or_else(|| "receipt.effectId must be a string".to_string())?,
            ),
            _ => None,
        };

        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("cannot create {}: {}", parent.display(), e))?;
            permm::private_dir(parent)
                .map_err(|e| format!("cannot secure {}: {}", parent.display(), e))?;
        }
        let _lock = LockFile::acquire(&self.path)?;
        let (last_seq, prev_hash, tail_record) = tail_of(&self.path)?;
        ensure_anchor_matches(
            &self.path,
            ChainKind::Receipt,
            tail_record.as_ref(),
            &self.anchor,
        )?;

        let mut receipt = Map::new();
        receipt.insert("id".to_string(), json!(Uuid::new_v4().to_string()));
        receipt.insert("seq".to_string(), json!(last_seq + 1));
        receipt.insert("ts".to_string(), json!(now_iso()));
        receipt.insert("action".to_string(), json!(action));
        receipt.insert("tool".to_string(), json!(tool));
        receipt.insert("argsDigest".to_string(), json!(args_digest));
        receipt.insert("resultDigest".to_string(), json!(result_digest));
        if let Some(lease_id) = &lease_id {
            receipt.insert("leaseId".to_string(), json!(lease_id));
        }
        receipt.insert(
            "prevHash".to_string(),
            match &prev_hash {
                Some(h) => json!(h),
                None => Value::Null,
            },
        );
        // v2 binds every declared effect/postimage/child sidecar INTO the
        // receipt hash. Legacy v1 rows retain byte-identical hashes.
        if v2 {
            receipt.insert("schemaVersion".to_string(), json!(2));
            if let Some(d) = &postimage_digest {
                receipt.insert("postimageDigest".to_string(), json!(d));
            }
            if let Some(p) = &postimage_path {
                receipt.insert("postimagePath".to_string(), json!(p));
            }
            if let Some(rows) = input.get("postimageRows") {
                if !rows.is_null() {
                    receipt.insert("postimageRows".to_string(), rows.clone());
                }
            }
            if let Some(e) = &effect_id {
                receipt.insert("effectId".to_string(), json!(e));
            }
            if let Some(children) = input.get("childEffectIds") {
                receipt.insert("childEffectIds".to_string(), children.clone());
            }
            if let Some(parent) = input.get("parentReceiptId") {
                if !parent.is_null() {
                    receipt.insert("parentReceiptId".to_string(), parent.clone());
                }
            }
        }
        let receipt = Value::Object(receipt);
        let hash = receipt_schema::hash(&receipt)?;
        let mut receipt = receipt;
        if let Value::Object(map) = &mut receipt {
            map.insert("hash".to_string(), json!(hash));
            if let Some(key) = &self.issuer_key {
                let stamp = crate::receipt_issuer::stamp_hex(key, &hash);
                map.insert("issuerStamp".to_string(), json!(stamp));
            }
            // Sidecars are historical v1 additions; v2 already hashes them.
            if let Some(d) = &postimage_digest {
                map.insert("postimageDigest".to_string(), json!(d));
            }
            if let Some(p) = &postimage_path {
                map.insert("postimagePath".to_string(), json!(p));
            }
            if let Some(e) = &effect_id {
                map.insert("effectId".to_string(), json!(e));
            }
        }

        append_line(&self.path, &receipt)?;
        let anchor_hash = anchor_digest(ChainKind::Receipt, &receipt, self.anchor.key());
        crate::eventlog::write_head(&self.path, last_seq + 1, &anchor_hash)?;
        crate::eventlog::note_appended(&self.path, &receipt);
        Ok(receipt)
    }

    /// A-03 default-on keyed verification:
    /// - Explicitly required when `HZ_R172_REQUIRE_KEYED == "1"` (even if `issuer_key` is absent).
    /// - Default-on whenever `self.issuer_key.is_some()` unless opted out via
    ///   `HZ_R172_ALLOW_UNKEYED == "1"` or `HZ_R172_REQUIRE_KEYED == "0"`.
    fn strict_v2_keyed_required(&self) -> bool {
        let req = std::env::var("HZ_R172_REQUIRE_KEYED").ok();
        let req_trim = req.as_deref().map(str::trim);
        if req_trim == Some("1") {
            return true;
        }
        if req_trim == Some("0") {
            return false;
        }
        let allow_unkeyed = std::env::var("HZ_R172_ALLOW_UNKEYED")
            .ok()
            .as_deref()
            .map(str::trim)
            == Some("1");
        self.issuer_key.is_some() && !allow_unkeyed
    }

    pub fn verify(&self) -> Result<VerifyReport, String> {
        let _lock = LockFile::acquire(&self.path)?;
        let lines = crate::eventlog::read_lines(&self.path)?;
        let report = verify_chain(
            lines.clone(),
            ChainKind::Receipt,
            read_head(&self.path),
            &self.anchor,
            &self.path.display().to_string(),
        )?;
        if !report.ok {
            return Ok(report);
        }
        if let Some(key) = &self.issuer_key {
            if let Err(seq) = verify_issuer_stamps(&lines, key) {
                return Ok(VerifyReport {
                    ok: false,
                    count: report.count,
                    broken_at: Some(seq),
                });
            }
        }
        // R172 strict mode (A-03 default-on when issuer_key is present): a v2
        // receipt chain must be independently keyed by the kernel issuer key.
        // A chain with no key available, or any unkeyed v2 row, fails closed.
        if self.strict_v2_keyed_required() {
            let v2_seq = lines.iter().enumerate().find_map(|(index, line)| {
                serde_json::from_str::<Value>(line)
                    .ok()
                    .filter(|v| v.get("schemaVersion").and_then(Value::as_u64) == Some(2))
                    .map(|_| (index + 1) as u64)
            });
            if let Some(v2_seq) = v2_seq {
                match &self.issuer_key {
                    None => {
                        return Ok(VerifyReport {
                            ok: false,
                            count: report.count,
                            broken_at: Some(v2_seq),
                        });
                    }
                    Some(key) => {
                        if let Err(seq) = verify_strict_v2_issuer_stamps(&lines, key) {
                            return Ok(VerifyReport {
                                ok: false,
                                count: report.count,
                                broken_at: Some(seq),
                            });
                        }
                    }
                }
            }
        }
        Ok(report)
    }

    /// Obtain an internally consistent receipt snapshot for the kernel OwnerLog.
    /// Hold the SAME cross-process receipt lock as issue() while checking the
    /// hash chain and parsing, so a concurrent appender cannot create a false
    /// missing receipt between a log read and a head-anchor update. OwnerLog
    /// then validates its settlement-to-receipt links independently.
    pub fn read_verified(&self) -> Result<Vec<Value>, String> {
        let _lock = LockFile::acquire(&self.path)?;
        let lines = crate::eventlog::read_lines(&self.path)?;
        let verified = verify_chain(
            lines.clone(),
            ChainKind::Receipt,
            read_head(&self.path),
            &self.anchor,
            &self.path.display().to_string(),
        )?;
        if !verified.ok {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: owner receipt linkage: receipt chain broken at {:?}",
                verified.broken_at,
            ));
        }
        if let Some(key) = &self.issuer_key {
            if let Err(seq) = verify_issuer_stamps(&lines, key) {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: owner receipt linkage: invalid issuerStamp at seq {seq}"
                ));
            }
        }
        if self.strict_v2_keyed_required() {
            let v2_seq = lines.iter().enumerate().find_map(|(index, line)| {
                serde_json::from_str::<Value>(line)
                    .ok()
                    .filter(|v| v.get("schemaVersion").and_then(Value::as_u64) == Some(2))
                    .map(|_| (index + 1) as u64)
            });
            if let Some(v2_seq) = v2_seq {
                match &self.issuer_key {
                    None => {
                        return Err(format!(
                            "HZ_PRECONDITION_FAILED: owner receipt linkage: HZ_R172_REQUIRE_KEYED=1 requires issuer key for v2 receipt at seq {v2_seq}"
                        ));
                    }
                    Some(key) => {
                        if let Err(seq) = verify_strict_v2_issuer_stamps(&lines, key) {
                            return Err(format!(
                                "HZ_PRECONDITION_FAILED: owner receipt linkage: missing or invalid v2 issuerStamp at seq {seq}"
                            ));
                        }
                    }
                }
            }
        }
        lines
            .iter()
            .map(|line| {
                serde_json::from_str(line).map_err(|error| {
                    format!(
                        "HZ_PRECONDITION_FAILED: owner receipt linkage: malformed record: {error}"
                    )
                })
            })
            .collect()
    }
}

/// A-35: Require `postimageDigest` to be `<64 hex chars>` or `sha256:<64 hex chars>`.
fn is_valid_postimage_digest(raw: &str) -> bool {
    let hex = raw.strip_prefix("sha256:").unwrap_or(raw);
    hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Strict R172: every v2 receipt must carry a valid kernel issuer stamp.
fn verify_strict_v2_issuer_stamps(lines: &[String], key: &[u8]) -> Result<(), u64> {
    for (index, line) in lines.iter().enumerate() {
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if value.get("schemaVersion").and_then(Value::as_u64) != Some(2) {
            continue;
        }
        let stamp = value["issuerStamp"].as_str().unwrap_or("");
        let hash = value["hash"].as_str().unwrap_or("");
        if !crate::receipt_issuer::verify_hex(key, hash, stamp) {
            return Err((index + 1) as u64);
        }
    }
    Ok(())
}

/// When an issuer key is configured, nested-link receipts MUST carry a valid stamp.
fn verify_issuer_stamps(lines: &[String], key: &[u8]) -> Result<(), u64> {
    let mut seq: u64 = 0;
    for line in lines {
        if line.trim().is_empty() {
            continue;
        }
        seq += 1;
        let record: Value = serde_json::from_str(line).map_err(|_| seq)?;
        let hash = record.get("hash").and_then(Value::as_str).ok_or(seq)?;
        let parent = record.get("parentReceiptId").and_then(Value::as_str);
        let child_link = parent.is_some_and(|p| !p.is_empty());
        if !child_link {
            continue;
        }
        let stamp = record
            .get("issuerStamp")
            .and_then(Value::as_str)
            .ok_or(seq)?;
        if !crate::receipt_issuer::verify_hex(key, hash, stamp) {
            return Err(seq);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::env::temp_dir;

    #[test]
    fn strict_keyed_verify_refuses_unkeyed_v2_chain() {
        let dir = temp_dir().join(format!("hz-rcp-strict-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let receipts = Receipts::new_with_anchor(&dir, AnchorConfig::default(), None);
        receipts
            .issue(&json!({
                "action": "tool.execute",
                "tool": "write",
                "argsDigest": "a",
                "resultDigest": "b",
                "schemaVersion": 2,
                "effectId": "fx-1"
            }))
            .unwrap();
        assert_eq!(receipts.verify().unwrap().ok, true);
        std::env::set_var("HZ_R172_REQUIRE_KEYED", "1");
        let strict = receipts.verify().unwrap();
        std::env::remove_var("HZ_R172_REQUIRE_KEYED");
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(strict.ok, false, "{strict:?}");
        assert_eq!(strict.broken_at, Some(1));
    }

    #[test]
    fn nested_parent_receipt_gets_kernel_issuer_stamp() {
        let dir = temp_dir().join(format!("hz-rcp-issuer-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let key = vec![0x11u8; 32];
        let receipts = Receipts::new_with_anchor(&dir, AnchorConfig::default(), Some(key.clone()));
        let issued = receipts
            .issue(&json!({
                "action": "tool.execute",
                "tool": "agent",
                "argsDigest": "a",
                "resultDigest": "b",
                "schemaVersion": 2,
                "effectId": "child-fx",
                "parentReceiptId": "rcp_parent",
            }))
            .unwrap();
        let hash = issued["hash"].as_str().unwrap();
        let stamp = issued["issuerStamp"].as_str().expect("issuerStamp");
        assert!(crate::receipt_issuer::verify_hex(&key, hash, stamp));
        assert!(receipts.verify().unwrap().ok);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn warm_cache_periodic_checkpoint_detects_receipt_interior_tamper() {
        let dir = temp_dir().join(format!("hz-rcp-ckpt-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let receipts = Receipts::new_with_anchor(&dir, AnchorConfig::default(), None);
        for i in 0..64u64 {
            receipts
                .issue(&json!({
                    "action": "tool.execute",
                    "tool": "write",
                    "argsDigest": format!("arg-{i:04}"),
                    "resultDigest": format!("res-{i:04}"),
                }))
                .expect("issue");
        }
        let path = dir.join("receipts.jsonl");
        let text = fs::read_to_string(&path).expect("read receipts");
        let mut lines: Vec<String> = text.lines().map(|l| l.to_string()).collect();
        let orig_len = lines[0].len();
        lines[0] = lines[0].replacen("arg-0000", "tampered", 1);
        assert_eq!(lines[0].len(), orig_len);
        fs::write(&path, format!("{}\n", lines.join("\n"))).expect("tamper receipt interior");

        let err = receipts
            .issue(&json!({
                "action": "tool.execute",
                "tool": "write",
                "argsDigest": "after",
                "resultDigest": "after",
            }))
            .expect_err("interior receipt tamper must refuse issue");
        assert!(
            err.contains("interior chain checkpoint mismatch"),
            "unexpected refusal: {err}"
        );
        let report = receipts.verify().expect("verify");
        assert!(!report.ok);
        assert_eq!(report.broken_at, Some(1));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn postimage_digest_rejects_arbitrary_strings_and_accepts_sha256_hex() {
        let dir = temp_dir().join(format!("hz-rcp-postimage-val-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let receipts = Receipts::new_with_anchor(&dir, AnchorConfig::default(), None);

        for bad in ["", "not-a-digest", "sha256:short", "sha256:zzzz", &"g".repeat(64)] {
            let err = receipts
                .issue(&json!({
                    "action": "tool.execute",
                    "tool": "write",
                    "argsDigest": "a",
                    "resultDigest": "b",
                    "postimageDigest": bad,
                }))
                .expect_err(&format!("expected invalid postimageDigest to fail: {bad}"));
            assert!(err.contains("postimageDigest"), "{err}");
        }

        let hex64 = "a1b2c3d4".repeat(8);
        let r1 = receipts
            .issue(&json!({
                "action": "tool.execute",
                "tool": "write",
                "argsDigest": "a",
                "resultDigest": "b",
                "postimageDigest": hex64,
            }))
            .expect("raw 64-hex postimageDigest should succeed");
        assert_eq!(r1["postimageDigest"].as_str(), Some(hex64.as_str()));

        let prefixed = format!("sha256:{hex64}");
        let r2 = receipts
            .issue(&json!({
                "action": "tool.execute",
                "tool": "write",
                "argsDigest": "a",
                "resultDigest": "b",
                "postimageDigest": prefixed,
            }))
            .expect("sha256:<64 hex> postimageDigest should succeed");
        assert_eq!(r2["postimageDigest"].as_str(), Some(prefixed.as_str()));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn default_on_keyed_verify_refuses_unstamped_v2_when_issuer_key_present() {
        let dir = temp_dir().join(format!("hz-rcp-a03-default-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let prev_req = std::env::var("HZ_R172_REQUIRE_KEYED").ok();
        let prev_allow = std::env::var("HZ_R172_ALLOW_UNKEYED").ok();
        std::env::remove_var("HZ_R172_REQUIRE_KEYED");
        std::env::remove_var("HZ_R172_ALLOW_UNKEYED");

        // Issue an unkeyed v2 receipt (no issuer key).
        let unkeyed = Receipts::new_with_anchor(&dir, AnchorConfig::default(), None);
        unkeyed
            .issue(&json!({
                "action": "tool.execute",
                "tool": "write",
                "argsDigest": "a",
                "resultDigest": "b",
                "schemaVersion": 2,
                "effectId": "fx-unstamped"
            }))
            .unwrap();

        // Verifying with an issuer key present MUST fail closed by default (A-03).
        let keyed = Receipts::new_with_anchor(&dir, AnchorConfig::default(), Some(vec![0x22u8; 32]));
        let report = keyed.verify().unwrap();
        assert!(!report.ok, "expected default-on keyed verification to reject unstamped v2: {report:?}");
        assert_eq!(report.broken_at, Some(1));
        assert!(keyed.read_verified().is_err());

        // Explicit opt-out via HZ_R172_ALLOW_UNKEYED=1 or HZ_R172_REQUIRE_KEYED=0 allows it.
        std::env::set_var("HZ_R172_ALLOW_UNKEYED", "1");
        assert!(keyed.verify().unwrap().ok);
        std::env::remove_var("HZ_R172_ALLOW_UNKEYED");
        std::env::set_var("HZ_R172_REQUIRE_KEYED", "0");
        assert!(keyed.verify().unwrap().ok);

        match prev_req {
            Some(v) => std::env::set_var("HZ_R172_REQUIRE_KEYED", v),
            None => std::env::remove_var("HZ_R172_REQUIRE_KEYED"),
        }
        match prev_allow {
            Some(v) => std::env::set_var("HZ_R172_ALLOW_UNKEYED", v),
            None => std::env::remove_var("HZ_R172_ALLOW_UNKEYED"),
        }
        let _ = fs::remove_dir_all(&dir);
    }
}

fn append_line(path: &Path, value: &Value) -> Result<(), String> {
    let line = serde_json::to_string(value).map_err(|e| format!("cannot serialize: {}", e))?;
    use std::io::Write;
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
