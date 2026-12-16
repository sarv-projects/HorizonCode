//! Ed25519-signed managed-policy envelope for `policy.json` (ruling **1280**).
//!
//! HorizonCode's signed-policy envelope reduced to HZ's substrate: when `policy.json`
//! carries a `hzManagedPolicy` envelope, the kernel verifies — identity first
//! (trusted key by `keyId`), then the Ed25519 signature over the canonical
//! payload, then that `payloadSha256` matches the canonical rules bytes, then
//! expiry — before any rule is served. Absent envelope = legacy unsigned
//! local policy (unchanged). Envelope present but unverifiable (unknown key,
//! bad signature, hash mismatch, expired, no trusted keys) = typed refusal.

use serde_json::Value;

pub const MANAGED_POLICY_ENVELOPE_KEY: &str = "hzManagedPolicy";
pub const MANAGED_POLICY_PUBKEYS_ENV: &str = "HZ_MANAGED_POLICY_PUBKEYS";

fn refusal(detail: String) -> String {
    format!("HZ_PRECONDITION_FAILED: managed policy envelope refused: {}", detail)
}

/** SHA-256 (hex) of the canonical-JSON rules value the envelope binds. */
pub fn managed_policy_payload_sha256(rules: &Value) -> String {
    crate::canon::sha256_hex(&crate::canon::canonical_json(rules))
}

/** The exact byte string the managed-policy key signs. */
pub fn canonical_managed_policy_payload(
    key_id: &str,
    payload_sha256: &str,
    expires_at: Option<i64>,
) -> String {
    let exp = expires_at
        .map(|v| v.to_string())
        .unwrap_or_else(|| "-".to_string());
    format!(
        "hz-managed-policy-v1\nkey_id={}\npayload_sha256={}\nexpires_at={}",
        key_id, payload_sha256, exp
    )
}

/** Parse `keyId:pubkeyHex,keyId2:pubkeyHex2` (raw 32-byte or SPKI hex). */
pub fn parse_managed_policy_keys(raw: &str) -> Result<Vec<(String, String)>, String> {
    let mut out = Vec::new();
    for entry in raw.split(',') {
        let entry = entry.trim();
        if entry.is_empty() {
            continue;
        }
        let (key_id, pub_hex) = entry.split_once(':').ok_or_else(|| {
            refusal(format!(
                "trusted key entry {:?} is not keyId:pubkeyHex",
                entry
            ))
        })?;
        let key_id = key_id.trim();
        let pub_hex = pub_hex.trim();
        if key_id.is_empty() {
            return Err(refusal("trusted key entry has an empty keyId".to_string()));
        }
        if pub_hex.is_empty() {
            return Err(refusal(format!(
                "trusted key entry for {:?} has an empty public key",
                key_id
            )));
        }
        out.push((key_id.to_string(), pub_hex.to_string()));
    }
    Ok(out)
}

/** Trusted keys from `HZ_MANAGED_POLICY_PUBKEYS`; absent env = empty set. */
pub fn trusted_managed_policy_keys_from_env() -> Result<Vec<(String, String)>, String> {
    match std::env::var(MANAGED_POLICY_PUBKEYS_ENV) {
        Ok(raw) => parse_managed_policy_keys(&raw),
        Err(_) => Ok(Vec::new()),
    }
}

/**
 * Verify an envelope against the rules value it claims to bind, using the
 * trusted key set. Identity (key lookup) is checked before signature, then
 * payload hash, then expiry. `now_ms` is unix epoch milliseconds.
 */
pub fn verify_managed_policy_envelope(
    envelope: &Value,
    rules: &Value,
    trusted_keys: &[(String, String)],
    now_ms: i64,
) -> Result<(), String> {
    let obj = envelope
        .as_object()
        .ok_or_else(|| refusal("envelope must be a JSON object".to_string()))?;
    let version = obj.get("version").and_then(Value::as_i64);
    if version != Some(1) {
        return Err(refusal(format!(
            "unsupported envelope version {:?} (expected 1)",
            obj.get("version")
        )));
    }
    let key_id = obj
        .get("keyId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| refusal("\"keyId\" must be a non-empty string".to_string()))?;
    let claimed_digest = obj
        .get("payloadSha256")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| refusal("\"payloadSha256\" must be a non-empty string".to_string()))?;
    let signature = obj
        .get("signature")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| refusal("\"signature\" must be a non-empty string".to_string()))?;
    let expires_at: Option<i64> = match obj.get("expiresAt") {
        None => None,
        Some(v) => Some(
            v.as_i64()
                .ok_or_else(|| refusal("\"expiresAt\" must be an integer (unix seconds)".to_string()))?,
        ),
    };

    // Identity first (HorizonCode gate order): an unknown key never reaches signature
    // or payload checks, and an empty trusted set refuses outright.
    let trusted_pub = trusted_keys
        .iter()
        .find(|(id, _)| id == key_id)
        .map(|(_, pub_hex)| pub_hex.as_str())
        .ok_or_else(|| {
            refusal(format!(
                "unknown keyId {:?}: no trusted managed-policy key configured for it",
                key_id
            ))
        })?;

    let payload = canonical_managed_policy_payload(key_id, claimed_digest, expires_at);
    crate::human_principal::verify_ed25519_signature(trusted_pub, signature, &payload, "managed policy")?;

    let actual_digest = managed_policy_payload_sha256(rules);
    if actual_digest != claimed_digest {
        return Err(refusal(format!(
            "payloadSha256 mismatch (envelope binds {}, rules hash {})",
            claimed_digest, actual_digest
        )));
    }

    if let Some(exp) = expires_at {
        let now_s = now_ms.div_euclid(1000);
        if now_s >= exp {
            return Err(refusal(format!(
                "envelope expired at unix {} (now {})",
                exp, now_s
            )));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::{Ed25519KeyPair, KeyPair};
    use ring::rand::SystemRandom;

    fn encode_hex(bytes: &[u8]) -> String {
        let mut s = String::with_capacity(bytes.len() * 2);
        for b in bytes {
            use std::fmt::Write;
            let _ = write!(&mut s, "{:02x}", b);
        }
        s
    }

    fn gen_keypair() -> (Ed25519KeyPair, String) {
        let rng = SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).expect("pkcs8");
        let kp = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).expect("keypair");
        let pub_hex = encode_hex(kp.public_key().as_ref());
        (kp, pub_hex)
    }

    fn rules() -> Value {
        serde_json::json!([{"kind": "fs.write", "scope": "*", "decision": "allow"}])
    }

    fn envelope_for(
        kp: &Ed25519KeyPair,
        key_id: &str,
        rules_value: &Value,
        expires_at: Option<i64>,
    ) -> Value {
        let digest = managed_policy_payload_sha256(rules_value);
        let payload = canonical_managed_policy_payload(key_id, &digest, expires_at);
        let sig = kp.sign(payload.as_bytes());
        let mut env = serde_json::json!({
            "version": 1,
            "keyId": key_id,
            "payloadSha256": digest,
            "signature": encode_hex(sig.as_ref()),
        });
        if let Some(exp) = expires_at {
            env["expiresAt"] = serde_json::json!(exp);
        }
        env
    }

    const NOW_MS: i64 = 1_700_000_000_000;
    const NOW_S: i64 = 1_700_000_000;

    #[test]
    fn valid_envelope_verifies() {
        let (kp, pub_hex) = gen_keypair();
        let env = envelope_for(&kp, "v1", &rules(), None);
        let keys = vec![("v1".to_string(), pub_hex)];
        verify_managed_policy_envelope(&env, &rules(), &keys, NOW_MS).expect("valid envelope");
    }

    #[test]
    fn tampered_rules_fail_payload_hash() {
        let (kp, pub_hex) = gen_keypair();
        let env = envelope_for(&kp, "v1", &rules(), None);
        let tampered = serde_json::json!([{"kind": "fs.write", "scope": "*", "decision": "deny"}]);
        let keys = vec![("v1".to_string(), pub_hex)];
        let err = verify_managed_policy_envelope(&env, &tampered, &keys, NOW_MS).unwrap_err();
        assert!(err.contains("payload"), "{}", err);
    }

    #[test]
    fn wrong_signer_and_unknown_key_fail() {
        let (kp, pub_hex) = gen_keypair();
        let (other, _other_pub) = gen_keypair();
        let keys = vec![("v1".to_string(), pub_hex)];
        // signed by `other` but claiming v1
        let env = envelope_for(&other, "v1", &rules(), None);
        assert!(verify_managed_policy_envelope(&env, &rules(), &keys, NOW_MS).is_err());
        // unknown key id (identity first, even with a self-consistent signature)
        let env2 = envelope_for(&kp, "v9", &rules(), None);
        let err = verify_managed_policy_envelope(&env2, &rules(), &keys, NOW_MS).unwrap_err();
        assert!(err.contains("key"), "{}", err);
        // no trusted keys at all: envelope cannot verify -> refuse
        assert!(verify_managed_policy_envelope(&env2, &rules(), &[], NOW_MS).is_err());
    }

    #[test]
    fn expired_envelope_refuses() {
        let (kp, pub_hex) = gen_keypair();
        let keys = vec![("v1".to_string(), pub_hex)];
        let env = envelope_for(&kp, "v1", &rules(), Some(NOW_S - 60));
        let err = verify_managed_policy_envelope(&env, &rules(), &keys, NOW_MS).unwrap_err();
        assert!(err.contains("expired"), "{}", err);
        let env_ok = envelope_for(&kp, "v1", &rules(), Some(NOW_S + 3600));
        verify_managed_policy_envelope(&env_ok, &rules(), &keys, NOW_MS).expect("unexpired");
    }

    #[test]
    fn parse_keys_format() {
        assert_eq!(parse_managed_policy_keys("").unwrap(), vec![]);
        assert_eq!(parse_managed_policy_keys("  ").unwrap(), vec![]);
        let parsed = parse_managed_policy_keys("v1:aa11, v2:bb22").unwrap();
        assert_eq!(
            parsed,
            vec![
                ("v1".to_string(), "aa11".to_string()),
                ("v2".to_string(), "bb22".to_string())
            ]
        );
        assert!(parse_managed_policy_keys("nocolon").is_err());
        assert!(parse_managed_policy_keys(":abcd").is_err());
        assert!(parse_managed_policy_keys("v1:").is_err());
    }

    #[test]
    fn guard_validate_policy_enforces_envelope_when_present() {
        use std::sync::Mutex;
        static ENV_LOCK: Mutex<()> = Mutex::new(());
        let _g = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let prev = std::env::var(MANAGED_POLICY_PUBKEYS_ENV).ok();

        let (kp, pub_hex) = gen_keypair();
        std::env::set_var(MANAGED_POLICY_PUBKEYS_ENV, format!("v1:{}", pub_hex));

        let dir = std::env::temp_dir().join(format!(
            "hz-managed-policy-test-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();

        let good_rules = rules();
        let env = envelope_for(&kp, "v1", &good_rules, None);
        let doc = serde_json::json!({
            MANAGED_POLICY_ENVELOPE_KEY: env,
            "rules": good_rules,
        });
        std::fs::write(dir.join("policy.json"), doc.to_string()).unwrap();
        crate::guard::validate_policy(&dir).expect("signed policy validates");

        // Tamper a rule after signing: the startup gate must refuse.
        let bad_rules = serde_json::json!([{"kind": "fs.write", "scope": "*", "decision": "deny"}]);
        let doc2 = serde_json::json!({
            MANAGED_POLICY_ENVELOPE_KEY: envelope_for(&kp, "v1", &good_rules, None),
            "rules": bad_rules,
        });
        std::fs::write(dir.join("policy.json"), doc2.to_string()).unwrap();
        assert!(
            crate::guard::validate_policy(&dir).is_err(),
            "tampered managed policy must fail closed"
        );

        // Legacy unsigned policy still validates (no envelope).
        std::fs::write(dir.join("policy.json"), good_rules.to_string()).unwrap();
        crate::guard::validate_policy(&dir).expect("legacy unsigned policy still serves");

        match prev {
            Some(v) => std::env::set_var(MANAGED_POLICY_PUBKEYS_ENV, v),
            None => std::env::remove_var(MANAGED_POLICY_PUBKEYS_ENV),
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
