//! One launch-scoped parent-control credential for permission-minting RPCs.
//!
//! Product runtimes supply a freshly generated 256-bit hex credential through
//! an inherited PRIVATE pipe (fd 3), not through the environment, argv,
//! policy file, log, or a JSON response. This authenticates the controlling
//! parent process, NOT a particular human approval. A same-UID process that
//! can ptrace or duplicate the parent's descriptors is out of this boundary.
//!
//! Legacy standalone kernels without --control-fd remain explicitly unbound.

use std::io::Read;

const SECRET_BYTES: usize = 64;

pub fn read_from_fd(fd: u32) -> Result<String, String> {
    #[cfg(not(unix))]
    {
        let _ = fd;
        return Err(
            "HZ_PRECONDITION_FAILED: private kernel control pipe is unsupported on this OS".into(),
        );
    }
    #[cfg(unix)]
    {
        use std::os::fd::FromRawFd;
        // Creating File from a *closed* inherited descriptor triggers Rust's
        // IO-safety abort in debug builds, rather than an ordinary startup
        // refusal. Check the descriptor first; the kernel is single-threaded
        // at boot so it cannot be closed by a competing kernel thread.
        if unsafe { libc::fcntl(fd as i32, libc::F_GETFD) } < 0 {
            return Err("HZ_PRECONDITION_FAILED: private kernel control pipe unavailable".into());
        }
        // The fourth Node/Bun stdio pipe is implemented as a Unix socket.
        // Reopening /proc/self/fd/3 returns ENXIO for sockets; adopt the
        // inherited fd directly. This is its sole reader/owner.
        // SAFETY: CLI accepts only the explicit inherited fd 3. The trusted
        // parent gives ownership of its child-side endpoint to this process.
        let file = unsafe { std::fs::File::from_raw_fd(fd as i32) };
        // Do not read unbounded input. The parent MUST close its write end
        // after sending exactly 64 ASCII hex chars and an optional newline.
        let mut content = String::new();
        file.take((SECRET_BYTES + 3) as u64)
            .read_to_string(&mut content)
            .map_err(|_| {
                "HZ_PRECONDITION_FAILED: invalid private kernel control pipe".to_string()
            })?;
        let value = content.strip_suffix('\n').unwrap_or(&content);
        validate_secret(value)?;
        Ok(value.to_string())
    }
}

/// Windows launch path: the controlling parent writes the same 256-bit secret to
/// a private file inside the kernel state dir and passes its path. The file is
/// read once and REMOVED before serving, so the credential does not outlive the
/// launch. This is weaker than fd 3 (a same-user process can read it in the
/// window before deletion) and is only used where fd inheritance is unavailable;
/// the honest boundary is recorded in docs/28 ruling 908.
pub fn read_from_file(path: &std::path::Path) -> Result<String, String> {
    let file = std::fs::File::open(path).map_err(|_| {
        "HZ_PRECONDITION_FAILED: private kernel control file unavailable".to_string()
    })?;
    let mut content = String::new();
    file.take((SECRET_BYTES + 3) as u64)
        .read_to_string(&mut content)
        .map_err(|_| "HZ_PRECONDITION_FAILED: invalid private kernel control file".to_string())?;
    // The file is a one-shot credential: delete it even when validation fails.
    let _ = std::fs::remove_file(path);
    let value = content.trim_end_matches(['\n', '\r']);
    validate_secret(value)?;
    Ok(value.to_string())
}

/// Stronger Windows launch path (H-29): the controlling parent owns a named pipe
/// and writes the same 256-bit secret to it right after the kernel connects.
/// Nothing touches disk; the name is random per launch and the parent writes only
/// to the first connection. A same-user process that raced the name could still
/// win, so this is a reduction toward fd 3, not equality (ruling 917).
#[cfg(windows)]
pub fn read_from_pipe(pipe_path: &str) -> Result<String, String> {
    let mut file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(pipe_path)
        .map_err(|_| {
            "HZ_PRECONDITION_FAILED: private kernel control pipe unavailable".to_string()
        })?;
    let mut content = String::new();
    file.take((SECRET_BYTES + 3) as u64)
        .read_to_string(&mut content)
        .map_err(|_| "HZ_PRECONDITION_FAILED: invalid private kernel control pipe".to_string())?;
    let value = content.trim_end_matches(['\n', '\r']);
    validate_secret(value)?;
    Ok(value.to_string())
}

/// Kernel-owned launch control channel (H-29, phase 2). The kernel creates the
/// named pipe, then verifies the CLIENT process id before accepting the secret.
/// A racing same-user process cannot pass the pid check even if it guesses the
/// pipe name. The default DACL (owner + system) is used; no ACL is widened.
#[cfg(windows)]
pub struct PipeControlServer {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
const CONTROL_PIPE_MODE: u32 = windows_sys::Win32::System::Pipes::PIPE_TYPE_BYTE
    | windows_sys::Win32::System::Pipes::PIPE_READMODE_BYTE
    | windows_sys::Win32::System::Pipes::PIPE_WAIT
    | windows_sys::Win32::System::Pipes::PIPE_REJECT_REMOTE_CLIENTS;

#[cfg(windows)]
const DEFAULT_PIPE_CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

#[cfg(windows)]
impl PipeControlServer {
    pub fn create(pipe_path: &str) -> Result<Self, String> {
        use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, PIPE_ACCESS_INBOUND,
        };
        use windows_sys::Win32::System::Pipes::CreateNamedPipeW;
        let wide: Vec<u16> = pipe_path.encode_utf16().chain(std::iter::once(0)).collect();
        let handle = unsafe {
            CreateNamedPipeW(
                wide.as_ptr(),
                PIPE_ACCESS_INBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
                CONTROL_PIPE_MODE,
                1,
                256,
                256,
                0,
                std::ptr::null(),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: could not create control pipe: {}",
                std::io::Error::last_os_error()
            ));
        }
        Ok(Self { handle })
    }

    /// Block up to `DEFAULT_PIPE_CONNECT_TIMEOUT` for one client to connect,
    /// prove its pid, then read the credential.
    pub fn accept_and_read(&self, expected_pid: u32) -> Result<String, String> {
        self.accept_and_read_with_timeout(expected_pid, DEFAULT_PIPE_CONNECT_TIMEOUT)
    }

    /// Bounded connect + read watchdog: prevents a crashed parent before
    /// connect (or stalled writer) from hanging the kernel forever.
    pub fn accept_and_read_with_timeout(
        &self,
        expected_pid: u32,
        timeout: std::time::Duration,
    ) -> Result<String, String> {
        use windows_sys::Win32::Foundation::{
            CloseHandle, GetLastError, ERROR_BROKEN_PIPE, ERROR_IO_PENDING, ERROR_NO_DATA,
            ERROR_PIPE_CONNECTED, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT,
        };
        use windows_sys::Win32::Storage::FileSystem::ReadFile;
        use windows_sys::Win32::System::Pipes::{ConnectNamedPipe, GetNamedPipeClientProcessId};
        use windows_sys::Win32::System::Threading::{
            CreateEventW, ResetEvent, WaitForSingleObject,
        };
        use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};

        struct EventGuard(HANDLE);
        impl Drop for EventGuard {
            fn drop(&mut self) {
                if !self.0.is_null() {
                    unsafe {
                        CloseHandle(self.0);
                    }
                }
            }
        }

        let event = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
        if event.is_null() {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: control pipe event creation failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        let _event_guard = EventGuard(event);
        let deadline = std::time::Instant::now() + timeout;

        let mut ov: OVERLAPPED = unsafe { std::mem::zeroed() };
        ov.hEvent = event;
        let mut client_closed_early = false;
        if unsafe { ConnectNamedPipe(self.handle, &mut ov) } == 0 {
            let err = unsafe { GetLastError() };
            if err == ERROR_IO_PENDING {
                let wait_ms = deadline
                    .saturating_duration_since(std::time::Instant::now())
                    .as_millis()
                    .min(u32::MAX as u128 - 1) as u32;
                let waited = unsafe { WaitForSingleObject(event, wait_ms) };
                if waited == WAIT_TIMEOUT {
                    let mut dummy: u32 = 0;
                    unsafe {
                        CancelIoEx(self.handle, &ov);
                        let _ = GetOverlappedResult(self.handle, &ov, &mut dummy, 1);
                    }
                    return Err(format!(
                        "HZ_PRECONDITION_FAILED: control pipe connect timed out after {}ms",
                        timeout.as_millis()
                    ));
                }
                if waited != WAIT_OBJECT_0 {
                    let mut dummy: u32 = 0;
                    unsafe {
                        CancelIoEx(self.handle, &ov);
                        let _ = GetOverlappedResult(self.handle, &ov, &mut dummy, 1);
                    }
                    return Err(format!(
                        "HZ_PRECONDITION_FAILED: control pipe connect wait failed: {}",
                        std::io::Error::last_os_error()
                    ));
                }
                let mut transferred: u32 = 0;
                if unsafe { GetOverlappedResult(self.handle, &ov, &mut transferred, 0) } == 0 {
                    let ov_err = unsafe { GetLastError() };
                    if ov_err == ERROR_NO_DATA {
                        client_closed_early = true;
                    } else if ov_err != ERROR_PIPE_CONNECTED {
                        return Err(format!(
                            "HZ_PRECONDITION_FAILED: control pipe connect failed: {}",
                            std::io::Error::from_raw_os_error(ov_err as i32)
                        ));
                    }
                }
            } else if err == ERROR_NO_DATA {
                // Parent already opened the pipe, wrote the secret into the
                // 256-byte pipe buffer, and closed its handle before
                // ConnectNamedPipe ran. Proceed to ReadFile on buffered bytes.
                client_closed_early = true;
            } else if err != ERROR_PIPE_CONNECTED {
                return Err(format!(
                    "HZ_PRECONDITION_FAILED: control pipe connect failed: {}",
                    std::io::Error::from_raw_os_error(err as i32)
                ));
            }
        }
        let mut client_pid: u32 = 0;
        if unsafe { GetNamedPipeClientProcessId(self.handle, &mut client_pid) } == 0 {
            return Err("HZ_PRECONDITION_FAILED: control pipe client pid unavailable".into());
        }
        if client_pid != expected_pid {
            return Err(format!(
                "HZ_PRECONDITION_FAILED: control pipe client pid {client_pid} is not the expected {expected_pid}"
            ));
        }
        let max_len = SECRET_BYTES + 3;
        let mut buf = Vec::with_capacity(max_len);
        let mut chunk = [0u8; SECRET_BYTES + 3];
        while buf.len() < max_len {
            let remaining = (max_len - buf.len()) as u32;
            let mut read: u32 = 0;
            unsafe {
                ResetEvent(event);
            }
            let mut read_ov: OVERLAPPED = unsafe { std::mem::zeroed() };
            read_ov.hEvent = event;
            let ok = unsafe {
                ReadFile(
                    self.handle,
                    chunk.as_mut_ptr(),
                    remaining,
                    &mut read,
                    &mut read_ov,
                )
            };
            if ok == 0 {
                let err = unsafe { GetLastError() };
                if err == ERROR_IO_PENDING {
                    let wait_ms = deadline
                        .saturating_duration_since(std::time::Instant::now())
                        .as_millis()
                        .min(u32::MAX as u128 - 1) as u32;
                    let waited = unsafe { WaitForSingleObject(event, wait_ms) };
                    if waited == WAIT_TIMEOUT {
                        let mut dummy: u32 = 0;
                        unsafe {
                            CancelIoEx(self.handle, &read_ov);
                            let _ = GetOverlappedResult(self.handle, &read_ov, &mut dummy, 1);
                        }
                        return Err(format!(
                            "HZ_PRECONDITION_FAILED: control pipe read timed out after {}ms",
                            timeout.as_millis()
                        ));
                    }
                    if waited != WAIT_OBJECT_0 {
                        let mut dummy: u32 = 0;
                        unsafe {
                            CancelIoEx(self.handle, &read_ov);
                            let _ = GetOverlappedResult(self.handle, &read_ov, &mut dummy, 1);
                        }
                        return Err(format!(
                            "HZ_PRECONDITION_FAILED: control pipe read wait failed: {}",
                            std::io::Error::last_os_error()
                        ));
                    }
                    if unsafe { GetOverlappedResult(self.handle, &read_ov, &mut read, 0) } == 0 {
                        let ov_err = unsafe { GetLastError() };
                        if ov_err == ERROR_BROKEN_PIPE
                            || (client_closed_early && ov_err == ERROR_NO_DATA)
                        {
                            break;
                        }
                        return Err(format!(
                            "HZ_PRECONDITION_FAILED: control pipe read failed: {}",
                            std::io::Error::from_raw_os_error(ov_err as i32)
                        ));
                    }
                } else if err == ERROR_BROKEN_PIPE || (client_closed_early && err == ERROR_NO_DATA) {
                    break;
                } else {
                    return Err(format!(
                        "HZ_PRECONDITION_FAILED: control pipe read failed: {}",
                        std::io::Error::from_raw_os_error(err as i32)
                    ));
                }
            }
            if read == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..read as usize]);
        }
        let text = String::from_utf8_lossy(&buf);
        let value = text.trim_end_matches(['\n', '\r']);
        validate_secret(value)?;
        Ok(value.to_string())
    }
}

#[cfg(windows)]
impl Drop for PipeControlServer {
    fn drop(&mut self) {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.handle);
        }
    }
}

#[cfg(all(test, windows))]
mod pipe_server_tests {
    use super::*;
    use std::io::Write;

    fn pipe_path(tag: &str) -> String {
        format!(
            r"\\.\pipe\hz-kctl-{}-{}-{}",
            std::process::id(),
            tag,
            uuid::Uuid::new_v4()
        )
    }

    #[test]
    fn kernel_owned_pipe_accepts_only_the_expected_client() {
        let path = pipe_path("ok");
        let server = PipeControlServer::create(&path).expect("create pipe");
        let secret = "a".repeat(SECRET_BYTES);
        let writer = std::thread::spawn({
            let path = path.clone();
            let secret = secret.clone();
            move || {
                let mut client = std::fs::OpenOptions::new()
                    .write(true)
                    .open(&path)
                    .expect("connect");
                client
                    .write_all(format!("{secret}\n").as_bytes())
                    .expect("write");
            }
        });
        let got = server
            .accept_and_read(std::process::id())
            .expect("read secret");
        assert_eq!(got, secret);
        writer.join().expect("client thread");
    }

    #[test]
    fn kernel_owned_pipe_handles_preconnected_client_and_chunked_writes() {
        let path = pipe_path("preconn-chunked");
        let server = PipeControlServer::create(&path).expect("create pipe");
        let secret = "b".repeat(SECRET_BYTES);
        // Connect BEFORE accept_and_read to exercise ERROR_PIPE_CONNECTED (535).
        let mut client = std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .expect("preconnect");
        let writer = std::thread::spawn({
            let secret = secret.clone();
            move || {
                client.write_all(&secret.as_bytes()[..32]).expect("chunk 1");
                client.flush().expect("flush 1");
                std::thread::sleep(std::time::Duration::from_millis(15));
                client.write_all(&secret.as_bytes()[32..]).expect("chunk 2");
                client.write_all(b"\n").expect("newline");
                client.flush().expect("flush 2");
            }
        });
        let got = server
            .accept_and_read(std::process::id())
            .expect("read preconnected chunked secret");
        assert_eq!(got, secret);
        writer.join().expect("client thread");
    }

    #[test]
    fn kernel_owned_pipe_refuses_a_foreign_client_pid() {
        let path = pipe_path("bad");
        let server = PipeControlServer::create(&path).expect("create pipe");
        let writer = std::thread::spawn({
            let path = path.clone();
            move || {
                let mut client = std::fs::OpenOptions::new()
                    .write(true)
                    .open(&path)
                    .expect("connect");
                let _ = client.write_all(format!("{}\n", "a".repeat(SECRET_BYTES)).as_bytes());
            }
        });
        let err = server
            .accept_and_read(0)
            .expect_err("foreign pid must be refused");
        assert!(err.contains("client pid"), "{err}");
        writer.join().expect("client thread");
    }

    #[test]
    fn kernel_owned_pipe_enforces_reject_remote_clients() {
        const PIPE_REJECT_REMOTE_CLIENTS_BIT: u32 = 0x0000_0008;
        assert_ne!(
            CONTROL_PIPE_MODE & PIPE_REJECT_REMOTE_CLIENTS_BIT,
            0,
            "CreateNamedPipeW must enforce PIPE_REJECT_REMOTE_CLIENTS"
        );
        let path = pipe_path("reject-remote");
        let _server = PipeControlServer::create(&path).expect("create pipe with reject remote");
    }

    #[test]
    fn kernel_owned_pipe_times_out_when_parent_never_connects() {
        let path = pipe_path("timeout");
        let server = PipeControlServer::create(&path).expect("create pipe");
        let err = server
            .accept_and_read_with_timeout(
                std::process::id(),
                std::time::Duration::from_millis(60),
            )
            .expect_err("missing client must time out instead of hanging forever");
        assert!(err.contains("timed out"), "{err}");
    }
}

fn validate_secret(value: &str) -> Result<(), String> {
    if value.len() != SECRET_BYTES
        || !value
            .bytes()
            .all(|ch| ch.is_ascii_digit() || (b'a'..=b'f').contains(&ch))
    {
        return Err("HZ_PRECONDITION_FAILED: invalid private kernel control credential".into());
    }
    Ok(())
}

/// Require the launcher-owned control credential in product-bound kernels
/// before minting or widening permissions. Unbound standalone kernels remain
/// legacy-compatible and explicitly do NOT provide authenticated approvals.
#[allow(dead_code)]
pub fn authorize_mint(bound: Option<&str>, supplied: Option<&str>) -> Result<(), String> {
    authorize_mint_for_transport(bound, supplied, false)
}

/// Like `authorize_mint`, but when `require_bound` is `true` (e.g. Unix domain
/// socket serve where any same-UID local peer can connect), refuses unbound
/// permission-minting RPCs (`guard.lease`, `guard.grant`, etc.) instead of
/// falling back to legacy single-parent stdio compatibility.
pub fn authorize_mint_for_transport(
    bound: Option<&str>,
    supplied: Option<&str>,
    require_bound: bool,
) -> Result<(), String> {
    let Some(expected) = bound else {
        if require_bound {
            return Err(
                "HZ_PRECONDITION_FAILED: unbound Unix socket kernel lacks private parent control channel; permission mint refused"
                    .into(),
            );
        }
        return Ok(());
    };
    let Some(candidate) = supplied else {
        return Err(
            "HZ_PRECONDITION_FAILED: kernel permission mint requires authenticated parent control"
                .into(),
        );
    };
    // A fixed-length byte comparison avoids a content-dependent early exit.
    if candidate.len() != SECRET_BYTES || expected.len() != SECRET_BYTES {
        return Err("HZ_PRECONDITION_FAILED: invalid authenticated parent control".into());
    }
    let mut difference = 0u8;
    for (a, b) in expected.bytes().zip(candidate.bytes()) {
        difference |= a ^ b;
    }
    if difference != 0 {
        return Err("HZ_PRECONDITION_FAILED: invalid authenticated parent control".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn control_mint_accepts_only_exact_private_token_in_bound_mode() {
        let secret = "a".repeat(64);
        assert!(authorize_mint(Some(&secret), Some(&secret)).is_ok());
        assert!(authorize_mint(Some(&secret), None).is_err());
        assert!(authorize_mint(Some(&secret), Some(&"b".repeat(64))).is_err());
        assert!(authorize_mint(Some(&secret), Some(&"a".repeat(63))).is_err());
        // Standalone legacy mode is not falsely represented as authenticated.
        assert!(authorize_mint(None, None).is_ok());
    }

    #[test]
    fn socket_transport_refuses_unbound_mint_without_control_secret() {
        let secret = "a".repeat(64);
        let err = authorize_mint_for_transport(None, None, true)
            .expect_err("unbound socket mint must be refused");
        assert!(err.contains("HZ_PRECONDITION_FAILED"), "{err}");
        assert!(authorize_mint_for_transport(Some(&secret), Some(&secret), true).is_ok());
        assert!(authorize_mint_for_transport(Some(&secret), None, true).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_closed_control_descriptor_returns_an_error_not_a_rust_io_safety_abort() {
        let error = read_from_fd(u32::MAX).unwrap_err();
        assert!(
            error.contains("private kernel control pipe unavailable"),
            "{error}"
        );
    }

    #[test]
    fn control_file_is_read_once_and_removed() {
        let path = std::env::temp_dir().join(format!(
            "hz-control-{}-{}.txt",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::write(&path, format!("{}\n", "a".repeat(64))).expect("write control file");
        let secret = read_from_file(&path).expect("read control file");
        assert_eq!(secret, "a".repeat(64));
        assert!(!path.exists(), "the one-shot credential must be removed");

        let bad = std::env::temp_dir().join(format!(
            "hz-control-bad-{}-{}.txt",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::write(&bad, "not-a-secret").expect("write bad control file");
        assert!(read_from_file(&bad).is_err());
        assert!(!bad.exists(), "a refused credential is still removed");
    }

    #[test]
    fn only_lowercase_256_bit_hex_is_accepted_at_boot() {
        assert!(validate_secret(&"f".repeat(64)).is_ok());
        assert!(validate_secret(&"F".repeat(64)).is_err());
        assert!(validate_secret("abcd").is_err());
        assert!(validate_secret(&"g".repeat(64)).is_err());
    }
}
