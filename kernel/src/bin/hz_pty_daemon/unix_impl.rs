//! Unix implementation of hz-pty-daemon (ruling **1317**).
//!
//! Protocol: newline-delimited JSON per connection.
//!   request:  {"id":1,"method":"hello","params":{"secret":"…"}}
//!   response: {"id":1,"result":{…}} | {"id":1,"error":"…"}
//! Methods: hello, ping, create, write, resize, read, close, list.
//! Sessions persist records + append-only output rings under
//! `<state-dir>/pty-sessions/` so a restarted kernel can reattach by id.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, IntoRawFd, OwnedFd};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const RING_CAP_BYTES: u64 = 16 * 1024 * 1024;
const WRITE_CAP_BYTES: usize = 64 * 1024;
const MAX_SESSIONS: usize = 32;

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn clamp_dim(raw: Option<u64>, default: u16) -> u16 {
    let n = raw.unwrap_or(u64::from(default));
    if n == 0 {
        default
    } else {
        u16::try_from(n.min(512)).unwrap_or(default)
    }
}

/* ------------------------------- base64 ------------------------------- */

const B64: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn b64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for chunk in data.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(B64[(n >> 18) as usize & 63] as char);
        out.push(B64[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { B64[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { B64[n as usize & 63] as char } else { '=' });
    }
    out
}

/* ------------------------------ sessions ------------------------------ */

enum SessionStdin {
    Pipe(ChildStdin),
    Pty(std::fs::File),
}

impl Write for SessionStdin {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            Self::Pipe(p) => p.write(buf),
            Self::Pty(f) => f.write(buf),
        }
    }
    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Self::Pipe(p) => p.flush(),
            Self::Pty(f) => f.flush(),
        }
    }
}

struct Session {
    id: String,
    child: Child,
    stdin: SessionStdin,
    backend: String,
    cols: u16,
    rows: u16,
    #[allow(dead_code)]
    record_path: PathBuf,
    #[allow(dead_code)]
    log_path: PathBuf,
    truncated: Arc<std::sync::atomic::AtomicBool>,
}

#[derive(Clone)]
struct SessionRecord {
    id: String,
    pid: u32,
    backend: String,
    cols: u16,
    rows: u16,
    started_at_ms: i64,
    exited_at_ms: Option<i64>,
    exit_code: Option<i32>,
    truncated: bool,
    closed: bool,
}

struct DaemonState {
    sessions_dir: PathBuf,
    sessions: Mutex<HashMap<String, Session>>,
    boot_id: String,
    last_activity_ms: std::sync::atomic::AtomicI64,
}

impl DaemonState {
    fn touch(&self) {
        self.last_activity_ms
            .store(now_millis(), std::sync::atomic::Ordering::SeqCst);
    }

    fn live_count(&self) -> usize {
        let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let mut live = 0;
        for session in map.values_mut() {
            if matches!(session.child.try_wait(), Ok(None)) {
                live += 1;
            }
        }
        live
    }
}

/// Grace-window exit predicate (ruling **1321**): exit when no live
/// session holds the daemon and it has been idle past the grace window.
/// `grace_secs == 0` disables exit (daemon lives until killed).
fn idle_should_exit(last_activity_ms: i64, live: usize, grace_secs: u64, now_ms: i64) -> bool {
    grace_secs > 0 && live == 0 && now_ms - last_activity_ms > (grace_secs as i64) * 1000
}

fn grace_secs_from_env() -> u64 {
    std::env::var("HZ_PTY_DAEMON_GRACE_SECS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .unwrap_or(60)
}

impl DaemonState {
    fn record_path(&self, id: &str) -> PathBuf {
        self.sessions_dir.join(format!("{}.json", id))
    }
    fn log_path(&self, id: &str) -> PathBuf {
        self.sessions_dir.join(format!("{}.log", id))
    }

    fn persist(&self, rec: &SessionRecord) {
        let tmp = self.record_path(&rec.id).with_extension("json.tmp");
        let body = json!({
            "id": rec.id,
            "pid": rec.pid,
            "backend": rec.backend,
            "cols": rec.cols,
            "rows": rec.rows,
            "startedAtMs": rec.started_at_ms,
            "exitedAtMs": rec.exited_at_ms,
            "exitCode": rec.exit_code,
            "truncated": rec.truncated,
            "closed": rec.closed,
        });
        if std::fs::write(&tmp, body.to_string()).is_ok() {
            let _ = std::fs::rename(&tmp, self.record_path(&rec.id));
        }
    }

    fn load_record(&self, id: &str) -> Option<SessionRecord> {
        let text = std::fs::read_to_string(self.record_path(id)).ok()?;
        let v: Value = serde_json::from_str(&text).ok()?;
        Some(SessionRecord {
            id: v.get("id")?.as_str()?.to_string(),
            pid: v.get("pid")?.as_u64()? as u32,
            backend: v.get("backend")?.as_str()?.to_string(),
            cols: v.get("cols")?.as_u64()? as u16,
            rows: v.get("rows")?.as_u64()? as u16,
            started_at_ms: v.get("startedAtMs")?.as_i64()?,
            exited_at_ms: v.get("exitedAtMs").and_then(Value::as_i64),
            exit_code: v.get("exitCode").and_then(Value::as_i64).map(|n| n as i32),
            truncated: v.get("truncated").and_then(Value::as_bool).unwrap_or(false),
            closed: v.get("closed").and_then(Value::as_bool).unwrap_or(false),
        })
    }

    fn refresh_exit(&self, id: &str) {
        let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let Some(session) = map.get_mut(id) else { return };
        if let Ok(Some(status)) = session.child.try_wait() {
            let rec = SessionRecord {
                id: session.id.clone(),
                pid: session.child.id(),
                backend: session.backend.clone(),
                cols: session.cols,
                rows: session.rows,
                started_at_ms: 0,
                exited_at_ms: Some(now_millis()),
                exit_code: status.code(),
                truncated: session.truncated.load(Ordering::SeqCst),
                closed: false,
            };
            // Preserve startedAtMs from the on-disk record.
            let mut rec = rec;
            if let Some(old) = self.load_record(id) {
                rec.started_at_ms = old.started_at_ms;
            }
            self.persist(&rec);
        }
    }
}

/* ------------------------------ PTY spawn ------------------------------ */

fn open_posix_pty_pair() -> Result<(OwnedFd, OwnedFd), String> {
    use std::ffi::CStr;
    unsafe {
        let master = libc::posix_openpt(libc::O_RDWR | libc::O_NOCTTY);
        if master < 0 {
            return Err(format!("posix_openpt failed: {}", std::io::Error::last_os_error()));
        }
        if libc::grantpt(master) != 0 {
            let e = std::io::Error::last_os_error();
            libc::close(master);
            return Err(format!("grantpt failed: {e}"));
        }
        if libc::unlockpt(master) != 0 {
            let e = std::io::Error::last_os_error();
            libc::close(master);
            return Err(format!("unlockpt failed: {e}"));
        }
        let slave_name = {
            #[cfg(target_os = "linux")]
            {
                let mut name = [0 as libc::c_char; 128];
                if libc::ptsname_r(master, name.as_mut_ptr(), name.len()) != 0 {
                    let e = std::io::Error::last_os_error();
                    libc::close(master);
                    return Err(format!("ptsname_r failed: {e}"));
                }
                CStr::from_ptr(name.as_ptr()).to_owned()
            }
            #[cfg(not(target_os = "linux"))]
            {
                static PTSNAME_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
                let _guard = PTSNAME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
                let ptr = libc::ptsname(master);
                if ptr.is_null() {
                    let e = std::io::Error::last_os_error();
                    libc::close(master);
                    return Err(format!("ptsname failed: {e}"));
                }
                CStr::from_ptr(ptr).to_owned()
            }
        };
        let slave = libc::open(slave_name.as_ptr(), libc::O_RDWR | libc::O_NOCTTY);
        if slave < 0 {
            let e = std::io::Error::last_os_error();
            libc::close(master);
            return Err(format!("open pty slave failed: {e}"));
        }
        Ok((OwnedFd::from_raw_fd(master), OwnedFd::from_raw_fd(slave)))
    }
}

fn apply_winsize(master_fd: i32, cols: u16, rows: u16) -> Result<(), String> {
    let mut ws = libc::winsize { ws_row: rows, ws_col: cols, ws_xpixel: 0, ws_ypixel: 0 };
    let rc = unsafe { libc::ioctl(master_fd, libc::TIOCSWINSZ, &mut ws as *mut _) };
    if rc == -1 {
        return Err(format!("TIOCSWINSZ failed: {}", std::io::Error::last_os_error()));
    }
    Ok(())
}

fn drain_to_ring<R: Read + Send + 'static>(
    mut reader: R,
    log_path: PathBuf,
    truncated: Arc<std::sync::atomic::AtomicBool>,
) {
    thread::spawn(move || {
        let mut file = match std::fs::OpenOptions::new().append(true).open(&log_path) {
            Ok(f) => f,
            Err(_) => return,
        };
        let mut written: u64 = std::fs::metadata(&log_path).map(|m| m.len()).unwrap_or(0);
        let mut buf = [0u8; 4096];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if written + n as u64 > RING_CAP_BYTES {
                        truncated.store(true, Ordering::SeqCst);
                        continue;
                    }
                    let _ = file.write_all(&buf[..n]);
                    let _ = file.flush();
                    written += n as u64;
                }
                Err(_) => break,
            }
        }
    });
}

fn which_in_path(program: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    std::env::split_paths(&path_var)
        .map(|dir| dir.join(program))
        .find(|candidate| candidate.is_file())
}

/// util-linux `script` backend (kernel 1118 parity): the child runs under a
/// script-owned PTY; stdin stays a pipe the daemon writes into.
fn spawn_session_script(
    script: &Path,
    command: &str,
    cwd: &Path,
    log_path: &Path,
) -> Result<(Child, SessionStdin, String, Arc<std::sync::atomic::AtomicBool>), String> {
    use std::os::unix::process::CommandExt;
    let mut cmd = Command::new(script);
    cmd.args(["-qec", command, "/dev/null"])
        .current_dir(cwd)
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("HOME", cwd.to_string_lossy().as_ref())
        .env("LANG", "C.UTF-8")
        .env("PAGER", "cat")
        .env("GIT_PAGER", "cat")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = cmd.spawn().map_err(|e| format!("spawn script failed: {e}"))?;
    let stdin = child.stdin.take().ok_or_else(|| "script stdin pipe missing".to_string())?;
    let truncated = Arc::new(std::sync::atomic::AtomicBool::new(false));
    if let Some(out) = child.stdout.take() {
        drain_to_ring(out, log_path.to_path_buf(), truncated.clone());
    }
    if let Some(err) = child.stderr.take() {
        drain_to_ring(err, log_path.to_path_buf(), truncated.clone());
    }
    Ok((child, SessionStdin::Pipe(stdin), "script".to_string(), truncated))
}

fn spawn_session_child(
    command: &str,
    cwd: &Path,
    log_path: &Path,
    force_pipe: bool,
    prefer_script: bool,
    cols: u16,
    rows: u16,
) -> Result<(Child, SessionStdin, String, Arc<std::sync::atomic::AtomicBool>), String> {
    use std::os::unix::process::CommandExt;
    let backend_pref = std::env::var("HZ_PTY_BACKEND")
        .ok()
        .map(|v| v.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    if prefer_script || backend_pref.as_deref() == Some("script") {
        if let Some(script) = which_in_path("script") {
            return spawn_session_script(&script, command, cwd, log_path);
        }
    }
    if !force_pipe {
        if let Ok(pair) = open_posix_pty_pair() {
            let (master, slave) = pair;
            let slave_fd = slave.as_raw_fd();
            let (in_fd, out_fd, err_fd) =
                unsafe { (libc::dup(slave_fd), libc::dup(slave_fd), libc::dup(slave_fd)) };
            if in_fd >= 0 && out_fd >= 0 && err_fd >= 0 {
                let mut cmd = Command::new("bash");
                cmd.args(["-lc", command])
                    .current_dir(cwd)
                    .env_remove("HZ_PTY_DAEMON_SECRET")
                    .env("TERM", "xterm");
                unsafe {
                    cmd.stdin(Stdio::from_raw_fd(in_fd));
                    cmd.stdout(Stdio::from_raw_fd(out_fd));
                    cmd.stderr(Stdio::from_raw_fd(err_fd));
                    cmd.pre_exec(|| {
                        if libc::setsid() == -1 {
                            return Err(std::io::Error::last_os_error());
                        }
                        if libc::ioctl(0, libc::TIOCSCTTY as _, 0) == -1 {
                            return Err(std::io::Error::last_os_error());
                        }
                        Ok(())
                    });
                }
                match cmd.spawn() {
                    Ok(child) => {
                        drop(slave);
                        let master_fd = master.into_raw_fd();
                        let _ = apply_winsize(master_fd, cols, rows);
                        let pid = child.id() as i32;
                        if pid > 0 {
                            unsafe {
                                libc::kill(-pid, libc::SIGWINCH);
                            }
                        }
                        let truncated = Arc::new(std::sync::atomic::AtomicBool::new(false));
                        let master_read = unsafe { std::fs::File::from_raw_fd(libc::dup(master_fd)) };
                        let master_write = unsafe { std::fs::File::from_raw_fd(master_fd) };
                        drain_to_ring(master_read, log_path.to_path_buf(), truncated.clone());
                        return Ok((child, SessionStdin::Pty(master_write), "posix_openpt".to_string(), truncated));
                    }
                    Err(_) => {
                        unsafe {
                            libc::close(in_fd);
                            libc::close(out_fd);
                            libc::close(err_fd);
                        }
                        // fall through to piped
                    }
                }
            }
        }
    }
    if !force_pipe {
        if let Some(script) = which_in_path("script") {
            return spawn_session_script(&script, command, cwd, log_path);
        }
    }
    let mut cmd = Command::new("bash");
    cmd.args(["-lc", command])
        .current_dir(cwd)
        .env_remove("HZ_PTY_DAEMON_SECRET")
        .env("TERM", "xterm")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = cmd.spawn().map_err(|e| format!("spawn failed: {e}"))?;
    let stdin = child.stdin.take().ok_or_else(|| "stdin pipe missing".to_string())?;
    let truncated = Arc::new(std::sync::atomic::AtomicBool::new(false));
    if let Some(out) = child.stdout.take() {
        drain_to_ring(out, log_path.to_path_buf(), truncated.clone());
    }
    if let Some(err) = child.stderr.take() {
        drain_to_ring(err, log_path.to_path_buf(), truncated.clone());
    }
    Ok((child, SessionStdin::Pipe(stdin), "pipe".to_string(), truncated))
}

/* ------------------------------ handlers ------------------------------ */

fn validate_session_id(id: &str) -> Result<(), String> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(format!(
            "invalid sessionId {id:?}: must match [A-Za-z0-9_-]{{1,128}}"
        ));
    }
    Ok(())
}

fn handle_create(state: &DaemonState, params: &Value) -> Result<Value, String> {
    let command = params
        .get("command")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "create requires non-empty command".to_string())?;
    if command.contains('\0') {
        return Err("create command must not contain NUL".to_string());
    }
    let cwd_raw = params.get("cwd").and_then(Value::as_str).unwrap_or(".");
    let cwd = Path::new(cwd_raw);
    if !cwd.is_dir() {
        return Err(format!("create cwd is not a directory: {cwd_raw}"));
    }
    let id = params
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    validate_session_id(&id)?;
    {
        let map = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if map.len() >= MAX_SESSIONS {
            return Err(format!("session limit reached ({MAX_SESSIONS})"));
        }
        if map.contains_key(&id) {
            return Err(format!("duplicate sessionId {id}"));
        }
    }
    let cols = clamp_dim(params.get("cols").and_then(Value::as_u64), 80);
    let rows = clamp_dim(params.get("rows").and_then(Value::as_u64), 24);
    let force_pipe = params.get("backendForce").and_then(Value::as_str) == Some("pipe")
        || std::env::var("HZ_NO_PTY").map(|v| v.trim() == "1").unwrap_or(false);
    let prefer_script = params.get("backendForce").and_then(Value::as_str) == Some("script");
    let log_path = state.log_path(&id);
    std::fs::write(&log_path, []).map_err(|e| format!("cannot create ring log: {e}"))?;
    let (mut child, stdin, backend, truncated) =
        spawn_session_child(command, cwd, &log_path, force_pipe, prefer_script, cols, rows)?;
    let pid = child.id();
    let rec = SessionRecord {
        id: id.clone(),
        pid,
        backend: backend.clone(),
        cols,
        rows,
        started_at_ms: now_millis(),
        exited_at_ms: None,
        exit_code: None,
        truncated: false,
        closed: false,
    };
    let mut map = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
    if map.contains_key(&id) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(format!("duplicate sessionId {id}"));
    }
    state.persist(&rec);
    map.insert(
        id.clone(),
        Session {
            id: id.clone(),
            child,
            stdin,
            backend: backend.clone(),
            cols,
            rows,
            record_path: state.record_path(&id),
            log_path,
            truncated,
        },
    );
    Ok(json!({ "sessionId": id, "pid": pid, "backend": backend }))
}

fn handle_write(state: &DaemonState, params: &Value) -> Result<Value, String> {
    let id = params.get("sessionId").and_then(Value::as_str).unwrap_or("");
    validate_session_id(id)?;
    let text = params.get("text").and_then(Value::as_str).unwrap_or("");
    if text.len() > WRITE_CAP_BYTES {
        return Err("write exceeds 64 KiB cap".to_string());
    }
    let mut map = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
    let session = map.get_mut(id).ok_or_else(|| format!("unknown sessionId {id}"))?;
    session.stdin.write_all(text.as_bytes()).map_err(|e| format!("write failed: {e}"))?;
    session.stdin.flush().map_err(|e| format!("flush failed: {e}"))?;
    Ok(json!({ "sessionId": id, "written": text.len() }))
}

fn handle_resize(state: &DaemonState, params: &Value) -> Result<Value, String> {
    let id = params.get("sessionId").and_then(Value::as_str).unwrap_or("");
    validate_session_id(id)?;
    let cols = clamp_dim(params.get("cols").and_then(Value::as_u64), 80);
    let rows = clamp_dim(params.get("rows").and_then(Value::as_u64), 24);
    let mut map = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
    let session = map.get_mut(id).ok_or_else(|| format!("unknown sessionId {id}"))?;
    match &session.stdin {
        SessionStdin::Pty(file) => {
            apply_winsize(file.as_raw_fd(), cols, rows)?;
            let pid = session.child.id() as i32;
            let mut sigwinch = false;
            if pid > 0 {
                sigwinch = unsafe { libc::kill(-pid, libc::SIGWINCH) == 0 };
            }
            session.cols = cols;
            session.rows = rows;
            Ok(json!({ "sessionId": id, "cols": cols, "rows": rows, "sigwinchSent": sigwinch }))
        }
        SessionStdin::Pipe(_) => Err("resize requires native posix_openpt backend".to_string()),
    }
}

fn handle_read(state: &DaemonState, params: &Value) -> Result<Value, String> {
    let id = params.get("sessionId").and_then(Value::as_str).unwrap_or("");
    validate_session_id(id)?;
    state.refresh_exit(id);
    let rec = state.load_record(id).ok_or_else(|| format!("unknown sessionId {id}"))?;
    let after = params.get("afterOffset").and_then(Value::as_u64).unwrap_or(0) as usize;
    let bytes = std::fs::read(&state.log_path(id)).unwrap_or_default();
    let start = after.min(bytes.len());
    let slice = &bytes[start..];
    Ok(json!({
        "sessionId": id,
        "dataB64": b64_encode(slice),
        "nextOffset": bytes.len(),
        "truncated": rec.truncated,
        "exitedAtMs": rec.exited_at_ms,
        "exitCode": rec.exit_code,
    }))
}

fn handle_close(state: &DaemonState, params: &Value) -> Result<Value, String> {
    let id = params.get("sessionId").and_then(Value::as_str).unwrap_or("");
    validate_session_id(id)?;
    let mut map = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
    let Some(mut session) = map.remove(id) else {
        return Err(format!("unknown sessionId {id}"));
    };
    let pid = session.child.id() as i32;
    if pid > 0 {
        unsafe {
            libc::kill(-pid, libc::SIGTERM);
        }
        thread::sleep(Duration::from_millis(200));
        unsafe {
            libc::kill(-pid, libc::SIGKILL);
        }
    }
    let _ = session.child.kill();
    let _ = session.child.wait();
    let mut rec = state.load_record(id).unwrap_or(SessionRecord {
        id: id.to_string(),
        pid: pid as u32,
        backend: session.backend.clone(),
        cols: session.cols,
        rows: session.rows,
        started_at_ms: now_millis(),
        exited_at_ms: None,
        exit_code: None,
        truncated: false,
        closed: false,
    });
    rec.closed = true;
    rec.exited_at_ms = Some(now_millis());
    state.persist(&rec);
    Ok(json!({ "sessionId": id, "closed": true }))
}

fn handle_list(state: &DaemonState) -> Result<Value, String> {
    let mut out = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&state.sessions_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if let Some(id) = name.strip_suffix(".json") {
                state.refresh_exit(id);
                if let Some(rec) = state.load_record(id) {
                    out.push(json!({
                        "sessionId": rec.id,
                        "pid": rec.pid,
                        "backend": rec.backend,
                        "cols": rec.cols,
                        "rows": rec.rows,
                        "startedAtMs": rec.started_at_ms,
                        "exitedAtMs": rec.exited_at_ms,
                        "exitCode": rec.exit_code,
                        "truncated": rec.truncated,
                        "closed": rec.closed,
                        "live": !rec.closed && rec.exited_at_ms.is_none(),
                    }));
                }
            }
        }
    }
    out.sort_by_key(|v| v.get("startedAtMs").and_then(Value::as_i64).unwrap_or(0));
    Ok(json!({ "sessions": out }))
}

fn dispatch(state: &DaemonState, method: &str, params: &Value) -> Result<Value, String> {
    state.touch();
    match method {
        "ping" => {
            let n = state.sessions.lock().unwrap_or_else(|e| e.into_inner()).len();
            Ok(json!({ "ok": true, "bootId": state.boot_id, "sessions": n }))
        }
        "create" => handle_create(state, params),
        "write" => handle_write(state, params),
        "resize" => handle_resize(state, params),
        "read" => handle_read(state, params),
        "close" => handle_close(state, params),
        "list" => handle_list(state),
        _ => Err(format!("unknown method {method}")),
    }
}

const MAX_RPC_LINE_BYTES: usize = 2 * 1024 * 1024;

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn read_bounded_line<R: BufRead>(reader: &mut R, max_bytes: usize) -> Result<Option<String>, String> {
    let mut buf = Vec::new();
    loop {
        let available = reader.fill_buf().map_err(|e| format!("read error: {e}"))?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            break;
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let take = pos + 1;
            if buf.len() + take > max_bytes {
                reader.consume(take);
                return Err(format!("rpc line exceeds {max_bytes} byte cap"));
            }
            buf.extend_from_slice(&available[..take]);
            reader.consume(take);
            break;
        }
        let len = available.len();
        if buf.len() + len > max_bytes {
            reader.consume(len);
            return Err(format!("rpc line exceeds {max_bytes} byte cap"));
        }
        buf.extend_from_slice(available);
        reader.consume(len);
    }
    String::from_utf8(buf)
        .map(Some)
        .map_err(|e| format!("invalid utf-8: {e}"))
}

fn handle_connection(mut stream: UnixStream, state: Arc<DaemonState>, secret: String) {
    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });
    let mut authed = false;
    loop {
        let line = match read_bounded_line(&mut reader, MAX_RPC_LINE_BYTES) {
            Ok(Some(l)) => l,
            Ok(None) => return,
            Err(e) => {
                let _ = writeln!(stream, "{}", json!({ "id": null, "error": e }));
                let _ = stream.flush();
                return;
            }
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(e) => {
                let _ = writeln!(stream, "{}", json!({ "id": null, "error": format!("bad json: {e}") }));
                continue;
            }
        };
        let id = req.get("id").cloned().unwrap_or(Value::Null);
        let method = req.get("method").and_then(Value::as_str).unwrap_or("");
        let params = req.get("params").cloned().unwrap_or(json!({}));
        if method == "hello" {
            let presented = params.get("secret").and_then(Value::as_str).unwrap_or("");
            if !secret.is_empty() && constant_time_eq(presented.as_bytes(), secret.as_bytes()) {
                authed = true;
                let _ = writeln!(stream, "{}", json!({ "id": id, "result": { "ok": true, "bootId": state.boot_id } }));
            } else {
                let _ = writeln!(stream, "{}", json!({ "id": id, "error": "unauthorized" }));
                return;
            }
            continue;
        }
        if !authed {
            let _ = writeln!(stream, "{}", json!({ "id": id, "error": "hello required first" }));
            return;
        }
        let resp = match dispatch(&state, method, &params) {
            Ok(result) => json!({ "id": id, "result": result }),
            Err(e) => json!({ "id": id, "error": e }),
        };
        if writeln!(stream, "{}", resp).is_err() {
            return;
        }
        let _ = stream.flush();
    }
}

/* --------------------------------- main --------------------------------- */

pub fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut state_dir: Option<PathBuf> = None;
    let mut secret: Option<String> = None;
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--state-dir" => {
                i += 1;
                state_dir = args.get(i).map(PathBuf::from);
            }
            "--secret" => {
                i += 1;
                secret = args.get(i).cloned();
            }
            "--secret-file" => {
                i += 1;
                if let Some(p) = args.get(i) {
                    match std::fs::read_to_string(p) {
                        Ok(s) => secret = Some(s.trim().to_string()),
                        Err(e) => {
                            eprintln!("hz-pty-daemon: cannot read --secret-file {p}: {e}");
                            std::process::exit(2);
                        }
                    }
                }
            }
            other => {
                eprintln!("hz-pty-daemon: unknown argument {other}");
                std::process::exit(2);
            }
        }
        i += 1;
    }
    let state_dir = match state_dir {
        Some(d) => d,
        None => {
            eprintln!("hz-pty-daemon: --state-dir <dir> required");
            std::process::exit(2);
        }
    };
    let secret = secret
        .or_else(|| std::env::var("HZ_PTY_DAEMON_SECRET").ok())
        .filter(|s| !s.is_empty());
    let secret = match secret {
        Some(s) => s,
        None => {
            eprintln!("hz-pty-daemon: --secret or HZ_PTY_DAEMON_SECRET required");
            std::process::exit(2);
        }
    };
    let sessions_dir = state_dir.join("pty-sessions");
    if let Err(e) = std::fs::create_dir_all(&sessions_dir) {
        eprintln!("hz-pty-daemon: cannot create sessions dir: {e}");
        std::process::exit(2);
    }
    let socket_path = state_dir.join("pty-daemon.sock");
    if socket_path.exists() {
        match UnixStream::connect(&socket_path) {
            Ok(_) => {
                eprintln!("hz-pty-daemon: another daemon is already listening on {}", socket_path.display());
                std::process::exit(3);
            }
            Err(_) => {
                let _ = std::fs::remove_file(&socket_path);
            }
        }
    }
    let prev_umask = unsafe { libc::umask(0o077) };
    let bind_res = UnixListener::bind(&socket_path);
    let _ = unsafe { libc::umask(prev_umask) };
    let listener = match bind_res {
        Ok(l) => l,
        Err(e) => {
            eprintln!("hz-pty-daemon: bind failed: {e}");
            std::process::exit(2);
        }
    };
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&socket_path, std::fs::Permissions::from_mode(0o600));
    }
    let identity = json!({
        "pid": std::process::id(),
        "bootId": uuid::Uuid::new_v4().to_string(),
        "socket": socket_path.to_string_lossy(),
        "startedAtMs": now_millis(),
    });
    let boot_id = identity.get("bootId").and_then(Value::as_str).unwrap_or("").to_string();
    let _ = std::fs::write(state_dir.join("pty-daemon.json"), identity.to_string());
    let state = Arc::new(DaemonState {
        sessions_dir,
        sessions: Mutex::new(HashMap::new()),
        boot_id,
        last_activity_ms: std::sync::atomic::AtomicI64::new(now_millis()),
    });
    let grace_secs = grace_secs_from_env();
    let _ = listener.set_nonblocking(true);
    loop {
        match listener.accept() {
            Ok((s, _)) => {
                state.touch();
                let st = Arc::clone(&state);
                let sec = secret.clone();
                thread::spawn(move || handle_connection(s, st, sec));
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                if idle_should_exit(
                    state.last_activity_ms.load(std::sync::atomic::Ordering::SeqCst),
                    state.live_count(),
                    grace_secs,
                    now_millis(),
                ) {
                    let _ = std::fs::remove_file(&socket_path);
                    return;
                }
                thread::sleep(Duration::from_millis(100));
            }
            Err(_) => thread::sleep(Duration::from_millis(50)),
        }
    }
}

/* --------------------------------- tests --------------------------------- */

#[cfg(test)]
mod tests {
    use super::*;

    fn test_state(tag: &str) -> (Arc<DaemonState>, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "hz-pty-daemon-test-{}-{}-{}",
            std::process::id(),
            tag,
            now_millis()
        ));
        let sessions_dir = dir.join("pty-sessions");
        std::fs::create_dir_all(&sessions_dir).unwrap();
        (
            Arc::new(DaemonState {
                sessions_dir,
                sessions: Mutex::new(HashMap::new()),
                boot_id: "test-boot".to_string(),
                last_activity_ms: std::sync::atomic::AtomicI64::new(now_millis()),
            }),
            dir,
        )
    }

    fn b64_decode_for_test(s: &str) -> Vec<u8> {
        // Minimal decode for assertions (mirrors encode alphabet).
        fn val(c: u8) -> u32 {
            match c {
                b'A'..=b'Z' => (c - b'A') as u32,
                b'a'..=b'z' => (c - b'a' + 26) as u32,
                b'0'..=b'9' => (c - b'0' + 52) as u32,
                b'+' => 62,
                b'/' => 63,
                _ => 0,
            }
        }
        let bytes: Vec<u8> = s.bytes().filter(|b| *b != b'=').collect();
        let mut out = Vec::new();
        for chunk in bytes.chunks(4) {
            let mut n: u32 = 0;
            for (i, c) in chunk.iter().enumerate() {
                n |= val(*c) << (18 - 6 * i);
            }
            out.push((n >> 16) as u8);
            if chunk.len() > 2 {
                out.push((n >> 8) as u8);
            }
            if chunk.len() > 3 {
                out.push(n as u8);
            }
        }
        out
    }

    #[test]
    fn create_write_read_roundtrip_piped() {
        let (state, dir) = test_state("pipe");
        let cwd = dir.clone();
        let created = handle_create(
            &state,
            &json!({ "command": "cat", "cwd": cwd.to_string_lossy(), "backendForce": "pipe" }),
        )
        .unwrap();
        let id = created.get("sessionId").unwrap().as_str().unwrap().to_string();
        assert_eq!(created.get("backend").unwrap().as_str(), Some("pipe"));
        handle_write(&state, &json!({ "sessionId": id, "text": "hello-daemon\n" })).unwrap();
        // cat echoes piped stdin to stdout.
        let mut found = false;
        for _ in 0..50 {
            let read = handle_read(&state, &json!({ "sessionId": id, "afterOffset": 0 })).unwrap();
            let text = String::from_utf8_lossy(&b64_decode_for_test(read.get("dataB64").unwrap().as_str().unwrap())).to_string();
            if text.contains("hello-daemon") {
                found = true;
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        assert!(found, "piped cat echo never reached the ring");
        handle_close(&state, &json!({ "sessionId": id })).unwrap();
        let rec = state.load_record(&id).unwrap();
        assert!(rec.closed);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn create_native_pty_prints_and_resizes() {
        let (state, dir) = test_state("pty");
        let created = handle_create(
            &state,
            &json!({ "command": "printf pty-hello; sleep 2", "cwd": dir.to_string_lossy(), "cols": 100, "rows": 30 }),
        )
        .unwrap();
        let id = created.get("sessionId").unwrap().as_str().unwrap().to_string();
        let backend = created.get("backend").unwrap().as_str().unwrap().to_string();
        let mut found = false;
        for _ in 0..50 {
            let read = handle_read(&state, &json!({ "sessionId": id, "afterOffset": 0 })).unwrap();
            let text = String::from_utf8_lossy(&b64_decode_for_test(read.get("dataB64").unwrap().as_str().unwrap())).to_string();
            if text.contains("pty-hello") {
                found = true;
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        assert!(found, "native PTY output never reached the ring (backend={backend})");
        if backend == "posix_openpt" {
            let resized = handle_resize(&state, &json!({ "sessionId": id, "cols": 120, "rows": 40 })).unwrap();
            assert_eq!(resized.get("cols").unwrap().as_u64(), Some(120));
        }
        handle_close(&state, &json!({ "sessionId": id })).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn create_script_backend_echoes() {
        if which_in_path("script").is_none() {
            return; // util-linux script absent on this host; backend parity untestable here
        }
        let (state, dir) = test_state("script");
        let created = handle_create(
            &state,
            &json!({ "command": "printf script-hello", "cwd": dir.to_string_lossy(), "backendForce": "script" }),
        )
        .unwrap();
        let id = created.get("sessionId").unwrap().as_str().unwrap().to_string();
        assert_eq!(created.get("backend").unwrap().as_str(), Some("script"));
        let mut found = false;
        for _ in 0..50 {
            let read = handle_read(&state, &json!({ "sessionId": id, "afterOffset": 0 })).unwrap();
            let text = String::from_utf8_lossy(&b64_decode_for_test(read.get("dataB64").unwrap().as_str().unwrap())).to_string();
            if text.contains("script-hello") {
                found = true;
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        assert!(found, "script backend output never reached the ring");
        // Resize refuses on non-native backends (kernel 1122 parity).
        assert!(handle_resize(&state, &json!({ "sessionId": id, "cols": 90, "rows": 20 })).is_err());
        handle_close(&state, &json!({ "sessionId": id })).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn record_persists_and_list_sees_session() {
        let (state, dir) = test_state("list");
        let created = handle_create(
            &state,
            &json!({ "command": "sleep 5", "cwd": dir.to_string_lossy(), "backendForce": "pipe" }),
        )
        .unwrap();
        let id = created.get("sessionId").unwrap().as_str().unwrap().to_string();
        assert!(state.record_path(&id).exists());
        let listed = handle_list(&state).unwrap();
        let sessions = listed.get("sessions").unwrap().as_array().unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].get("sessionId").unwrap().as_str(), Some(id.as_str()));
        assert_eq!(sessions[0].get("live").unwrap().as_bool(), Some(true));
        handle_close(&state, &json!({ "sessionId": id })).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn socket_hello_auth_and_create_flow() {
        use std::io::{BufRead, BufReader, Write as _};
        let (state, dir) = test_state("socket");
        let (client, server) = UnixStream::pair().unwrap();
        let st = Arc::clone(&state);
        thread::spawn(move || handle_connection(server, st, "s3cret-test".to_string()));
        let mut writer = client.try_clone().unwrap();
        let mut reader = BufReader::new(client);

        // Wrong secret -> unauthorized, connection closed.
        writeln!(writer, "{}", json!({ "id": 0, "method": "hello", "params": { "secret": "wrong" } })).unwrap();
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        assert!(line.contains("unauthorized"), "{line}");
        let _ = std::fs::remove_dir_all(&dir);

        // Fresh connection: ping before hello refuses; hello then create works.
        let (state2, dir2) = test_state("socket2");
        let (client2, server2) = UnixStream::pair().unwrap();
        let st2 = Arc::clone(&state2);
        thread::spawn(move || handle_connection(server2, st2, "s3cret-test".to_string()));
        let mut w2 = client2.try_clone().unwrap();
        let mut r2 = BufReader::new(client2);
        writeln!(w2, "{}", json!({ "id": 1, "method": "ping", "params": {} })).unwrap();
        let mut line2 = String::new();
        r2.read_line(&mut line2).unwrap();
        assert!(line2.contains("hello required"), "{line2}");

        let (client3, server3) = UnixStream::pair().unwrap();
        let st3 = Arc::clone(&state2);
        thread::spawn(move || handle_connection(server3, st3, "s3cret-test".to_string()));
        let mut w3 = client3.try_clone().unwrap();
        let mut r3 = BufReader::new(client3);
        writeln!(w3, "{}", json!({ "id": 1, "method": "hello", "params": { "secret": "s3cret-test" } })).unwrap();
        let mut hello = String::new();
        r3.read_line(&mut hello).unwrap();
        assert!(hello.contains("\"ok\":true"), "{hello}");
        writeln!(
            w3,
            "{}",
            json!({ "id": 2, "method": "create", "params": { "command": "printf socket-ok", "cwd": dir2.to_string_lossy(), "backendForce": "pipe" } })
        )
        .unwrap();
        let mut created = String::new();
        r3.read_line(&mut created).unwrap();
        let created_v: Value = serde_json::from_str(created.trim()).unwrap();
        let sid = created_v.get("result").unwrap().get("sessionId").unwrap().as_str().unwrap().to_string();
        writeln!(w3, "{}", json!({ "id": 3, "method": "read", "params": { "sessionId": sid, "afterOffset": 0 } })).unwrap();
        let mut read_line = String::new();
        // First read may race the child output (bash -lc startup on loaded CI); poll up to 5s.
        let mut found = false;
        for _ in 0..100 {
            read_line.clear();
            r3.read_line(&mut read_line).unwrap();
            let v: Value = serde_json::from_str(read_line.trim()).unwrap_or(json!({}));
            if let Some(data) = v.get("result").and_then(|r| r.get("dataB64")).and_then(Value::as_str) {
                let text = String::from_utf8_lossy(&b64_decode_for_test(data)).to_string();
                if text.contains("socket-ok") {
                    found = true;
                    break;
                }
            }
            thread::sleep(Duration::from_millis(50));
            writeln!(w3, "{}", json!({ "id": 3, "method": "read", "params": { "sessionId": sid, "afterOffset": 0 } })).unwrap();
        }
        assert!(found, "socket read never returned child output");
        let _ = std::fs::remove_dir_all(&dir2);
    }

    #[test]
    fn idle_exit_predicate() {
        // grace 60s, idle 61s, no live sessions -> exit
        assert!(idle_should_exit(0, 0, 60, 61_000));
        // still within grace -> stay
        assert!(!idle_should_exit(0, 0, 60, 59_000));
        // live session holds the daemon regardless of idle time
        assert!(!idle_should_exit(0, 1, 60, 3_600_000));
        // grace 0 disables exit entirely
        assert!(!idle_should_exit(0, 0, 0, 3_600_000));
    }

    #[test]
    fn b64_roundtrip() {
        for data in [&b""[..], b"f", b"fo", b"foo", b"hello-daemon\n", &[0u8, 255, 16, 65][..]] {
            let enc = b64_encode(data);
            assert_eq!(b64_decode_for_test(&enc), data.to_vec());
        }
    }

    #[test]
    fn child_env_does_not_inherit_daemon_secret() {
        let prev = std::env::var_os("HZ_PTY_DAEMON_SECRET");
        std::env::set_var("HZ_PTY_DAEMON_SECRET", "top-secret-daemon-token-unix");
        let (state, dir) = test_state("scrub-secret");
        let created = handle_create(
            &state,
            &json!({
                "command": "printf 'VAL=[%s]\\n' \"${HZ_PTY_DAEMON_SECRET:-UNSET}\"",
                "cwd": dir.to_string_lossy(),
                "backendForce": "pipe"
            }),
        )
        .unwrap();
        let id = created.get("sessionId").unwrap().as_str().unwrap().to_string();
        let mut out = String::new();
        for _ in 0..50 {
            let read = handle_read(&state, &json!({ "sessionId": id, "afterOffset": 0 })).unwrap();
            out = String::from_utf8_lossy(&b64_decode_for_test(
                read.get("dataB64").unwrap().as_str().unwrap(),
            ))
            .to_string();
            if out.contains("VAL=[") {
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        handle_close(&state, &json!({ "sessionId": id })).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        match prev {
            Some(v) => std::env::set_var("HZ_PTY_DAEMON_SECRET", v),
            None => std::env::remove_var("HZ_PTY_DAEMON_SECRET"),
        }
        assert!(out.contains("VAL=[UNSET]"), "secret leaked into child env: {out}");
        assert!(!out.contains("top-secret-daemon-token-unix"), "secret leaked: {out}");
    }
}
