//! parity_spec.rs — Single-source Rust->TS parity fixture generator.
//! Emits canonical receipt v2 bindings, hash vectors, and guard ladder vectors
//! so both Rust (`cargo test`) and TypeScript (`bun test`) assert byte-for-byte
//! parity from one authoritative spec.

use serde_json::{json, Value};

use crate::guard::{Guard, GuardAction};
use crate::receipt_schema::{self, BINDINGS, V1_FIELDS};

pub fn build_parity_spec() -> Value {
    let v2_basic = json!({
        "id": "rcpt_parity_1",
        "seq": 1,
        "ts": "2026-11-26T00:00:00.000Z",
        "action": "fs.write",
        "tool": "write",
        "argsDigest": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "resultDigest": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "prevHash": "0000000000000000000000000000000000000000000000000000000000000000",
        "leaseId": "lease_parity_1",
        "schemaVersion": 2,
        "effectId": "eff_parity_1",
        "postimagePath": "src/example.ts",
        "postimageDigest": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
    });
    let v2_postimage_rows = json!({
        "id": "rcpt_parity_2",
        "seq": 2,
        "ts": "2026-11-26T00:00:01.000Z",
        "action": "fs.write",
        "tool": "apply_patch",
        "argsDigest": "1111111111111111111111111111111111111111111111111111111111111111",
        "resultDigest": "2222222222222222222222222222222222222222222222222222222222222222",
        "prevHash": "3333333333333333333333333333333333333333333333333333333333333333",
        "leaseId": "lease_parity_2",
        "schemaVersion": 2,
        "effectId": "eff_parity_2",
        "postimageRows": [
            { "path": "a.txt", "digest": "4444444444444444444444444444444444444444444444444444444444444444", "state": "present" },
            { "path": "b.txt", "digest": "5555555555555555555555555555555555555555555555555555555555555555", "state": "present" }
        ]
    });
    let v2_nested = json!({
        "id": "rcpt_parity_3",
        "seq": 3,
        "ts": "2026-11-26T00:00:02.000Z",
        "action": "shell.exec",
        "tool": "shell",
        "argsDigest": "5555555555555555555555555555555555555555555555555555555555555555",
        "resultDigest": "6666666666666666666666666666666666666666666666666666666666666666",
        "prevHash": "7777777777777777777777777777777777777777777777777777777777777777",
        "schemaVersion": 2,
        "effectId": "eff_parity_3",
        "childEffectIds": ["eff_child_1", "eff_child_2"],
        "parentReceiptId": "rcpt_parity_1"
    });

    let vectors: Vec<Value> = vec![v2_basic, v2_postimage_rows, v2_nested]
        .into_iter()
        .map(|record| {
            let hash = receipt_schema::hash(&record)
                .expect("parity spec receipt vector must hash");
            json!({ "record": record, "hash": hash })
        })
        .collect();

    // Canonical Guard ladder cases evaluated against an isolated temp state dir
    let tmp = std::env::temp_dir().join(format!("hz-parity-spec-{}", std::process::id()));
    let state_dir = tmp.join(".hz").join("state");
    let _ = std::fs::create_dir_all(&state_dir);
    let guard = Guard::new(&state_dir);
    let ws = tmp.to_string_lossy().to_string();

    let guard_cases = vec![
        ("fs.write_workspace", "fs.write", format!("{ws}/src/app.ts"), "workspace"),
        ("fs.write_kernel_state", "fs.write", format!("{ws}/.hz/state/policy.json"), "workspace"),
        ("shell.exec_workspace", "shell.exec", "echo hello".to_string(), "workspace"),
        ("shell.exec_kernel_state", "shell.exec", "rm -rf .hz/state".to_string(), "workspace"),
        ("fs.write_outside", "fs.write", "/etc/hosts".to_string(), "outside"),
    ];

    let mut guard_vectors = Vec::new();
    for (name, kind, target, scope) in guard_cases {
        let action = GuardAction {
            kind: kind.to_string(),
            target: target.clone(),
        };
        let decision = guard.check(&action, Some(scope), &[], None).expect("guard check");
        let value = decision.g1_decision();
        guard_vectors.push(json!({
            "name": name,
            "kind": kind,
            "targetTemplate": target.replace(&ws, "<WORKSPACE>"),
            "scope": scope,
            "expectedDecision": value
        }));
    }
    let _ = std::fs::remove_dir_all(&tmp);

    json!({
        "specVersion": 1,
        "receiptV1Fields": V1_FIELDS,
        "receiptV2Bindings": BINDINGS,
        "receiptV2Vectors": vectors,
        "guardLadderVectors": guard_vectors
    })
}

pub fn emit_parity_spec_json() -> String {
    let spec = build_parity_spec();
    serde_json::to_string_pretty(&spec).expect("serialize parity spec")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn parity_spec_matches_committed_fixture() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let fixture_path = manifest_dir.join("parity-spec.json");
        let live = build_parity_spec();
        if fixture_path.exists() {
            let raw = std::fs::read_to_string(&fixture_path).expect("read parity-spec.json");
            let committed: Value = serde_json::from_str(&raw).expect("parse parity-spec.json");
            assert_eq!(
                live, committed,
                "kernel/parity-spec.json is stale — regenerate with `hz-kernel --emit-parity-spec > kernel/parity-spec.json`"
            );
        }
    }
}
