//! Windows implementation of hz-pty-daemon (ruling **1324**, design P3
//! investigation recorded).
//!
//! Same wire contract as the unix daemon (secret-first newline JSON), over
//! a named pipe. Default backend is ConPTY (`backend:"conpty"`,
//! resize via `ResizePseudoConsole`) where a startup self-probe
//! (`cmd.exe /c echo` marker roundtrip, ruling 1343) proves the host's
//! conhost delivers pseudoconsole output; otherwise — and on any
//! spawn failure — the daemon falls back honestly to the piped
//! `bash -lc` backend (`backend:"pipe"`, resize refuses — kernel
//! 1210/1122 parity). The 1324 attach failure root cause was missing
//! STARTF_USESTDHANDLES + INVALID_HANDLE_VALUE std handles (wezterm
//! shape); this host (build 26300) additionally delivers no
//! pseudoconsole output even then, hence the probe gate.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::ffi::OsString;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::FromRawHandle;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Console::{
    ClosePseudoConsole, CreatePseudoConsole, ResizePseudoConsole, COORD, HPCON,
};
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::Threading::{
    CreateProcessW, DeleteProcThreadAttributeList, InitializeProcThreadAttributeList,
    UpdateProcThreadAttribute, CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT,
    PROCESS_INFORMATION, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, STARTUPINFOEXW,
};

/// Raw HANDLE wrapper: process/pseudoconsole handles cross threads under
/// the session mutex; the daemon is single-user same-process so the
/// usual thread-safety caveat is accepted here (handles are only ever
/// used by the owning session ops).
struct SendHandle(HANDLE);
unsafe impl Send for SendHandle {}
unsafe impl Sync for SendHandle {}
use windows_sys::Win32::System::Pipes::{ConnectNamedPipe, CreateNamedPipeW};

const RING_CAP_BYTES: u64 = 16 * 1024 * 1024;
const WRITE_CAP_BYTES: usize = 64 * 1024;
const MAX_RPC_LINE_BYTES: usize = 2 * 1024 * 1024;
const MAX_SESSIONS: usize = 32;
const PIPE_ACCESS_DUPLEX: u32 = 0x0000_0003;
const PIPE_TYPE_BYTE: u32 = 0x0000_0000;
const PIPE_READMODE_BYTE: u32 = 0x0000_0000;
const PIPE_WAIT: u32 = 0x0000_0000;
const PIPE_REJECT_REMOTE_CLIENTS: u32 = 0x0000_0008;
const PIPE_UNLIMITED_INSTANCES: u32 = 255;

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

const B64: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn b64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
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

#[allow(dead_code)]
fn b64_decode_for_test(s: &str) -> Vec<u8> {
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

/* ------------------------------- sessions ------------------------------- */

enum WinChild {
    ConPty { process: SendHandle, hpc: HPCON },
    Pipe(Child),
}

impl WinChild {
    fn terminate(&mut self) {
        match self {
            WinChild::ConPty { process, hpc } => {
                unsafe {
                    windows_sys::Win32::System::Threading::TerminateProcess(process.0, 1);
                    ClosePseudoConsole(*hpc);
                    CloseHandle(process.0);
                }
            }
            WinChild::Pipe(c) => {
                let _ = c.kill();
                let _ = c.wait();
            }
        }
    }
}

enum WinStdin {
    ConPty(std::fs::File),
    Pipe(ChildStdin),
}

impl Write for WinStdin {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            WinStdin::ConPty(f) => f.write(buf),
            WinStdin::Pipe(p) => p.write(buf),
        }
    }
    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            WinStdin::ConPty(f) => f.flush(),
            WinStdin::Pipe(p) => p.flush(),
        }
    }
}

struct WinSession {
    #[allow(dead_code)]
    id: String,
    pid: u32,
    child: WinChild,
    stdin: WinStdin,
    backend: String,
    cols: u16,
    rows: u16,
    truncated: Arc<AtomicBool>,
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
    sessions: Mutex<HashMap<String, WinSession>>,
    boot_id: String,
    last_activity_ms: std::sync::atomic::AtomicI64,
}

impl DaemonState {
    fn touch(&self) {
        self.last_activity_ms.store(now_millis(), Ordering::SeqCst);
    }
    fn record_path(&self, id: &str) -> PathBuf {
        self.sessions_dir.join(format!("{}.json", id))
    }
    fn log_path(&self, id: &str) -> PathBuf {
        self.sessions_dir.join(format!("{}.log", id))
    }
    fn persist(&self, rec: &SessionRecord) {
        let tmp = self.record_path(&rec.id).with_extension("json.tmp");
        let body = json!({
            "id": rec.id, "pid": rec.pid, "backend": rec.backend,
            "cols": rec.cols, "rows": rec.rows, "startedAtMs": rec.started_at_ms,
            "exitedAtMs": rec.exited_at_ms, "exitCode": rec.exit_code,
            "truncated": rec.truncated, "closed": rec.closed,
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
    fn live_count(&self) -> usize {
        let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let mut count = 0usize;
        for s in map.values_mut() {
            let alive = match &mut s.child {
                WinChild::Pipe(c) => matches!(c.try_wait(), Ok(None)),
                WinChild::ConPty { process, .. } => unsafe {
                    const STILL_ACTIVE: u32 = 259;
                    let mut code: u32 = 0;
                    windows_sys::Win32::System::Threading::GetExitCodeProcess(process.0, &mut code) != 0
                        && code == STILL_ACTIVE
                },
            };
            if alive {
                count += 1;
            }
        }
        count
    }
}

fn idle_should_exit(last_activity_ms: i64, live: usize, grace_secs: u64, now_ms: i64) -> bool {
    grace_secs > 0 && live == 0 && now_ms - last_activity_ms > (grace_secs as i64) * 1000
}

fn grace_secs_from_env() -> u64 {
    std::env::var("HZ_PTY_DAEMON_GRACE_SECS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .unwrap_or(60)
}

fn drain_to_ring<R: Read + Send + 'static>(
    mut reader: R,
    log_path: PathBuf,
    truncated: Arc<AtomicBool>,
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

fn resolve_bash() -> PathBuf {
    // Plain PATH order (kernel spawn parity): on this host class the first
    // hit is the WSL launcher, whose piped bash works; Git Bash (MSYS2)
    // hangs under piped stdin in probes — do not prefer it.
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            for name in ["bash.exe", "bash"] {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return candidate;
                }
            }
        }
    }
    PathBuf::from("bash")
}

fn wide(s: &str) -> Vec<u16> {
    OsString::from(s).encode_wide().chain(std::iter::once(0)).collect()
}

fn spawn_piped(
    command: &str,
    cwd: &Path,
    log_path: &Path,
) -> Result<(WinChild, WinStdin, String, u32, Arc<AtomicBool>), String> {
    let bash = resolve_bash();
    let mut child = Command::new(&bash)
        .args(["-lc", command])
        .current_dir(cwd)
        .env_remove("HZ_PTY_DAEMON_SECRET")
        .env("TERM", "xterm")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("spawn failed: {e}"))?;
    let pid = child.id();
    let stdin = child.stdin.take().ok_or_else(|| "stdin pipe missing".to_string())?;
    let truncated = Arc::new(AtomicBool::new(false));
    if let Some(out) = child.stdout.take() {
        drain_to_ring(out, log_path.to_path_buf(), truncated.clone());
    }
    if let Some(err) = child.stderr.take() {
        drain_to_ring(err, log_path.to_path_buf(), truncated.clone());
    }
    Ok((WinChild::Pipe(child), WinStdin::Pipe(stdin), "pipe".to_string(), pid, truncated))
}

/// Real ConPTY spawn (ruling 1343, design P3). The 1324 probe shape
/// failed because child std handles were inherited/cmdline wiring was
/// off; the canonical shape is: two pipes, CreatePseudoConsole on the
/// parent ends, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE via an extended
/// startup-info attribute list, bInheritHandles=FALSE, and the parent
/// closing the child ends after spawn.
/// Bash resolution for the ConPTY backend (ruling 1343): the WSL
/// launcher (`System32\bash.exe`) produces no output under a
/// pseudoconsole on this host class, while Git Bash works. Order:
/// `HZ_PTY_DAEMON_BASH` override, well-known Git locations, then PATH
/// entries skipping System32/WindowsApps stubs, then plain resolve.
fn resolve_bash_conpty() -> PathBuf {
    if let Ok(raw) = std::env::var("HZ_PTY_DAEMON_BASH") {
        let candidate = PathBuf::from(raw.trim());
        if candidate.is_file() {
            return candidate;
        }
    }
    let mut well_known: Vec<PathBuf> = Vec::new();
    for var in ["ProgramFiles", "ProgramFiles(x86)"] {
        if let Ok(base) = std::env::var(var) {
            well_known.push(PathBuf::from(&base).join("Git").join("usr").join("bin").join("bash.exe"));
            well_known.push(PathBuf::from(&base).join("Git").join("bin").join("bash.exe"));
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        well_known.push(PathBuf::from(local).join("Programs").join("Git").join("usr").join("bin").join("bash.exe"));
    }
    for candidate in well_known {
        if candidate.is_file() {
            return candidate;
        }
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            for name in ["bash.exe", "bash"] {
                let candidate = dir.join(name);
                let lower = candidate.to_string_lossy().to_ascii_lowercase();
                if candidate.is_file() && !lower.contains("system32") && !lower.contains("windowsapps") {
                    return candidate;
                }
            }
        }
    }
    resolve_bash()
}

/// Returns true when `path` targets a Windows batch script (`.bat` / `.cmd`)
/// whose arguments are re-parsed by `cmd.exe` (CVE-2024-24576).
pub(crate) fn win32_is_batch_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("bat") || ext.eq_ignore_ascii_case("cmd"))
        .unwrap_or(false)
}

/// Hardened quoting for `.bat`/`.cmd` invocations (CVE-2024-24576).
/// Rejects embedded CR/LF/NUL bytes (which `cmd.exe` cannot safely escape) and
/// neutralizes `%` and `cmd.exe` metacharacters (`&|<>()^!`) with `^`.
pub(crate) fn win32_quote_batch_arg(arg: &str) -> Result<String, String> {
    if arg.contains('\r') || arg.contains('\n') || arg.contains('\0') {
        return Err("refusing Windows batch argument containing CR, LF, or NUL".to_string());
    }
    let quoted = win32_quote_arg(arg);
    let mut out = String::with_capacity(quoted.len() + 8);
    for ch in quoted.chars() {
        match ch {
            '&' | '|' | '<' | '>' | '(' | ')' | '^' | '%' | '!' => {
                out.push('^');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    Ok(out)
}

fn win32_quote_arg(arg: &str) -> String {
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            for _ in 0..(backslashes * 2 + 1) {
                out.push('\\');
            }
            out.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                out.push('\\');
            }
            backslashes = 0;
            out.push(ch);
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

fn spawn_conpty(
    command: &str,
    cwd: &Path,
    log_path: &Path,
    cols: u16,
    rows: u16,
) -> Result<(WinChild, WinStdin, String, u32, Arc<AtomicBool>), String> {
    let bash = resolve_bash_conpty();
    let quoted_cmd = if win32_is_batch_path(&bash) {
        win32_quote_batch_arg(command)?
    } else {
        win32_quote_arg(command)
    };
    let cmdline = wide(&format!(
        "{} -lc {}",
        win32_quote_arg(&bash.to_string_lossy()),
        quoted_cmd
    ));
    spawn_conpty_cmdline(cmdline, cwd, log_path, cols, rows)
}

fn spawn_conpty_cmdline(
    mut cmdline: Vec<u16>,
    cwd: &Path,
    log_path: &Path,
    cols: u16,
    rows: u16,
) -> Result<(WinChild, WinStdin, String, u32, Arc<AtomicBool>), String> {
    use std::os::windows::io::FromRawHandle;
    let cwd_wide = wide(&cwd.to_string_lossy());
    let mut input_read: HANDLE = std::ptr::null_mut();
    let mut input_write: HANDLE = std::ptr::null_mut();
    let mut output_read: HANDLE = std::ptr::null_mut();
    let mut output_write: HANDLE = std::ptr::null_mut();
    let fail = |stage: &str| -> String {
        format!("conpty {stage} failed: {}", std::io::Error::last_os_error())
    };
    if unsafe {
        CreatePipe(&mut input_read, &mut input_write, std::ptr::null(), 0)
    } == 0
    {
        return Err(fail("input pipe"));
    }
    if unsafe {
        CreatePipe(&mut output_read, &mut output_write, std::ptr::null(), 0)
    } == 0
    {
        unsafe {
            CloseHandle(input_read);
            CloseHandle(input_write);
        }
        return Err(fail("output pipe"));
    }
    let mut hpc: HPCON = 0;
    let size = COORD { X: cols as i16, Y: rows as i16 };
    let hr = unsafe { CreatePseudoConsole(size, input_read, output_write, 0, &mut hpc) };
    if hr < 0 || hpc == 0 {
        unsafe {
            CloseHandle(input_read);
            CloseHandle(input_write);
            CloseHandle(output_read);
            CloseHandle(output_write);
        }
        return Err(format!("conpty CreatePseudoConsole failed hr={hr:#x}"));
    }
    // Attribute list (two-phase sizing per the Win32 contract).
    let mut list_size: usize = 0;
    unsafe {
        InitializeProcThreadAttributeList(std::ptr::null_mut(), 1, 0, &mut list_size);
    }
    // PROC_THREAD_ATTRIBUTE_LIST needs pointer alignment; Vec<u8> does
    // not guarantee it, so allocate words.
    let mut list_words = vec![0usize; list_size.div_ceil(std::mem::size_of::<usize>())];
    let list_ptr = list_words.as_mut_ptr().cast();
    let init_ok = unsafe { InitializeProcThreadAttributeList(list_ptr, 1, 0, &mut list_size) };
    if init_ok == 0 {
        unsafe {
            ClosePseudoConsole(hpc);
            CloseHandle(input_read);
            CloseHandle(input_write);
            CloseHandle(output_read);
            CloseHandle(output_write);
        }
        return Err(fail("InitializeProcThreadAttributeList"));
    }
    let upd_ok = unsafe {
        UpdateProcThreadAttribute(
            list_ptr,
            0,
            PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
            (hpc as *mut std::ffi::c_void).cast(),
            std::mem::size_of::<HPCON>(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if upd_ok == 0 {
        unsafe {
            DeleteProcThreadAttributeList(list_ptr);
            ClosePseudoConsole(hpc);
            CloseHandle(input_read);
            CloseHandle(input_write);
            CloseHandle(output_read);
            CloseHandle(output_write);
        }
        return Err(fail("UpdateProcThreadAttribute(PSEUDOCONSOLE)"));
    }
    let mut startup: STARTUPINFOEXW = unsafe { std::mem::zeroed() };
    startup.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
    // wezterm shape (via HorizonCode utils/pty): explicit std handles set to
    // INVALID_HANDLE_VALUE makes the kernel substitute the pseudoconsole
    // handles. NULL handles + no flag instead inherit the parent's
    // console — the exact 1324 probe symptom (ruling 1343).
    startup.StartupInfo.dwFlags = windows_sys::Win32::System::Threading::STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = -1isize as HANDLE;
    startup.StartupInfo.hStdOutput = -1isize as HANDLE;
    startup.StartupInfo.hStdError = -1isize as HANDLE;
    startup.lpAttributeList = list_ptr;
    let mut proc_info: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
    let created = unsafe {
        CreateProcessW(
            std::ptr::null(),
            cmdline.as_mut_ptr(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            0, // bInheritHandles FALSE — pseudoconsole is the channel
            EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
            std::ptr::null(),
            cwd_wide.as_ptr(),
            &startup.StartupInfo,
            &mut proc_info,
        )
    };
    unsafe { DeleteProcThreadAttributeList(list_ptr) };
    // Parent keeps only input_write + output_read.
    unsafe {
        CloseHandle(input_read);
        CloseHandle(output_write);
        CloseHandle(proc_info.hThread);
    }
    if created == 0 {
        unsafe {
            ClosePseudoConsole(hpc);
            CloseHandle(input_write);
            CloseHandle(output_read);
        }
        return Err(fail("CreateProcessW"));
    }
    let pid = proc_info.dwProcessId;
    let stdin_file = unsafe { std::fs::File::from_raw_handle(input_write.cast()) };
    let stdout_file = unsafe { std::fs::File::from_raw_handle(output_read.cast()) };
    let truncated = Arc::new(AtomicBool::new(false));
    drain_to_ring(stdout_file, log_path.to_path_buf(), truncated.clone());
    Ok((
        WinChild::ConPty { process: SendHandle(proc_info.hProcess), hpc },
        WinStdin::ConPty(stdin_file),
        "conpty".to_string(),
        pid,
        truncated,
    ))
}
/// ConPTY self-probe (ruling 1343): spawn `cmd.exe /c echo <marker>`
/// under a pseudoconsole and require the marker in the ring within
/// 2s. Some hosts (build 26300 in the 1343 investigation: nine repro
/// variants, canonical wezterm shape incl. STARTF_USESTDHANDLES +
/// INVALID_HANDLE_VALUE std handles) attach the child yet deliver no
/// output. The probe keeps those hosts on the honest piped backend
/// instead of silently-empty sessions. Cached for process lifetime.
fn conpty_probe_ok() -> bool {
    static PROBE: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *PROBE.get_or_init(|| {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("hz-conpty-probe-{}-{nanos}", std::process::id()));
        if std::fs::create_dir_all(&dir).is_err() {
            return false;
        }
        let log_path = dir.join("probe.log");
        let _ = std::fs::write(&log_path, []);
        let marker = "HZCONPTYPROBEOK";
        let cmdline = wide(&format!("cmd.exe /c echo {marker}"));
        let spawned = spawn_conpty_cmdline(cmdline, &dir, &log_path, 80, 24);
        let ok = match spawned {
            Ok((mut child, _stdin, _backend, _pid, _trunc)) => {
                let mut found = false;
                for _ in 0..40 {
                    let text = std::fs::read_to_string(&log_path).unwrap_or_default();
                    if text.contains(marker) {
                        found = true;
                        break;
                    }
                    thread::sleep(Duration::from_millis(50));
                }
                child.terminate();
                found
            }
            Err(e) => {
                eprintln!("hz-pty-daemon (windows): conpty probe spawn failed: {e}");
                false
            }
        };
        let _ = std::fs::remove_dir_all(&dir);
        ok
    })
}

fn spawn_session_child(
    command: &str,
    cwd: &Path,
    log_path: &Path,
    force_pipe: bool,
    cols: u16,
    rows: u16,
) -> Result<(WinChild, WinStdin, String, u32, Arc<AtomicBool>), String> {
    if force_pipe || !conpty_probe_ok() {
        return spawn_piped(command, cwd, log_path);
    }
    match spawn_conpty(command, cwd, log_path, cols, rows) {
        Ok(spawned) => Ok(spawned),
        Err(e) => {
            eprintln!("hz-pty-daemon (windows): conpty spawn failed ({e}); falling back to piped backend");
            spawn_piped(command, cwd, log_path)
        }
    }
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
    let log_path = state.log_path(&id);
    std::fs::write(&log_path, []).map_err(|e| format!("cannot create ring log: {e}"))?;
    let (mut child, stdin, backend, pid, truncated) =
        spawn_session_child(command, cwd, &log_path, force_pipe, cols, rows)?;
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
        child.terminate();
        return Err(format!("duplicate sessionId {id}"));
    }
    state.persist(&rec);
    map.insert(
        id.clone(),
        WinSession {
            id: id.clone(),
            pid,
            child,
            stdin,
            backend: backend.clone(),
            cols,
            rows,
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
    match &session.child {
        WinChild::ConPty { hpc, .. } => {
            let size = COORD { X: cols as i16, Y: rows as i16 };
            let hr = unsafe { ResizePseudoConsole(*hpc, size) };
            if hr < 0 {
                return Err(format!("ResizePseudoConsole failed hr={hr:#x}"));
            }
            session.cols = cols;
            session.rows = rows;
            // ConPTY resize itself notifies the child; there is no SIGWINCH
            // process-group signal on win32 (honest stamp).
            Ok(json!({ "sessionId": id, "cols": cols, "rows": rows, "sigwinchSent": false }))
        }
        WinChild::Pipe(_) => Err("resize requires ConPTY backend".to_string()),
    }
}

fn handle_read(state: &DaemonState, params: &Value) -> Result<Value, String> {
    let id = params.get("sessionId").and_then(Value::as_str).unwrap_or("");
    validate_session_id(id)?;
    let mut rec = state.load_record(id).ok_or_else(|| format!("unknown sessionId {id}"))?;
    {
        let mut map = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(session) = map.get_mut(id) {
            let mut changed = false;
            if session.truncated.load(Ordering::SeqCst) && !rec.truncated {
                rec.truncated = true;
                changed = true;
            }
            if rec.exited_at_ms.is_none() {
                match &mut session.child {
                    WinChild::Pipe(c) => {
                        if let Ok(Some(status)) = c.try_wait() {
                            rec.exited_at_ms = Some(now_millis());
                            rec.exit_code = status.code();
                            changed = true;
                        }
                    }
                    WinChild::ConPty { process, .. } => unsafe {
                        const STILL_ACTIVE: u32 = 259;
                        let mut code: u32 = 0;
                        if windows_sys::Win32::System::Threading::GetExitCodeProcess(
                            process.0,
                            &mut code,
                        ) != 0
                            && code != STILL_ACTIVE
                        {
                            rec.exited_at_ms = Some(now_millis());
                            rec.exit_code = Some(code as i32);
                            changed = true;
                        }
                    },
                }
            }
            if changed {
                state.persist(&rec);
            }
        }
    }
    let after = params.get("afterOffset").and_then(Value::as_u64).unwrap_or(0) as usize;
    let bytes = std::fs::read(state.log_path(id)).unwrap_or_default();
    let start = after.min(bytes.len());
    Ok(json!({
        "sessionId": id,
        "dataB64": b64_encode(&bytes[start..]),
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
    session.child.terminate();
    let mut rec = state.load_record(id).unwrap_or(SessionRecord {
        id: id.to_string(),
        pid: session.pid,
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
                if let Some(rec) = state.load_record(id) {
                    out.push(json!({
                        "sessionId": rec.id, "pid": rec.pid, "backend": rec.backend,
                        "cols": rec.cols, "rows": rec.rows, "startedAtMs": rec.started_at_ms,
                        "exitedAtMs": rec.exited_at_ms, "exitCode": rec.exit_code,
                        "truncated": rec.truncated, "closed": rec.closed,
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

fn handle_connection(
    mut stream: std::fs::File,
    state: Arc<DaemonState>,
    secret: String,
) {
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

fn pipe_name_for(state_dir: &Path) -> String {
    // FNV-1a over the lossy path so distinct state dirs get distinct pipes.
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in state_dir.to_string_lossy().bytes() {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!(r"\\.\pipe\hz-pty-daemon-{:016x}", hash)
}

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
    // Scrub daemon secret from process env immediately after reading so ConPTY
    // (CreateProcessW with lpEnvironment = null) and piped children never inherit it.
    // SAFETY: runs at single-threaded process startup before any threads or pipes exist.
    #[allow(clippy::disallowed_methods)]
    std::env::remove_var("HZ_PTY_DAEMON_SECRET");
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
    let pipe_name = pipe_name_for(&state_dir);
    // Publish the pipe name where later discovery (kernel proxy P3 wiring)
    // can find it without reimplementing the hash.
    let identity = json!({
        "pid": std::process::id(),
        "bootId": uuid::Uuid::new_v4().to_string(),
        "pipe": pipe_name,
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
    let pipe_wide = wide(&pipe_name);
    loop {
        let pipe_handle = unsafe {
            CreateNamedPipeW(
                pipe_wide.as_ptr(),
                PIPE_ACCESS_DUPLEX,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                PIPE_UNLIMITED_INSTANCES,
                65536,
                65536,
                0,
                std::ptr::null_mut(),
            )
        };
        if pipe_handle == INVALID_HANDLE_VALUE || pipe_handle.is_null() {
            // Grace exit also applies between pipe instances.
            if idle_should_exit(
                state.last_activity_ms.load(Ordering::SeqCst),
                state.live_count(),
                grace_secs,
                now_millis(),
            ) {
                return;
            }
            thread::sleep(Duration::from_millis(200));
            continue;
        }
        // ConnectNamedPipe blocks until a client arrives; poll idle state
        // with an overlapped-free short wait via a helper thread is complex,
        // so use a timed wait on a manual-reset event-less pipe: simplest
        // correct approach is blocking connect (grace exit then applies
        // between connections, matching pre-1321 unix behavior closely
        // enough for P3).
        let connected = unsafe { ConnectNamedPipe(pipe_handle, std::ptr::null_mut()) };
        if connected == 0 {
            // ERROR_PIPE_CONNECTED (535) also reports success-ish; treat any
            // nonzero last-error other than 535 as failure.
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() != Some(535) {
                unsafe {
                    CloseHandle(pipe_handle);
                }
                if idle_should_exit(
                    state.last_activity_ms.load(Ordering::SeqCst),
                    state.live_count(),
                    grace_secs,
                    now_millis(),
                ) {
                    return;
                }
                thread::sleep(Duration::from_millis(100));
                continue;
            }
        }
        state.touch();
        let file = unsafe { std::fs::File::from_raw_handle(pipe_handle as _) };
        let st = Arc::clone(&state);
        let sec = secret.clone();
        thread::spawn(move || handle_connection(file, st, sec));
    }
}

/* --------------------------------- tests --------------------------------- */

#[cfg(test)]
mod tests {
    use super::*;

    fn test_state(tag: &str) -> (Arc<DaemonState>, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "hz-pty-daemon-win-test-{}-{}-{}",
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

    #[test]
    fn piped_session_roundtrip_win32() {
        let (state, dir) = test_state("pipe");
        let created = handle_create(
            &state,
            &json!({ "command": "cat", "cwd": dir.to_string_lossy(), "backendForce": "pipe" }),
        )
        .unwrap();
        let id = created.get("sessionId").unwrap().as_str().unwrap().to_string();
        assert_eq!(created.get("backend").unwrap().as_str(), Some("pipe"));
        handle_write(&state, &json!({ "sessionId": id, "text": "hello-win32\n" })).unwrap();
        let mut found = false;
        for _ in 0..200 {
            let read = handle_read(&state, &json!({ "sessionId": id, "afterOffset": 0 })).unwrap();
            let text = String::from_utf8_lossy(&b64_decode_for_test(read.get("dataB64").unwrap().as_str().unwrap())).to_string();
            if text.contains("hello-win32") {
                found = true;
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        assert!(found, "piped cat echo never reached the ring");
        handle_close(&state, &json!({ "sessionId": id })).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn conpty_session_spawn_echo_and_resize_win32() {
        // Ruling 1343 (design P3): default create attaches a real
        // pseudoconsole where the host probe passes (output reaches
        // the ring; resize succeeds). Where the probe fails (this
        // host class), the honest piped backend must serve instead —
        // output still reaches the ring either way.
        let (state, dir) = test_state("conpty-real");
        let created = handle_create(
            &state,
            &json!({ "command": "printf 'conpty-real-ok\\n'", "cwd": dir.to_string_lossy(), "cols": 100, "rows": 30 }),
        )
        .unwrap();
        let id = created.get("sessionId").unwrap().as_str().unwrap().to_string();
        let backend = created.get("backend").unwrap().as_str().unwrap().to_string();
        let probed = conpty_probe_ok();
        let expected = if probed { "conpty" } else { "pipe" };
        assert_eq!(backend, expected, "backend must match the conpty self-probe");
        let mut found = false;
        for _ in 0..200 {
            let read = handle_read(&state, &json!({ "sessionId": id, "afterOffset": 0 })).unwrap();
            let text = String::from_utf8_lossy(&b64_decode_for_test(read.get("dataB64").unwrap().as_str().unwrap())).to_string();
            if text.contains("conpty-real-ok") {
                found = true;
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        assert!(found, "child output never reached the ring (backend={backend})");
        if probed {
            let resized = handle_resize(&state, &json!({ "sessionId": id, "cols": 120, "rows": 40 })).unwrap();
            assert_eq!(resized.get("cols").unwrap().as_u64(), Some(120));
            assert_eq!(resized.get("sigwinchSent").unwrap().as_bool(), Some(false));
        }
        handle_close(&state, &json!({ "sessionId": id })).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn piped_fallback_session_prints_win32() {
        let (state, dir) = test_state("conpty");
        let created = handle_create(
            &state,
            &json!({ "command": "printf 'pty-hello-win\\n'", "cwd": dir.to_string_lossy(), "cols": 100, "rows": 30 }),
        )
        .unwrap();
        let id = created.get("sessionId").unwrap().as_str().unwrap().to_string();
        let backend = created.get("backend").unwrap().as_str().unwrap().to_string();
        let mut found = false;
        for _ in 0..200 {
            let read = handle_read(&state, &json!({ "sessionId": id, "afterOffset": 0 })).unwrap();
            let text = String::from_utf8_lossy(&b64_decode_for_test(read.get("dataB64").unwrap().as_str().unwrap())).to_string();
            let _ = &text;
            if text.contains("pty-hello-win") {
                found = true;
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        assert!(found, "conpty/pipe output never reached the ring (backend={backend})");
        if backend == "conpty" {
            let resized = handle_resize(&state, &json!({ "sessionId": id, "cols": 120, "rows": 40 })).unwrap();
            assert_eq!(resized.get("cols").unwrap().as_u64(), Some(120));
            assert_eq!(resized.get("sigwinchSent").unwrap().as_bool(), Some(false));
        }
        handle_close(&state, &json!({ "sessionId": id })).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn idle_exit_predicate_win() {
        assert!(idle_should_exit(0, 0, 60, 61_000));
        assert!(!idle_should_exit(0, 1, 60, 3_600_000));
        assert!(!idle_should_exit(0, 0, 0, 3_600_000));
    }

    #[test]
    fn validate_session_id_enforces_strict_charset_and_length() {
        assert!(validate_session_id("abc_123-XYZ").is_ok());
        assert!(validate_session_id(&"a".repeat(128)).is_ok());
        assert!(validate_session_id("").is_err());
        assert!(validate_session_id(&"a".repeat(129)).is_err());
        assert!(validate_session_id("../evil").is_err());
        assert!(validate_session_id(r"foo\bar").is_err());
        assert!(validate_session_id("foo/bar").is_err());
        assert!(validate_session_id("bad id").is_err());
        assert!(validate_session_id("sess.1").is_err());

        let (state, dir) = test_state("validate-id");
        assert!(handle_read(&state, &json!({ "sessionId": "../escape" })).is_err());
        assert!(handle_write(&state, &json!({ "sessionId": "bad/id", "text": "x" })).is_err());
        assert!(handle_close(&state, &json!({ "sessionId": "" })).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    #[allow(clippy::disallowed_methods)]
    fn child_env_does_not_inherit_daemon_secret_win32() {
        let prev = std::env::var_os("HZ_PTY_DAEMON_SECRET");
        std::env::set_var("HZ_PTY_DAEMON_SECRET", "top-secret-daemon-token-win32");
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
        for _ in 0..200 {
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
        assert!(!out.contains("top-secret-daemon-token-win32"), "secret leaked: {out}");
    }
}
