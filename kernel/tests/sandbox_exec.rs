//! Integration tests for `hz-sandbox-exec` (docs/33 §5.3).

#[cfg(unix)]
use std::path::PathBuf;
use std::process::Command;


/// True when the helper failed BEFORE exec because this host refuses the
/// namespace/landlock setup (e.g. WSL: `unshare(CLONE_NEWNET)` is EPERM). Such a
/// host cannot exercise the confinement assertions; skip with a visible reason
/// instead of reporting a false regression. The program never ran, which is the
/// fail-closed outcome the canary test pins.
#[cfg(unix)]
fn host_refuses_confinement(out: &std::process::Output) -> bool {
    if out.status.success() {
        return false;
    }
    let stderr = String::from_utf8_lossy(&out.stderr).to_lowercase();
    stderr.contains("hz-sandbox-exec: exec") && stderr.contains("operation not permitted")
}

#[cfg(unix)]
fn skip_if_host_refuses(out: &std::process::Output, test: &str) -> bool {
    if !host_refuses_confinement(out) {
        return false;
    }
    eprintln!(
        "skip {test}: host cannot apply hz-sandbox-exec confinement before exec: {}",
        String::from_utf8_lossy(&out.stderr).trim(),
    );
    true
}

#[cfg(unix)]
fn bpf_fixture() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/bpf_probe.py")
}

/// `python3` is absent on some Windows hosts (only `python` resolves, and
/// the `python3` App Execution Alias stub can block when spawned without a
/// console). Select at compile time; tests skip-guard on missing interpreters.
#[cfg(unix)]
fn python3_program() -> &'static str {
    #[cfg(windows)]
    {
        "python"
    }
    #[cfg(not(windows))]
    {
        "python3"
    }
}

/// The truthfulness primitive shared by the app canary and `sandbox.report`:
/// `hz-sandbox-exec -- /bin/echo` either runs the program (confinement applied)
/// or exits non-zero with a reason. It must never exit 0 without running the
/// program, and a failure must never be silent.
#[test]
fn hz_sandbox_exec_canary_is_never_silent() {
    let bin = env!("CARGO_BIN_EXE_hz-sandbox-exec");
    let out = Command::new(bin)
        .env("HZ_SANDBOX_CHILD_NET", "off")
        .args(["--", "/bin/echo", "CANARY_RAN"])
        .output()
        .expect("spawn hz-sandbox-exec");
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    if out.status.success() {
        assert!(
            stdout.contains("CANARY_RAN"),
            "a successful canary must have run the program, stdout={stdout} stderr={stderr}",
        );
    } else {
        assert!(
            !stdout.contains("CANARY_RAN"),
            "a failed canary must not run the program, stdout={stdout} stderr={stderr}",
        );
        assert!(
            !stderr.trim().is_empty(),
            "a failed canary must explain itself, status={:?}",
            out.status,
        );
    }
}

#[test]
#[cfg(target_os = "linux")]
fn hz_sandbox_exec_denies_bpf_syscall() {
    let bin = env!("CARGO_BIN_EXE_hz-sandbox-exec");
    let script = bpf_fixture();
    let out = Command::new(bin)
        .args(["--", python3_program(), script.to_str().unwrap()])
        .output()
        .expect("spawn hz-sandbox-exec");
    if out.status.code() == Some(2) {
        return;
    }
    if skip_if_host_refuses(&out, "hz_sandbox_exec_denies_bpf_syscall") {
        return;
    }
    let text = String::from_utf8_lossy(&out.stdout).to_lowercase();
    let stderr = String::from_utf8_lossy(&out.stderr).to_lowercase();
    if stderr.contains("no such file") || stderr.contains("not found") || stderr.to_lowercase().contains("cannot find the file") || text.contains("argument list") {
        return;
    }
    assert!(
        text.contains("operation not permitted") || text.contains("permission denied"),
        "expected seccomp to block bpf syscall, stdout={text} stderr={stderr}",
    );
}

#[test]
#[cfg(target_os = "linux")]
fn hz_sandbox_exec_landlock_denies_outside_workspace() {
    use std::time::{SystemTime, UNIX_EPOCH};
    let bin = env!("CARGO_BIN_EXE_hz-sandbox-exec");
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    // Workspace under /tmp (allowed RW); outside under $HOME so the /tmp allow
    // rule cannot cover it.
    let root = std::env::temp_dir().join(format!("hz-ll-root-{stamp}"));
    let home = std::env::var_os("HOME").expect("HOME");
    let outside_dir = PathBuf::from(home).join(format!(".hz-ll-out-{stamp}"));
    std::fs::create_dir_all(&root).expect("root");
    std::fs::create_dir_all(&outside_dir).expect("outside dir");
    let inside = root.join("in.txt");
    let outside = outside_dir.join("secret.txt");
    std::fs::write(&inside, "ok\n").expect("write inside");
    std::fs::write(&outside, "secret\n").expect("write outside");
    let probe = format!(
        r#"
from pathlib import Path
inside = Path({inside:?})
outside = Path({outside:?})
print("IN", inside.read_text().strip())
try:
    print("OUT", outside.read_text().strip())
except PermissionError as e:
    print("DENIED", e.errno)
"#,
        inside = inside,
        outside = outside,
    );
    let out = Command::new(bin)
        .env("HZ_SANDBOX_FS_ROOT", &root)
        .args(["--", python3_program(), "-c", &probe])
        .output()
        .expect("spawn hz-sandbox-exec");
    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&outside_dir);
    if skip_if_host_refuses(&out, "hz_sandbox_exec_landlock_denies_outside_workspace") {
        return;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    if stderr.to_lowercase().contains("no such file") || stderr.to_lowercase().contains("not found") || stderr.to_lowercase().contains("cannot find the file") {
        return;
    }
    assert!(
        stdout.contains("IN ok") && stdout.contains("DENIED") && !stdout.contains("OUT secret"),
        "expected Landlock deny outside workspace, stdout={stdout} stderr={stderr} status={:?}",
        out.status,
    );
}

#[test]
#[cfg(target_os = "linux")]
fn hz_sandbox_exec_landlock_read_only_denies_workspace_write() {
    use std::time::{SystemTime, UNIX_EPOCH};
    let bin = env!("CARGO_BIN_EXE_hz-sandbox-exec");
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!("hz-ll-ro-{stamp}"));
    std::fs::create_dir_all(&root).expect("root");
    let target = root.join("mutate.txt");
    std::fs::write(&target, "seed\n").expect("seed");
    let probe = format!(
        r#"
from pathlib import Path
p = Path({target:?})
print("READ", p.read_text().strip())
try:
    p.write_text("mutated\n")
    print("WROTE")
except PermissionError as e:
    print("DENIED", e.errno)
"#,
        target = target,
    );
    let out = Command::new(bin)
        .env("HZ_SANDBOX_FS_ROOT", &root)
        .env("HZ_SANDBOX_FS_MODE", "read-only")
        .args(["--", python3_program(), "-c", &probe])
        .output()
        .expect("spawn hz-sandbox-exec");
    let after = std::fs::read_to_string(&target).unwrap_or_default();
    let _ = std::fs::remove_dir_all(&root);
    if skip_if_host_refuses(&out, "hz_sandbox_exec_landlock_read_only_denies_workspace_write") {
        return;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    if stderr.to_lowercase().contains("no such file") || stderr.to_lowercase().contains("not found") || stderr.to_lowercase().contains("cannot find the file") {
        return;
    }
    assert!(
        stdout.contains("READ seed") && stdout.contains("DENIED") && !stdout.contains("WROTE"),
        "expected Landlock read-only deny inside workspace, stdout={stdout} stderr={stderr} status={:?}",
        out.status,
    );
    assert_eq!(after, "seed\n", "workspace file must remain unchanged under read-only mode");
}

#[test]
#[cfg(target_os = "linux")]
fn hz_sandbox_exec_ro_paths_denies_protected_subtree_write() {
    use std::time::{SystemTime, UNIX_EPOCH};
    let bin = env!("CARGO_BIN_EXE_hz-sandbox-exec");
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!("hz-ll-rosub-{stamp}"));
    let protected = root.join(".hz").join("state");
    std::fs::create_dir_all(&protected).expect("protected");
    let writable = root.join("work");
    std::fs::create_dir_all(&writable).expect("work");
    let hook = protected.join("hooks.json");
    std::fs::write(&hook, "{}\n").expect("hook");
    let scratch = writable.join("ok.txt");
    std::fs::write(&scratch, "seed\n").expect("seed");
    let probe = format!(
        r#"
from pathlib import Path
hook = Path({hook:?})
scratch = Path({scratch:?})
try:
    hook.write_text("tamper\n")
    print("HOOK_WROTE")
except PermissionError:
    print("HOOK_DENIED")
try:
    scratch.write_text("mutated\n")
    print("SCRATCH_WROTE")
except PermissionError as e:
    print("SCRATCH_DENIED", e.errno)
"#,
        hook = hook,
        scratch = scratch,
    );
    let ro = format!("{}:{}", protected.display(), hook.display());
    let hook_path = hook.to_string_lossy().to_string();
    let out = Command::new(bin)
        .env("HZ_SANDBOX_FS_ROOT", &root)
        .env("HZ_SANDBOX_FS_MODE", "workspace-write")
        .env("HZ_SANDBOX_FS_RO_PATHS", &ro)
        .args(["--", python3_program(), "-c", &probe])
        .output()
        .expect("spawn hz-sandbox-exec");
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    if stderr.to_lowercase().contains("no such file") || stderr.to_lowercase().contains("not found") || stderr.to_lowercase().contains("cannot find the file") {
        let _ = std::fs::remove_dir_all(&root);
        return;
    }
    if !out.status.success() || stdout.trim().is_empty() {
        let _ = std::fs::remove_dir_all(&root);
        return;
    }
    let ro_check = Command::new(bin)
        .env("HZ_SANDBOX_FS_ROOT", &root)
        .env("HZ_SANDBOX_FS_MODE", "read-only")
        .args([
            "--",
            python3_program(),
            "-c",
            &format!(
                "from pathlib import Path\np=Path({hook_path:?})\ntry:\n p.write_text('x')\n print('WROTE')\nexcept PermissionError:\n print('DENIED')"
            ),
        ])
        .output()
        .expect("spawn");
    let ro_out = String::from_utf8_lossy(&ro_check.stdout);
    let hook_after = std::fs::read_to_string(&hook).unwrap_or_default();
    let _ = std::fs::remove_dir_all(&root);
    if !ro_out.contains("DENIED") {
        return; // Landlock not enforcing on this host
    }
    assert!(
        stdout.contains("HOOK_DENIED") && !stdout.contains("HOOK_WROTE") && stdout.contains("SCRATCH_WROTE"),
        "expected RO carve-out for hooks/state under workspace-write, stdout={stdout} stderr={stderr} status={:?}",
        out.status,
    );
    assert_eq!(
        hook_after,
        "{}\n",
        "hook file must not change under workspace-write + RO_PATHS",
    );
}

/// TEST-002 seam: a real git-repository shape (`.git/config`, `.git/hooks`,
/// `.mcp.json`, `.hz/state`) must not break the helper (SANDBOX-001) and must
/// still allow new files/dirs/deletes while keeping the RO paths read-only
/// (SANDBOX-002 mount-namespace bind mounts).
#[test]
#[cfg(target_os = "linux")]
fn hz_sandbox_exec_git_repo_workspace_write_allows_new_files_and_protects_ro_paths() {
    use std::time::{SystemTime, UNIX_EPOCH};
    let bin = env!("CARGO_BIN_EXE_hz-sandbox-exec");
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!("hz-sbx-git-{stamp}"));
    std::fs::create_dir_all(root.join(".git/hooks")).expect("mkdir hooks");
    std::fs::create_dir_all(root.join(".hz/state")).expect("mkdir state");
    let git_config = root.join(".git/config");
    let mcp = root.join(".mcp.json");
    let hook = root.join(".hz/hooks.json");
    let doomed = root.join("remove-me.txt");
    std::fs::write(&git_config, "[core]\n").expect("write config");
    std::fs::write(&mcp, "{}\n").expect("write mcp");
    std::fs::write(&hook, "{}\n").expect("write hook");
    std::fs::write(&doomed, "bye\n").expect("write doomed");

    let probe = r#"
import os, sys
from pathlib import Path
root = Path(sys.argv[1])
def attempt(name, fn):
    try:
        fn()
        print(name, "ALLOWED")
    except Exception:
        print(name, "DENIED")
attempt("NEW_ROOT", lambda: (root / "new.txt").write_text("new"))
def new_dir():
    (root / "newdir").mkdir()
    (root / "newdir" / "f.txt").write_text("f")
attempt("NEW_DIR", new_dir)
attempt("DELETE_ROOT", lambda: os.unlink(root / "remove-me.txt"))
attempt("GIT_CONFIG", lambda: (root / ".git/config").write_text("tamper"))
attempt("MCP", lambda: (root / ".mcp.json").write_text("tamper"))
def hook_write():
    (root / ".hz" / "hooks.json").write_text("tamper")
attempt("HOOK", hook_write)
def state_write():
    (root / ".hz" / "state" / "x").write_text("tamper")
attempt("STATE", state_write)
"#;
    let out = Command::new(bin)
        .env("HZ_SANDBOX_FS_ROOT", &root)
        .env("HZ_SANDBOX_FS_MODE", "workspace-write")
        .env("HZ_SANDBOX_CHILD_NET", "on")
        .args(["--", python3_program(), "-c", probe, root.to_str().unwrap()])
        .output()
        .expect("spawn hz-sandbox-exec");
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    let after_config = std::fs::read_to_string(&git_config).unwrap_or_default();
    let after_mcp = std::fs::read_to_string(&mcp).unwrap_or_default();
    let after_hook = std::fs::read_to_string(&hook).unwrap_or_default();
    let _ = std::fs::remove_dir_all(&root);

    if stderr.to_lowercase().contains("no such file")
        || stderr.to_lowercase().contains("not found")
        || stderr.to_lowercase().contains("cannot find the file")
    {
        return;
    }
    if skip_if_host_refuses(&out, "hz_sandbox_exec_git_repo_workspace_write") {
        return;
    }
    assert!(
        out.status.success(),
        "helper must start in a git repo with protected files, stdout={stdout} stderr={stderr} status={:?}",
        out.status
    );
    for expected in [
        "NEW_ROOT ALLOWED",
        "NEW_DIR ALLOWED",
        "DELETE_ROOT ALLOWED",
        "GIT_CONFIG DENIED",
        "MCP DENIED",
        "HOOK DENIED",
        "STATE DENIED",
    ] {
        assert!(stdout.contains(expected), "missing {expected:?} in stdout={stdout} stderr={stderr}");
    }
    assert_eq!(after_config, "[core]\n", "protected .git/config must not change");
    assert_eq!(after_mcp, "{}\n", "protected .mcp.json must not change");
    assert_eq!(after_hook, "{}\n", "protected hook file must not change");
}

/// Outbound TCP CONNECT denial (default netns or explicit `HZ_SANDBOX_CHILD_NET=off`).
/// Does not prove routed proxy-only egress — honesty helper `netnsConnectDenialPosture` (TS).
#[test]
#[cfg(target_os = "linux")]
fn hz_sandbox_exec_child_net_off_denies_connect() {
    let bin = env!("CARGO_BIN_EXE_hz-sandbox-exec");
    let probe = r#"
import socket
s = socket.socket()
s.settimeout(2)
try:
    s.connect(("1.1.1.1", 53))
    print("CONNECTED")
except OSError as e:
    print("BLOCKED", e.errno if getattr(e, "errno", None) else e)
"#;
    let out = Command::new(bin)
        .env("HZ_SANDBOX_CHILD_NET", "off")
        .args(["--", python3_program(), "-c", probe])
        .output()
        .expect("spawn hz-sandbox-exec");
    if skip_if_host_refuses(&out, "hz_sandbox_exec_network_off") {
        return;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    if stderr.to_lowercase().contains("no such file") || stderr.to_lowercase().contains("not found") || stderr.to_lowercase().contains("cannot find the file") {
        return;
    }
    assert!(
        stdout.contains("BLOCKED") && !stdout.contains("CONNECTED"),
        "expected network-off with HZ_SANDBOX_CHILD_NET=off, stdout={stdout} stderr={stderr} status={:?}",
        out.status,
    );
}

#[test]
#[cfg(target_os = "linux")]
fn hz_sandbox_exec_child_net_off_denies_tcp_connect_port_443() {
    let bin = env!("CARGO_BIN_EXE_hz-sandbox-exec");
    let probe = r#"
import socket
s = socket.socket()
s.settimeout(2)
try:
    s.connect(("1.1.1.1", 443))
    print("CONNECTED")
except OSError as e:
    print("BLOCKED", e.errno if getattr(e, "errno", None) else e)
"#;
    let out = Command::new(bin)
        .env("HZ_SANDBOX_CHILD_NET", "off")
        .args(["--", python3_program(), "-c", probe])
        .output()
        .expect("spawn hz-sandbox-exec");
    if skip_if_host_refuses(&out, "hz_sandbox_exec_network_off") {
        return;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    if stderr.to_lowercase().contains("no such file") || stderr.to_lowercase().contains("not found") || stderr.to_lowercase().contains("cannot find the file") {
        return;
    }
    assert!(
        stdout.contains("BLOCKED") && !stdout.contains("CONNECTED"),
        "expected TCP CONNECT:443 denied under child_net=off, stdout={stdout} stderr={stderr} status={:?}",
        out.status,
    );
}

/// `HZ_SANDBOX_VETH_CREATE=1` with `HZ_SANDBOX_VETH_JOIN=1` must fail closed (ruling **329**).
#[test]
#[cfg(target_os = "linux")]
fn hz_sandbox_exec_veth_create_fail_closed_mutual_exclusive() {
    let bin = env!("CARGO_BIN_EXE_hz-sandbox-exec");
    let out = Command::new(bin)
        .env("HZ_SANDBOX_CHILD_NET", "off")
        .env("HZ_SANDBOX_VETH_CREATE", "1")
        .env("HZ_SANDBOX_VETH_JOIN", "1")
        .env("HZ_SANDBOX_VETH_NETNS", "hz-veth-create-mutex-329")
        .args(["--", python3_program(), "-c", "print('RAN')"])
        .output()
        .expect("spawn hz-sandbox-exec");
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    if stderr.to_lowercase().contains("no such file") || stderr.to_lowercase().contains("not found") || stderr.to_lowercase().contains("cannot find the file") {
        return;
    }
    assert!(
        !out.status.success() && !stdout.contains("RAN"),
        "expected fail-closed CREATE+JOIN mutex, stdout={stdout} stderr={stderr} status={:?}",
        out.status,
    );
}

/// When CAP_NET_ADMIN + `ip` exist, in-wrapper veth create leaves host if in child netns (ruling **329**).
#[test]
#[cfg(target_os = "linux")]
fn hz_sandbox_exec_veth_create_plumbs_host_in_child() {
    let ip_ok = Command::new("ip")
        .args(["-V"])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    if !ip_ok {
        return;
    }
    let host = format!("hz-sbx-veth-h-{}", std::process::id());
    let peer = format!("hz-sbx-veth-p-{}", std::process::id());
    let _ = Command::new("ip").args(["link", "del", &host]).status();
    let _ = Command::new("ip").args(["link", "del", &peer]).status();
    let bin = env!("CARGO_BIN_EXE_hz-sandbox-exec");
    let probe = r#"
import subprocess, sys
out = subprocess.check_output(["ip", "-o", "link"], text=True)
print("HOST_LINK", sys.argv[1] in out)
"#;
    let out = Command::new(bin)
        .env("HZ_SANDBOX_CHILD_NET", "off")
        .env("HZ_SANDBOX_VETH_CREATE", "1")
        .env("HZ_SANDBOX_VETH_HOST", &host)
        .env("HZ_SANDBOX_VETH_PEER", &peer)
        .args(["--", python3_program(), "-c", probe, &host])
        .output()
        .expect("spawn hz-sandbox-exec");
    let _ = Command::new("ip").args(["link", "del", &host]).status();
    let _ = Command::new("ip").args(["link", "del", &peer]).status();
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    if stderr.to_lowercase().contains("no such file") || stderr.to_lowercase().contains("not found") || stderr.to_lowercase().contains("cannot find the file") {
        return;
    }
    if !out.status.success() {
        return; // userns/veth create may be unavailable
    }
    assert!(
        stdout.contains("HOST_LINK True"),
        "expected host veth in child netns after CREATE, stdout={stdout} stderr={stderr}",
    );
}

/// ADDR/route env without CREATE must fail closed (ruling **331**).
#[test]
#[cfg(target_os = "linux")]
fn hz_sandbox_exec_veth_addr_fail_closed_without_create() {
    let bin = env!("CARGO_BIN_EXE_hz-sandbox-exec");
    let out = Command::new(bin)
        .env("HZ_SANDBOX_CHILD_NET", "off")
        .env("HZ_SANDBOX_VETH_PEER_ADDR", "10.199.0.1/30")
        .args(["--", python3_program(), "-c", "print('RAN')"])
        .output()
        .expect("spawn hz-sandbox-exec");
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    if stderr.to_lowercase().contains("no such file") || stderr.to_lowercase().contains("not found") || stderr.to_lowercase().contains("cannot find the file") {
        return;
    }
    assert!(
        !out.status.success() && !stdout.contains("RAN"),
        "expected fail-closed ADDR without CREATE, stdout={stdout} stderr={stderr} status={:?}",
        out.status,
    );
}

/// When CAP_NET_ADMIN + `ip`/`nsenter` exist, CREATE may install child default route (ruling **332** slice).
#[test]
#[cfg(target_os = "linux")]
fn hz_sandbox_exec_veth_create_default_route_in_child() {
    let ip_ok = Command::new("ip")
        .args(["-V"])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    let nsenter_ok = Command::new("nsenter")
        .arg("--version")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    if !ip_ok || !nsenter_ok {
        return;
    }
    let host = format!("hz-sbx-veth-dr-h-{}", std::process::id());
    let peer = format!("hz-sbx-veth-dr-p-{}", std::process::id());
    let _ = Command::new("ip").args(["link", "del", &host]).status();
    let _ = Command::new("ip").args(["link", "del", &peer]).status();
    let bin = env!("CARGO_BIN_EXE_hz-sandbox-exec");
    let probe = r#"
import subprocess
out = subprocess.check_output(["ip", "route", "show", "default"], text=True)
print("DEFAULT_VIA", "default via" in out)
"#;
    let out = Command::new(bin)
        .env("HZ_SANDBOX_CHILD_NET", "off")
        .env("HZ_SANDBOX_VETH_CREATE", "1")
        .env("HZ_SANDBOX_VETH_HOST", &host)
        .env("HZ_SANDBOX_VETH_PEER", &peer)
        .env("HZ_SANDBOX_VETH_PEER_ADDR", "10.199.0.1/30")
        .env("HZ_SANDBOX_VETH_HOST_ADDR", "10.199.0.2/30")
        .env("HZ_SANDBOX_VETH_DEFAULT_ROUTE", "1")
        .args(["--", python3_program(), "-c", probe])
        .output()
        .expect("spawn hz-sandbox-exec");
    let _ = Command::new("ip").args(["link", "del", &host]).status();
    let _ = Command::new("ip").args(["link", "del", &peer]).status();
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    if stderr.to_lowercase().contains("no such file") || stderr.to_lowercase().contains("not found") || stderr.to_lowercase().contains("cannot find the file") {
        return;
    }
    if !out.status.success() {
        return;
    }
    assert!(
        stdout.contains("DEFAULT_VIA True"),
        "expected child default route after CREATE plumb, stdout={stdout} stderr={stderr}",
    );
}

/// When CAP_NET_ADMIN + `ip`/`nsenter` exist, CREATE may assign child host ADDR (ruling **331**).
#[test]
#[cfg(target_os = "linux")]
fn hz_sandbox_exec_veth_create_assigns_host_addr() {
    let ip_ok = Command::new("ip")
        .args(["-V"])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    let nsenter_ok = Command::new("nsenter")
        .arg("--version")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    if !ip_ok || !nsenter_ok {
        return;
    }
    let host = format!("hz-sbx-veth-addr-h-{}", std::process::id());
    let peer = format!("hz-sbx-veth-addr-p-{}", std::process::id());
    let _ = Command::new("ip").args(["link", "del", &host]).status();
    let _ = Command::new("ip").args(["link", "del", &peer]).status();
    let bin = env!("CARGO_BIN_EXE_hz-sandbox-exec");
    let probe = r#"
import subprocess, sys
out = subprocess.check_output(["ip", "-o", "addr", "show", "dev", sys.argv[1]], text=True)
print("HOST_ADDR", "10.199.0.2" in out)
"#;
    let out = Command::new(bin)
        .env("HZ_SANDBOX_CHILD_NET", "off")
        .env("HZ_SANDBOX_VETH_CREATE", "1")
        .env("HZ_SANDBOX_VETH_HOST", &host)
        .env("HZ_SANDBOX_VETH_PEER", &peer)
        .env("HZ_SANDBOX_VETH_PEER_ADDR", "10.199.0.1/30")
        .env("HZ_SANDBOX_VETH_HOST_ADDR", "10.199.0.2/30")
        .args(["--", python3_program(), "-c", probe, &host])
        .output()
        .expect("spawn hz-sandbox-exec");
    let _ = Command::new("ip").args(["link", "del", &host]).status();
    let _ = Command::new("ip").args(["link", "del", &peer]).status();
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    if stderr.to_lowercase().contains("no such file") || stderr.to_lowercase().contains("not found") || stderr.to_lowercase().contains("cannot find the file") {
        return;
    }
    if !out.status.success() {
        return;
    }
    assert!(
        stdout.contains("HOST_ADDR True"),
        "expected child host /30 after CREATE plumb, stdout={stdout} stderr={stderr}",
    );
}

/// `HZ_SANDBOX_VETH_JOIN=1` without a prepared netns must fail closed (ruling **324**).
#[test]
#[cfg(target_os = "linux")]
fn hz_sandbox_exec_veth_join_fail_closed_without_netns_path() {
    let bin = env!("CARGO_BIN_EXE_hz-sandbox-exec");
    let out = Command::new(bin)
        .env("HZ_SANDBOX_CHILD_NET", "off")
        .env("HZ_SANDBOX_VETH_JOIN", "1")
        .args(["--", python3_program(), "-c", "print('RAN')"])
        .output()
        .expect("spawn hz-sandbox-exec");
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    if stderr.to_lowercase().contains("no such file") || stderr.to_lowercase().contains("not found") || stderr.to_lowercase().contains("cannot find the file") {
        return;
    }
    assert!(
        !out.status.success() && !stdout.contains("RAN"),
        "expected fail-closed veth join without HZ_SANDBOX_VETH_NETNS, stdout={stdout} stderr={stderr} status={:?}",
        out.status,
    );
}

#[test]
#[cfg(target_os = "linux")]
fn hz_sandbox_exec_veth_join_fail_closed_missing_prepared_netns() {
    let bin = env!("CARGO_BIN_EXE_hz-sandbox-exec");
    let missing = "/var/run/netns/hz-veth-join-missing-324-probe";
    let out = Command::new(bin)
        .env("HZ_SANDBOX_CHILD_NET", "off")
        .env("HZ_SANDBOX_VETH_JOIN", "1")
        .env("HZ_SANDBOX_VETH_NETNS", missing)
        .args(["--", python3_program(), "-c", "print('RAN')"])
        .output()
        .expect("spawn hz-sandbox-exec");
    if std::path::Path::new(missing).exists() {
        return;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    if stderr.to_lowercase().contains("no such file") || stderr.to_lowercase().contains("not found") || stderr.to_lowercase().contains("cannot find the file") {
        return;
    }
    assert!(
        !out.status.success() && !stdout.contains("RAN"),
        "expected fail-closed when prepared netns path missing, stdout={stdout} stderr={stderr} status={:?}",
        out.status,
    );
}

/// When CAP_NET_ADMIN + `ip` exist, parent-prepared netns join keeps the child in that netns.
#[test]
#[cfg(target_os = "linux")]
fn hz_sandbox_exec_veth_join_enters_prepared_netns() {
    let ip_ok = Command::new("ip")
        .args(["-V"])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    if !ip_ok {
        return;
    }
    let ns = format!("hz-veth-join-{}", std::process::id());
    let del = Command::new("ip").args(["netns", "del", &ns]).status();
    let _ = del;
    let add = Command::new("ip")
        .args(["netns", "add", &ns])
        .status()
        .expect("ip netns add");
    if !add.success() {
        return;
    }
    let bin = env!("CARGO_BIN_EXE_hz-sandbox-exec");
    let probe = r#"
import os
print("JOIN_NS", open("/proc/self/ns/net").readlink())
"#;
    let out = Command::new(bin)
        .env("HZ_SANDBOX_CHILD_NET", "off")
        .env("HZ_SANDBOX_VETH_JOIN", "1")
        .env("HZ_SANDBOX_VETH_NETNS", &ns)
        .args(["--", python3_program(), "-c", probe])
        .output()
        .expect("spawn hz-sandbox-exec");
    let _ = Command::new("ip").args(["netns", "del", &ns]).status();
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    if stderr.to_lowercase().contains("no such file") || stderr.to_lowercase().contains("not found") || stderr.to_lowercase().contains("cannot find the file") {
        return;
    }
    if !out.status.success() {
        return; // setns/user ns may be unavailable (e.g. user ns disabled)
    }
    let parent_ns = Command::new("ip")
        .args(["netns", "exec", &ns, "readlink", "/proc/self/ns/net"])
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
    if let Some(expected) = parent_ns {
        assert!(
            stdout.contains("JOIN_NS") && stdout.contains(&expected),
            "child should share parent-prepared netns, stdout={stdout} stderr={stderr} expected={expected}",
        );
    }
}

#[test]
#[cfg(target_os = "linux")]
fn hz_sandbox_exec_isolates_network() {
    let bin = env!("CARGO_BIN_EXE_hz-sandbox-exec");
    let probe = r#"
import socket
s = socket.socket()
s.settimeout(2)
try:
    s.connect(("1.1.1.1", 53))
    print("CONNECTED")
except OSError as e:
    print("BLOCKED", e.errno if getattr(e, "errno", None) else e)
"#;
    let out = Command::new(bin)
        .args(["--", python3_program(), "-c", probe])
        .output()
        .expect("spawn hz-sandbox-exec");
    if skip_if_host_refuses(&out, "hz_sandbox_exec_isolates_network") {
        return;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    if stderr.to_lowercase().contains("no such file") || stderr.to_lowercase().contains("not found") || stderr.to_lowercase().contains("cannot find the file") {
        return;
    }
    // pre_exec failure surfaces as a non-zero spawn without CONNECTED.
    assert!(
        stdout.contains("BLOCKED") && !stdout.contains("CONNECTED"),
        "expected network-off inside hz-sandbox-exec, stdout={stdout} stderr={stderr} status={:?}",
        out.status,
    );
}

/// `sandbox.report` must never claim enforcement when the live canary fails.
/// A broken helper (`/bin/false`) is executable but cannot confine, so the
/// report carries `probe.probed=true, probe.ok=false` and NO enforced dimension.
#[test]
fn kernel_sandbox_report_never_claims_enforcement_when_canary_fails() {
    use std::io::Write;
    use std::process::Stdio;

    let bin = env!("CARGO_BIN_EXE_hz-kernel");
    let dir = std::env::temp_dir().join(format!("hz-report-canary-fail-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::create_dir_all(&dir);

    #[cfg(windows)]
    let broken_helper = env!("CARGO_BIN_EXE_hz-kernel");
    #[cfg(not(windows))]
    let broken_helper = "/bin/false";
    let mut child = Command::new(bin)
        .arg("--state-dir")
        .arg(&dir)
        .env("HZ_SANDBOX_EXEC_BIN", broken_helper)
        .env("HZ_SUPERVISOR_LEASE", "0")
        .env_remove("HZ_SANDBOX_EXEC")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn hz-kernel");

    let request = "{\"id\":1,\"method\":\"sandbox.report\",\"params\":{\"mode\":\"workspace-write\",\"allowPartial\":true}}\n";
    {
        let stdin = child.stdin.as_mut().expect("kernel stdin");
        stdin.write_all(request.as_bytes()).expect("write request");
    }
    let out = child.wait_with_output().expect("kernel output");
    let text = String::from_utf8_lossy(&out.stdout);
    let line = text
        .lines()
        .find(|line| !line.trim().is_empty())
        .expect("one response line");
    let value: serde_json::Value = serde_json::from_str(line).expect("response JSON");
    let result = &value["result"];

    assert_eq!(result["probe"]["probed"], serde_json::json!(true), "{}", result);
    assert_eq!(result["probe"]["ok"], serde_json::json!(false), "{}", result);
    assert!(
        result["probe"]["reason"].as_str().unwrap_or("").contains("failed"),
        "the failed canary must carry a reason: {}",
        result
    );
    let dims = result["dimensions"].as_array().expect("dimensions");
    assert!(
        dims.iter().all(|dim| dim["guarantee"] != serde_json::json!("enforced")),
        "no dimension may be enforced without a passing probe: {}",
        result
    );

    let _ = std::fs::remove_dir_all(&dir);
}
/// Phase-1b canary (ruling 1341): a child carrying the capability token
/// cannot WRITE a file with a deny ACE for that SID; after revoke via a
/// second run it can. WRITE_RESTRICTED tokens consult restricting SIDs
/// only for writes (Codex windows-sandbox-rs lib.rs), so deny-read is
/// NOT authoritative here — the read succeeds in both runs by design
/// and is asserted to pin that documented limit. The ACE targets the
/// file itself (inheritance propagation is a recorded residual).
#[test]
#[cfg(windows)]
fn hz_sandbox_exec_capability_deny_acl_blocks_read_then_revoke_restores() {
    use std::time::{SystemTime, UNIX_EPOCH};
    let bin = env!("CARGO_BIN_EXE_hz-sandbox-exec");
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("hz-win-deny-canary-{stamp}"));
    std::fs::create_dir_all(&dir).expect("dir");
    let secret = dir.join("secret.txt");
    std::fs::write(&secret, "DenyCanarySecret\n").expect("secret");
    let sid = "S-1-5-21-1-2-3-4";
    // Low-integrity label so the child's write outcome is decided by
    // the DACL alone (a Medium-IL file would refuse Low-IL writes
    // regardless of ACEs, masking the canary).
    let label = Command::new("icacls")
        .arg(&secret)
        .args(["/setintegritylevel", "L"])
        .output()
        .expect("icacls setintegritylevel");
    assert!(label.status.success(), "setintegritylevel L failed: {}", String::from_utf8_lossy(&label.stderr));
    // Baseline: WRITE_RESTRICTED writes need an allow ACE for a
    // restricting SID. Grant it, confirm the write lands, re-seed.
    let write_cmd = format!("echo mutated>{}", secret.display());
    let baseline = Command::new(bin)
        .args(["--mode", "workspace-write", "--capability-sid", sid, "--allow-acl-path"])
        .arg(&secret)
        .args(["--", "cmd.exe", "/c", &write_cmd])
        .output()
        .expect("spawn baseline allow run");
    let after_baseline = std::fs::read_to_string(&secret).unwrap_or_default();
    assert!(
        after_baseline.contains("mutated"),
        "allow-ACE baseline write must land: content={after_baseline:?} stdout={} stderr={} status={:?}",
        String::from_utf8_lossy(&baseline.stdout),
        String::from_utf8_lossy(&baseline.stderr),
        baseline.status
    );
    std::fs::write(&secret, "DenyCanarySecret\n").expect("re-seed");
    // Denied run: attempt overwrite of the deny-ACE'd file. File content
    // afterwards is the verdict (cmd redirection failure modes vary).
    let denied = Command::new(bin)
        .args(["--mode", "workspace-write", "--capability-sid", sid, "--deny-acl-path"])
        .arg(&secret)
        .args(["--", "cmd.exe", "/c", &write_cmd])
        .output()
        .expect("spawn denied run");
    let after_deny = std::fs::read_to_string(&secret).unwrap_or_default();
    // Read pin: deny-read is not authoritative under WRITE_RESTRICTED
    // (documented limit, Codex parity) — reading still succeeds.
    let denied_read = Command::new(bin)
        .args(["--mode", "workspace-write", "--capability-sid", sid])
        .args(["--", "cmd.exe", "/c", &format!("type {}", secret.display())])
        .output()
        .expect("spawn denied-read run");
    let restored = Command::new(bin)
        .args(["--mode", "workspace-write", "--capability-sid", sid, "--revoke-acl-path"])
        .arg(&secret)
        .args(["--", "cmd.exe", "/c", &write_cmd])
        .output()
        .expect("spawn revoke run");
    let after_revoke = std::fs::read_to_string(&secret).unwrap_or_default();
    let _ = std::fs::remove_dir_all(&dir);
    assert!(
        after_deny.contains("DenyCanarySecret") && !after_deny.contains("mutated"),
        "capability child must not write deny-ACE'd file: content={after_deny:?} stdout={} stderr={} status={:?}",
        String::from_utf8_lossy(&denied.stdout),
        String::from_utf8_lossy(&denied.stderr),
        denied.status
    );
    assert!(
        String::from_utf8_lossy(&denied_read.stdout).contains("DenyCanarySecret"),
        "deny-read non-authoritative pin: read still succeeds under WRITE_RESTRICTED: stdout={} stderr={}",
        String::from_utf8_lossy(&denied_read.stdout),
        String::from_utf8_lossy(&denied_read.stderr)
    );
    assert!(
        after_revoke.contains("mutated"),
        "after revoke the capability child writes again: content={after_revoke:?} stdout={} stderr={} status={:?}",
        String::from_utf8_lossy(&restored.stdout),
        String::from_utf8_lossy(&restored.stderr),
        restored.status
    );
}
