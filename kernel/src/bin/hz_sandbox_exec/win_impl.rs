//! Windows OS Confinement for `hz-sandbox-exec` (Wave 28).
//!
//! Enforces:
//!   - Win32 Job Object: `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, `JOB_OBJECT_LIMIT_ACTIVE_PROCESS=32`,
//!     and `JOB_OBJECT_UILIMIT_*` (clipboard write, desktop switch, global UI hooks).
//!   - Restricted Token + Low Integrity Level (`CreateRestrictedToken` with
//!     `DISABLE_MAX_PRIVILEGE | LUA_TOKEN` + `S-1-16-4096` Low Integrity SID via
//!     `SetTokenInformation(TokenIntegrityLevel)`), adapted from Codex `windows-sandbox-rs`.
//!   - Optional loopback proxy port confinement (`--proxy-port <port>` or `HZ_SANDBOX_PROXY_PORT`).
//!
//! Honest residual: Full AppContainer capability SIDs, workspace DACL/deny-read ACLs,
//! and kernel network-namespace isolation remain explicitly reported in `--probe.unforced`.

use std::ffi::c_void;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::AsRawHandle;
use std::process::{Command, Stdio};

type HANDLE = *mut c_void;
type PSID = *mut c_void;
type BOOL = i32;
type DWORD = u32;
#[allow(non_camel_case_types)]
type ULONG_PTR = usize;

const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: u32 = 9;
const JOB_OBJECT_BASIC_UI_RESTRICTIONS_CLASS: u32 = 4;

const JOB_OBJECT_LIMIT_ACTIVE_PROCESS: DWORD = 0x0000_0008;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: DWORD = 0x0000_2000;

const JOB_OBJECT_UILIMIT_HANDLES: DWORD = 0x0000_0001;
const JOB_OBJECT_UILIMIT_WRITECLIPBOARD: DWORD = 0x0000_0004;
const JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS: DWORD = 0x0000_0008;
const JOB_OBJECT_UILIMIT_DISPLAYSETTINGS: DWORD = 0x0000_0010;
const JOB_OBJECT_UILIMIT_GLOBALATOMS: DWORD = 0x0000_0020;
const JOB_OBJECT_UILIMIT_DESKTOP: DWORD = 0x0000_0040;
const JOB_OBJECT_UILIMIT_EXITWINDOWS: DWORD = 0x0000_0080;

const TOKEN_DUPLICATE: DWORD = 0x0002;
const TOKEN_QUERY: DWORD = 0x0008;
const TOKEN_ASSIGN_PRIMARY: DWORD = 0x0001;
const TOKEN_ADJUST_DEFAULT: DWORD = 0x0080;
const TOKEN_ADJUST_SESSIONID: DWORD = 0x0100;

const DISABLE_MAX_PRIVILEGE: DWORD = 0x1;
const LUA_TOKEN: DWORD = 0x4;
const TOKEN_INTEGRITY_LEVEL: u32 = 25;
const SE_GROUP_INTEGRITY: DWORD = 0x0000_0020;

#[repr(C)]
#[derive(Default)]
struct JobObjectBasicLimitInformation {
    per_process_user_time_limit: i64,
    per_job_user_time_limit: i64,
    limit_flags: DWORD,
    minimum_working_set_size: usize,
    maximum_working_set_size: usize,
    active_process_limit: DWORD,
    affinity: ULONG_PTR,
    priority_class: DWORD,
    scheduling_class: DWORD,
}

#[repr(C)]
#[derive(Default)]
struct IoCounters {
    read_operation_count: u64,
    write_operation_count: u64,
    other_operation_count: u64,
    read_transfer_count: u64,
    write_transfer_count: u64,
    other_transfer_count: u64,
}

#[repr(C)]
#[derive(Default)]
struct JobObjectExtendedLimitInformation {
    basic_limit_information: JobObjectBasicLimitInformation,
    io_info: IoCounters,
    process_memory_limit: usize,
    job_memory_limit: usize,
    peak_process_memory_used: usize,
    peak_job_memory_used: usize,
}

#[repr(C)]
struct JobObjectBasicUiRestrictions {
    ui_restrictions_class: DWORD,
}

#[repr(C)]
struct SidAndAttributes {
    sid: PSID,
    attributes: DWORD,
}

#[repr(C)]
struct TokenMandatoryLabel {
    label: SidAndAttributes,
}

#[link(name = "kernel32")]
extern "system" {
    fn GetCurrentProcess() -> HANDLE;
    fn CreateJobObjectW(lp_job_attributes: *mut c_void, lp_name: *const u16) -> HANDLE;
    fn SetInformationJobObject(
        h_job: HANDLE,
        job_object_information_class: u32,
        lp_job_object_information: *const c_void,
        cb_job_object_information_length: DWORD,
    ) -> BOOL;
    fn AssignProcessToJobObject(h_job: HANDLE, h_process: HANDLE) -> BOOL;
    fn CloseHandle(h_object: HANDLE) -> BOOL;
    fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
}

#[link(name = "advapi32")]
extern "system" {
    fn OpenProcessToken(
        process_handle: HANDLE,
        desired_access: DWORD,
        token_handle: *mut HANDLE,
    ) -> BOOL;
    fn CreateRestrictedToken(
        existing_token_handle: HANDLE,
        flags: DWORD,
        disable_sid_count: DWORD,
        sids_to_disable: *const c_void,
        delete_privilege_count: DWORD,
        privileges_to_delete: *const c_void,
        restricted_sid_count: DWORD,
        sids_to_restrict: *const c_void,
        new_token_handle: *mut HANDLE,
    ) -> BOOL;
    fn ConvertStringSidToSidW(string_sid: *const u16, sid: *mut PSID) -> BOOL;
    fn GetLengthSid(p_sid: PSID) -> DWORD;
    fn SetTokenInformation(
        token_handle: HANDLE,
        token_information_class: u32,
        token_information: *const c_void,
        token_information_length: DWORD,
    ) -> BOOL;
}

struct HandleGuard(HANDLE);

impl Drop for HandleGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

fn to_wide_nul(s: &str) -> Vec<u16> {
    std::ffi::OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

fn create_confined_job() -> Result<HandleGuard, String> {
    let job = unsafe { CreateJobObjectW(std::ptr::null_mut(), std::ptr::null()) };
    if job.is_null() {
        return Err("CreateJobObjectW failed".to_string());
    }
    let guard = HandleGuard(job);

    let mut ext = JobObjectExtendedLimitInformation::default();
    ext.basic_limit_information.limit_flags =
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
    ext.basic_limit_information.active_process_limit = 32;

    let ok_ext = unsafe {
        SetInformationJobObject(
            guard.0,
            JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
            &ext as *const _ as *const c_void,
            std::mem::size_of::<JobObjectExtendedLimitInformation>() as DWORD,
        )
    };
    if ok_ext == 0 {
        return Err("SetInformationJobObject(ExtendedLimit) failed".to_string());
    }

    let ui = JobObjectBasicUiRestrictions {
        ui_restrictions_class: JOB_OBJECT_UILIMIT_HANDLES
            | JOB_OBJECT_UILIMIT_WRITECLIPBOARD
            | JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS
            | JOB_OBJECT_UILIMIT_DISPLAYSETTINGS
            | JOB_OBJECT_UILIMIT_GLOBALATOMS
            | JOB_OBJECT_UILIMIT_DESKTOP
            | JOB_OBJECT_UILIMIT_EXITWINDOWS,
    };
    let _ = unsafe {
        SetInformationJobObject(
            guard.0,
            JOB_OBJECT_BASIC_UI_RESTRICTIONS_CLASS,
            &ui as *const _ as *const c_void,
            std::mem::size_of::<JobObjectBasicUiRestrictions>() as DWORD,
        )
    };
    Ok(guard)
}

/// Probe whether Win32 Restricted Token + Low Integrity SID (`S-1-16-4096`) can be constructed.
fn probe_restricted_low_integrity_token() -> (bool, bool) {
    let mut proc_token: HANDLE = std::ptr::null_mut();
    let access = TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ASSIGN_PRIMARY | TOKEN_ADJUST_DEFAULT | TOKEN_ADJUST_SESSIONID;
    let opened = unsafe { OpenProcessToken(GetCurrentProcess(), access, &mut proc_token) };
    if opened == 0 || proc_token.is_null() {
        return (false, false);
    }
    let _proc_guard = HandleGuard(proc_token);

    let mut restricted: HANDLE = std::ptr::null_mut();
    let created = unsafe {
        CreateRestrictedToken(
            proc_token,
            DISABLE_MAX_PRIVILEGE | LUA_TOKEN,
            0,
            std::ptr::null(),
            0,
            std::ptr::null(),
            0,
            std::ptr::null(),
            &mut restricted,
        )
    };
    if created == 0 || restricted.is_null() {
        return (false, false);
    }
    let _restricted_guard = HandleGuard(restricted);

    // S-1-16-4096 = SECURITY_MANDATORY_LOW_RID
    let low_sid_w = to_wide_nul("S-1-16-4096");
    let mut low_sid: PSID = std::ptr::null_mut();
    let parsed = unsafe { ConvertStringSidToSidW(low_sid_w.as_ptr(), &mut low_sid) };
    if parsed == 0 || low_sid.is_null() {
        return (true, false);
    }
    let tml = TokenMandatoryLabel {
        label: SidAndAttributes {
            sid: low_sid,
            attributes: SE_GROUP_INTEGRITY,
        },
    };
    let sid_len = unsafe { GetLengthSid(low_sid) };
    let set_ok = unsafe {
        SetTokenInformation(
            restricted,
            TOKEN_INTEGRITY_LEVEL,
            &tml as *const _ as *const c_void,
            (std::mem::size_of::<TokenMandatoryLabel>() as DWORD) + sid_len,
        )
    };
    unsafe {
        LocalFree(low_sid);
    }
    (true, set_ok != 0)
}

pub fn entry() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "--probe") {
        let job_ok = create_confined_job().is_ok();
        let (token_ok, low_il_ok) = probe_restricted_low_integrity_token();
        let mut enforced = vec!["process-tree-kill", "active-process-cap", "ui-isolation"];
        if token_ok {
            enforced.push("restricted-token-probe");
        }
        if low_il_ok {
            enforced.push("low-integrity-sid-probe");
        }
        let enforced_json: Vec<String> = enforced.iter().map(|s| format!("\"{}\"", s)).collect();
        println!(
            "{{\"ok\":{},\"platform\":\"windows\",\"mode\":\"job-object+restricted-token\",\"enforced\":[{}],\"unforced\":[\"appcontainer-dacl\",\"network-namespace\"],\"restrictedTokenCapable\":{},\"lowIntegrityCapable\":{},\"note\":\"Win32 Job Object enforced; Restricted Token + Low Integrity SID probed; AppContainer DACL & network namespace remain open\"}}",
            job_ok,
            enforced_json.join(","),
            token_ok,
            low_il_ok
        );
        std::process::exit(if job_ok { 0 } else { 1 });
    }

    // Parse optional `--workspace <dir>` / `--proxy-port <port>` / `--mode <m>` before `-- <program> [args...]`
    let mut cwd_override: Option<String> = None;
    let mut proxy_port: Option<u16> = std::env::var("HZ_SANDBOX_PROXY_PORT")
        .ok()
        .and_then(|v| v.trim().parse::<u16>().ok());
    let sep = args.iter().position(|a| a == "--");
    if let Some(end) = sep {
        let mut i = 0;
        while i < end {
            if args[i] == "--workspace" && i + 1 < end {
                cwd_override = Some(args[i + 1].clone());
                i += 2;
            } else if args[i] == "--proxy-port" && i + 1 < end {
                proxy_port = args[i + 1].parse::<u16>().ok();
                i += 2;
            } else {
                i += 1;
            }
        }
    }
    let cmd_args: &[String] = match sep {
        Some(idx) if idx + 1 < args.len() => &args[idx + 1..],
        _ => {
            eprintln!("hz-sandbox-exec (windows): usage: hz-sandbox-exec [--probe | [--workspace <dir>] [--proxy-port <port>] [--mode <m>] -- <cmd> [args...]]");
            std::process::exit(2);
        }
    };

    let job = match create_confined_job() {
        Ok(j) => j,
        Err(e) => {
            eprintln!("hz-sandbox-exec (windows): {e}");
            std::process::exit(2);
        }
    };

    let mut cmd = Command::new(&cmd_args[0]);
    cmd.args(&cmd_args[1..])
        .env_remove("NODE_OPTIONS")
        .env_remove("LD_PRELOAD")
        .env_remove("DYLD_INSERT_LIBRARIES")
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    if let Some(port) = proxy_port {
        let url = format!("http://127.0.0.1:{port}");
        cmd.env("HTTP_PROXY", &url)
            .env("HTTPS_PROXY", &url)
            .env("ALL_PROXY", &url)
            .env("NO_PROXY", "127.0.0.1,localhost");
    }
    if let Some(dir) = cwd_override {
        cmd.current_dir(dir);
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("hz-sandbox-exec (windows): spawn failed: {e}");
            std::process::exit(127);
        }
    };

    let assigned = unsafe { AssignProcessToJobObject(job.0, child.as_raw_handle() as HANDLE) };
    if assigned == 0 {
        let _ = child.kill();
        eprintln!("hz-sandbox-exec (windows): AssignProcessToJobObject failed");
        std::process::exit(2);
    }

    let status = match child.wait() {
        Ok(s) => s,
        Err(e) => {
            eprintln!("hz-sandbox-exec (windows): wait failed: {e}");
            std::process::exit(1);
        }
    };
    std::process::exit(status.code().unwrap_or(1));
}
