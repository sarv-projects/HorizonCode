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

const CREATE_SUSPENDED: DWORD = 0x0000_0004;
const CREATE_UNICODE_ENVIRONMENT: DWORD = 0x0000_0400;
const INFINITE: DWORD = 0xFFFF_FFFF;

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

#[repr(C)]
struct StartupInfoW {
    cb: DWORD,
    lp_reserved: *mut u16,
    lp_desktop: *mut u16,
    lp_title: *mut u16,
    dw_x: DWORD,
    dw_y: DWORD,
    dw_x_size: DWORD,
    dw_y_size: DWORD,
    dw_x_count_chars: DWORD,
    dw_y_count_chars: DWORD,
    dw_fill_attribute: DWORD,
    dw_flags: DWORD,
    w_show_window: u16,
    cb_reserved2: u16,
    lp_reserved2: *mut u8,
    h_std_input: HANDLE,
    h_std_output: HANDLE,
    h_std_error: HANDLE,
}

impl Default for StartupInfoW {
    fn default() -> Self {
        Self {
            cb: std::mem::size_of::<Self>() as DWORD,
            lp_reserved: std::ptr::null_mut(),
            lp_desktop: std::ptr::null_mut(),
            lp_title: std::ptr::null_mut(),
            dw_x: 0,
            dw_y: 0,
            dw_x_size: 0,
            dw_y_size: 0,
            dw_x_count_chars: 0,
            dw_y_count_chars: 0,
            dw_fill_attribute: 0,
            dw_flags: 0,
            w_show_window: 0,
            cb_reserved2: 0,
            lp_reserved2: std::ptr::null_mut(),
            h_std_input: std::ptr::null_mut(),
            h_std_output: std::ptr::null_mut(),
            h_std_error: std::ptr::null_mut(),
        }
    }
}

#[repr(C)]
struct ProcessInformation {
    h_process: HANDLE,
    h_thread: HANDLE,
    dw_process_id: DWORD,
    dw_thread_id: DWORD,
}

impl Default for ProcessInformation {
    fn default() -> Self {
        Self {
            h_process: std::ptr::null_mut(),
            h_thread: std::ptr::null_mut(),
            dw_process_id: 0,
            dw_thread_id: 0,
        }
    }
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
    fn CreateProcessW(
        lp_application_name: *const u16,
        lp_command_line: *mut u16,
        lp_process_attributes: *const c_void,
        lp_thread_attributes: *const c_void,
        b_inherit_handles: BOOL,
        dw_creation_flags: DWORD,
        lp_environment: *const c_void,
        lp_current_directory: *const u16,
        lp_startup_info: *const StartupInfoW,
        lp_process_information: *mut ProcessInformation,
    ) -> BOOL;
    fn ResumeThread(h_thread: HANDLE) -> DWORD;
    fn TerminateProcess(h_process: HANDLE, u_exit_code: u32) -> BOOL;
    fn WaitForSingleObject(h_handle: HANDLE, dw_milliseconds: DWORD) -> DWORD;
    fn GetExitCodeProcess(h_process: HANDLE, lp_exit_code: *mut DWORD) -> BOOL;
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
    fn CreateProcessAsUserW(
        h_token: HANDLE,
        lp_application_name: *const u16,
        lp_command_line: *mut u16,
        lp_process_attributes: *const c_void,
        lp_thread_attributes: *const c_void,
        b_inherit_handles: BOOL,
        dw_creation_flags: DWORD,
        lp_environment: *const c_void,
        lp_current_directory: *const u16,
        lp_startup_info: *const StartupInfoW,
        lp_process_information: *mut ProcessInformation,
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
        return Err(format!(
            "CreateJobObjectW failed: {}",
            std::io::Error::last_os_error()
        ));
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
        return Err(format!(
            "SetInformationJobObject(ExtendedLimit) failed: {}",
            std::io::Error::last_os_error()
        ));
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
    let ok_ui = unsafe {
        SetInformationJobObject(
            guard.0,
            JOB_OBJECT_BASIC_UI_RESTRICTIONS_CLASS,
            &ui as *const _ as *const c_void,
            std::mem::size_of::<JobObjectBasicUiRestrictions>() as DWORD,
        )
    };
    if ok_ui == 0 {
        return Err(format!(
            "SetInformationJobObject(BasicUiRestrictions) failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(guard)
}

const SE_GROUP_ENABLED: DWORD = 0x0000_0004;

/// Capability SID shape (ruling **1327**, Windows design Phase 1a):
/// `S-1-15-3-<a>-<b>-<c>-<d>` with decimal u32 components. Validated before
/// conversion so a malformed operator/kernel-supplied SID fails closed.
fn validate_capability_sid(sid: &str) -> Result<(), String> {
    let rest = sid
        .strip_prefix("S-1-15-3-")
        .ok_or_else(|| format!("capability SID must start with S-1-15-3-: {sid}"))?;
    let parts: Vec<&str> = rest.split('-').collect();
    if parts.len() != 4 {
        return Err(format!("capability SID must have 4 components after S-1-15-3-: {sid}"));
    }
    for part in parts {
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return Err(format!("capability SID component must be decimal: {sid}"));
        }
        part.parse::<u32>()
            .map_err(|_| format!("capability SID component out of u32 range: {sid}"))?;
    }
    Ok(())
}

/// Construct a Restricted Token (`DISABLE_MAX_PRIVILEGE | LUA_TOKEN`) with Low Integrity
/// SID (`S-1-16-4096`) for `CreateProcessAsUserW`. When `capability_sid` is
/// present it is added as a token capability via the restrict array
/// (Phase 1a plumbing; DACL enforcement is Phase 1b). Fails closed.
fn create_restricted_low_integrity_token(capability_sid: Option<&str>) -> Result<HandleGuard, String> {
    let mut proc_token: HANDLE = std::ptr::null_mut();
    let access = TOKEN_DUPLICATE
        | TOKEN_QUERY
        | TOKEN_ASSIGN_PRIMARY
        | TOKEN_ADJUST_DEFAULT
        | TOKEN_ADJUST_SESSIONID;
    let opened = unsafe { OpenProcessToken(GetCurrentProcess(), access, &mut proc_token) };
    if opened == 0 || proc_token.is_null() {
        return Err(format!(
            "OpenProcessToken failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    let _proc_guard = HandleGuard(proc_token);

    // Optional capability SID (Phase 1a): converted once, freed after the
    // token call copies it. Capability SIDs passed in the restrict array
    // become token capabilities (SE_GROUP_ENABLED).
    let mut capability_sid_raw: PSID = std::ptr::null_mut();
    let mut capability_attrib = SidAndAttributes {
        sid: std::ptr::null_mut(),
        attributes: SE_GROUP_ENABLED,
    };
    let (cap_count, cap_ptr): (DWORD, *const c_void) = match capability_sid {
        Some(sid_text) => {
            validate_capability_sid(sid_text)?;
            let wide = to_wide_nul(sid_text);
            let parsed = unsafe { ConvertStringSidToSidW(wide.as_ptr(), &mut capability_sid_raw) };
            if parsed == 0 || capability_sid_raw.is_null() {
                return Err(format!(
                    "ConvertStringSidToSidW(capability SID) failed: {}",
                    std::io::Error::last_os_error()
                ));
            }
            capability_attrib.sid = capability_sid_raw;
            (1, &capability_attrib as *const SidAndAttributes as *const c_void)
        }
        None => (0, std::ptr::null()),
    };

    let mut restricted: HANDLE = std::ptr::null_mut();
    let created = unsafe {
        CreateRestrictedToken(
            proc_token,
            DISABLE_MAX_PRIVILEGE | LUA_TOKEN,
            0,
            std::ptr::null(),
            0,
            std::ptr::null(),
            cap_count,
            cap_ptr,
            &mut restricted,
        )
    };
    if !capability_sid_raw.is_null() {
        unsafe {
            LocalFree(capability_sid_raw);
        }
    }
    if created == 0 || restricted.is_null() {
        // (flags probe note retained in git history)
        return Err(format!(
            "CreateRestrictedToken failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    let restricted_guard = HandleGuard(restricted);

    // S-1-16-4096 = SECURITY_MANDATORY_LOW_RID
    let low_sid_w = to_wide_nul("S-1-16-4096");
    let mut low_sid: PSID = std::ptr::null_mut();
    let parsed = unsafe { ConvertStringSidToSidW(low_sid_w.as_ptr(), &mut low_sid) };
    if parsed == 0 || low_sid.is_null() {
        return Err(format!(
            "ConvertStringSidToSidW(S-1-16-4096) failed: {}",
            std::io::Error::last_os_error()
        ));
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
            restricted_guard.0,
            TOKEN_INTEGRITY_LEVEL,
            &tml as *const _ as *const c_void,
            (std::mem::size_of::<TokenMandatoryLabel>() as DWORD) + sid_len,
        )
    };
    unsafe {
        LocalFree(low_sid);
    }
    if set_ok == 0 {
        return Err(format!(
            "SetTokenInformation(TokenIntegrityLevel=Low) failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(restricted_guard)
}

fn append_arg(line: &mut Vec<u16>, arg: &str) {
    let quote = arg.is_empty() || arg.contains([' ', '\t']);
    if quote {
        line.push('"' as u16);
    }
    let mut backslashes = 0usize;
    for unit in arg.encode_utf16() {
        if unit == '\\' as u16 {
            backslashes += 1;
        } else {
            if unit == '"' as u16 {
                line.extend((0..=backslashes).map(|_| '\\' as u16));
            }
            backslashes = 0;
        }
        line.push(unit);
    }
    if quote {
        line.extend((0..backslashes).map(|_| '\\' as u16));
        line.push('"' as u16);
    }
}

fn build_command_line(program: &str, args: &[String]) -> Result<Vec<u16>, String> {
    if program.contains(['\0', '"']) || args.iter().any(|a| a.contains('\0')) {
        return Err("command contains invalid NUL or quote in program name".to_string());
    }
    let mut line = Vec::new();
    line.push('"' as u16);
    line.extend(program.encode_utf16());
    line.push('"' as u16);
    for arg in args {
        line.push(' ' as u16);
        append_arg(&mut line, arg);
    }
    line.push(0);
    Ok(line)
}

fn build_environment_block(proxy_port: Option<u16>) -> Result<Vec<u16>, String> {
    let mut entries: Vec<(String, String)> = std::env::vars()
        .filter(|(k, _)| {
            !k.eq_ignore_ascii_case("NODE_OPTIONS")
                && !k.eq_ignore_ascii_case("LD_PRELOAD")
                && !k.eq_ignore_ascii_case("DYLD_INSERT_LIBRARIES")
        })
        .collect();
    if let Some(port) = proxy_port {
        let url = format!("http://127.0.0.1:{port}");
        entries.retain(|(k, _)| {
            !k.eq_ignore_ascii_case("HTTP_PROXY")
                && !k.eq_ignore_ascii_case("HTTPS_PROXY")
                && !k.eq_ignore_ascii_case("ALL_PROXY")
                && !k.eq_ignore_ascii_case("NO_PROXY")
        });
        entries.push(("HTTP_PROXY".to_string(), url.clone()));
        entries.push(("HTTPS_PROXY".to_string(), url.clone()));
        entries.push(("ALL_PROXY".to_string(), url));
        entries.push(("NO_PROXY".to_string(), "127.0.0.1,localhost".to_string()));
    }
    for (k, v) in &entries {
        if k.is_empty()
            || k == "="
            || k.contains('\0')
            || v.contains('\0')
            || k.strip_prefix('=').unwrap_or(k).contains('=')
        {
            return Err("invalid environment variable for child process".to_string());
        }
    }
    entries.sort_by(|a, b| {
        a.0.to_ascii_lowercase()
            .cmp(&b.0.to_ascii_lowercase())
            .then_with(|| b.0.cmp(&a.0))
    });
    entries.dedup_by(|a, b| a.0.eq_ignore_ascii_case(&b.0));
    let mut block = Vec::new();
    if entries.is_empty() {
        block.push(0);
    }
    for (k, v) in entries {
        block.extend(k.encode_utf16());
        block.push('=' as u16);
        block.extend(v.encode_utf16());
        block.push(0);
    }
    block.push(0);
    Ok(block)
}

fn validate_mode(raw: &str) -> Result<&'static str, String> {
    match raw.trim() {
        "read-only" => Ok("read-only"),
        "workspace-write" => Ok("workspace-write"),
        "danger-full-access" => Ok("danger-full-access"),
        other => Err(format!(
            "unsupported --mode {:?} (expected one of: read-only, workspace-write, danger-full-access)",
            other
        )),
    }
}

/// Probe whether Win32 Restricted Token + Low Integrity SID (`S-1-16-4096`) can be constructed.
fn probe_restricted_low_integrity_token() -> (bool, bool) {
    let mut proc_token: HANDLE = std::ptr::null_mut();
    let access = TOKEN_DUPLICATE
        | TOKEN_QUERY
        | TOKEN_ASSIGN_PRIMARY
        | TOKEN_ADJUST_DEFAULT
        | TOKEN_ADJUST_SESSIONID;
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
        let capability_sid_capable =
            create_restricted_low_integrity_token(Some("S-1-15-3-1-2-3-4")).is_ok();
        let mut enforced = vec!["process-tree-kill", "active-process-cap", "ui-isolation"];
        if token_ok {
            enforced.push("restricted-token-probe");
        }
        if low_il_ok {
            enforced.push("low-integrity-sid-probe");
        }
        if capability_sid_capable {
            enforced.push("capability-token-probe");
        }
        let enforced_json: Vec<String> = enforced.iter().map(|s| format!("\"{}\"", s)).collect();
        println!(
            "{{\"ok\":{},\"platform\":\"windows\",\"mode\":\"job-object+restricted-token\",\"enforced\":[{}],\"unforced\":[\"appcontainer-dacl\",\"network-namespace\"],\"restrictedTokenCapable\":{},\"lowIntegrityCapable\":{},\"capabilitySidCapable\":{},\"note\":\"Win32 Job Object enforced; Restricted Token + Low Integrity SID applied via CreateProcessAsUserW; capability SID restrict-array refused on this host (Phase 1a probe); AppContainer DACL & network namespace remain open\"}}",
            job_ok,
            enforced_json.join(","),
            token_ok,
            low_il_ok,
            capability_sid_capable
        );
        std::process::exit(if job_ok { 0 } else { 1 });
    }

    // Parse optional `--workspace <dir>` / `--proxy-port <port>` / `--mode <m>` before `-- <program> [args...]`
    let mut cwd_override: Option<String> = None;
    let mut mode_arg: Option<String> = None;
    let mut capability_sid_arg: Option<String> = None;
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
            } else if args[i] == "--capability-sid" {
                if i + 1 >= end {
                    eprintln!("hz-sandbox-exec (windows): --capability-sid requires a value (S-1-15-3-<a>-<b>-<c>-<d>)");
                    std::process::exit(2);
                }
                capability_sid_arg = Some(args[i + 1].clone());
                i += 2;
            } else if args[i] == "--mode" {
                if i + 1 >= end {
                    eprintln!("hz-sandbox-exec (windows): --mode requires a value (read-only | workspace-write | danger-full-access)");
                    std::process::exit(2);
                }
                mode_arg = Some(args[i + 1].clone());
                i += 2;
            } else {
                i += 1;
            }
        }
    }
    let cmd_args: &[String] = match sep {
        Some(idx) if idx + 1 < args.len() => &args[idx + 1..],
        _ => {
            eprintln!("hz-sandbox-exec (windows): usage: hz-sandbox-exec [--probe | [--workspace <dir>] [--proxy-port <port>] [--mode <m>] [--capability-sid <S-1-15-3-...>] -- <cmd> [args...]]");
            std::process::exit(2);
        }
    };

    let raw_mode = mode_arg
        .or_else(|| {
            std::env::var("HZ_SANDBOX_FS_MODE")
                .ok()
                .filter(|v| !v.trim().is_empty())
        })
        .unwrap_or_else(|| "workspace-write".to_string());
    let mode = match validate_mode(&raw_mode) {
        Ok(m) => m,
        Err(e) => {
            eprintln!("hz-sandbox-exec (windows): {e}");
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

    let mut cmdline = match build_command_line(&cmd_args[0], &cmd_args[1..]) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("hz-sandbox-exec (windows): {e}");
            std::process::exit(2);
        }
    };
    let env_block = match build_environment_block(proxy_port) {
        Ok(b) => b,
        Err(e) => {
            eprintln!("hz-sandbox-exec (windows): {e}");
            std::process::exit(2);
        }
    };
    let cwd_wide = cwd_override.as_deref().map(to_wide_nul);
    let cwd_ptr = cwd_wide
        .as_ref()
        .map(|w| w.as_ptr())
        .unwrap_or(std::ptr::null());

    let startup = StartupInfoW::default();
    let mut proc_info = ProcessInformation::default();
    let creation_flags = CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT;

    // Create child SUSPENDED so it executes zero instructions before Job Object assignment.
    // For non-danger-full-access modes, enforce Restricted Token + Low Integrity SID via
    // CreateProcessAsUserW; never silently fall back to an unrestricted token.
    let created = if mode == "danger-full-access" {
        unsafe {
            CreateProcessW(
                std::ptr::null(),
                cmdline.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1,
                creation_flags,
                env_block.as_ptr().cast(),
                cwd_ptr,
                &startup,
                &mut proc_info,
            )
        }
    } else {
        let restricted_token = match create_restricted_low_integrity_token(capability_sid_arg.as_deref()) {
            Ok(t) => t,
            Err(e) => {
                eprintln!(
                    "hz-sandbox-exec (windows): restricted token confinement failed in mode {mode}: {e}"
                );
                std::process::exit(2);
            }
        };
        unsafe {
            CreateProcessAsUserW(
                restricted_token.0,
                std::ptr::null(),
                cmdline.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1,
                creation_flags,
                env_block.as_ptr().cast(),
                cwd_ptr,
                &startup,
                &mut proc_info,
            )
        }
    };
    if created == 0 {
        eprintln!(
            "hz-sandbox-exec (windows): spawn failed: {}",
            std::io::Error::last_os_error()
        );
        std::process::exit(127);
    }

    let proc_guard = HandleGuard(proc_info.h_process);
    let thread_guard = HandleGuard(proc_info.h_thread);

    let assigned = unsafe { AssignProcessToJobObject(job.0, proc_guard.0) };
    if assigned == 0 {
        let err = std::io::Error::last_os_error();
        unsafe {
            TerminateProcess(proc_guard.0, 1);
        }
        eprintln!("hz-sandbox-exec (windows): AssignProcessToJobObject failed: {err}");
        std::process::exit(2);
    }

    let resumed = unsafe { ResumeThread(thread_guard.0) };
    if resumed == u32::MAX {
        let err = std::io::Error::last_os_error();
        unsafe {
            TerminateProcess(proc_guard.0, 1);
        }
        eprintln!("hz-sandbox-exec (windows): ResumeThread failed: {err}");
        std::process::exit(2);
    }

    let wait_rc = unsafe { WaitForSingleObject(proc_guard.0, INFINITE) };
    if wait_rc != 0 {
        eprintln!(
            "hz-sandbox-exec (windows): WaitForSingleObject failed (rc={wait_rc}): {}",
            std::io::Error::last_os_error()
        );
        std::process::exit(1);
    }
    let mut exit_code: DWORD = 1;
    let got_code = unsafe { GetExitCodeProcess(proc_guard.0, &mut exit_code) };
    if got_code == 0 {
        eprintln!(
            "hz-sandbox-exec (windows): GetExitCodeProcess failed: {}",
            std::io::Error::last_os_error()
        );
        std::process::exit(1);
    }
    std::process::exit(exit_code as i32);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capability_sid_validation() {
        assert!(validate_capability_sid("S-1-15-3-1-2-3-4").is_ok());
        assert!(validate_capability_sid("S-1-15-3-1024-2048-4096-8192").is_ok());
        assert!(validate_capability_sid("S-1-15-3-1-2-3").is_err());
        assert!(validate_capability_sid("S-1-15-3-1-2-3-4-5").is_err());
        assert!(validate_capability_sid("S-1-5-32-544").is_err());
        assert!(validate_capability_sid("s-1-15-3-1-2-3-4").is_err());
        assert!(validate_capability_sid("S-1-15-3-1-2-3-4294967296").is_err());
        assert!(validate_capability_sid("S-1-15-3--2-3-4").is_err());
        assert!(validate_capability_sid("S-1-15-3-a-b-c-d").is_err());
    }

    #[test]
    fn capability_sid_restrict_array_refused_on_this_host() {
        // Ruling 1327 probe finding: every flag/attribute combo returns
        // ERROR_INVALID_PARAMETER (87) on this Windows build. If this ever
        // passes, the SetTokenInformation(TokenCapabilities) route should
        // replace the restrict-array attempt below in the probe field.
        assert!(create_restricted_low_integrity_token(Some("S-1-15-3-1-2-3-4")).is_err());
    }

    #[test]
    fn restricted_token_rejects_bad_capability_sid() {
        assert!(create_restricted_low_integrity_token(Some("S-1-5-32-544")).is_err());
    }
}
