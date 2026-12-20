//! Windows OS Confinement for `hz-sandbox-exec` (Wave 28).
//!
//! Enforces:
//!   - Win32 Job Object: `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, `JOB_OBJECT_LIMIT_ACTIVE_PROCESS=32`,
//!     and `JOB_OBJECT_UILIMIT_*` (clipboard write, desktop switch, global UI hooks).
//!   - Restricted Token + Low Integrity Level (`CreateRestrictedToken` with
//!     `DISABLE_MAX_PRIVILEGE | LUA_TOKEN` + `S-1-16-4096` Low Integrity SID via
//!     `SetTokenInformation(TokenIntegrityLevel)`), per HorizonCode `windows-sandbox-rs`.
//!   - Optional loopback proxy port confinement (`--proxy-port <port>` or `HZ_SANDBOX_PROXY_PORT`).
//!
//! Honest residual: Full AppContainer capability SIDs, workspace DACL/deny-read ACLs,
//! and kernel network-namespace isolation remain explicitly reported in `--probe.unforced`.

use std::ffi::c_void;
use std::os::windows::ffi::OsStrExt;

#[allow(clippy::upper_case_acronyms)]
type HANDLE = *mut c_void;
#[allow(clippy::upper_case_acronyms)]
type PSID = *mut c_void;
#[allow(clippy::upper_case_acronyms)]
type BOOL = i32;
#[allow(clippy::upper_case_acronyms)]
type DWORD = u32;
#[allow(non_camel_case_types)]
type ULONG_PTR = usize;

const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: u32 = 9;
const JOB_OBJECT_BASIC_UI_RESTRICTIONS_CLASS: u32 = 4;

const JOB_OBJECT_LIMIT_ACTIVE_PROCESS: DWORD = 0x0000_0008;
const JOB_OBJECT_LIMIT_JOB_MEMORY: DWORD = 0x0000_0200;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: DWORD = 0x0000_2000;
const DEFAULT_JOB_MEMORY_MB: usize = 4096;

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
const WRITE_RESTRICTED: DWORD = 0x8;
const TOKEN_ADJUST_PRIVILEGES: DWORD = 0x0020;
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
    fn GetTokenInformation(
        token_handle: HANDLE,
        token_information_class: u32,
        token_information: *mut c_void,
        token_information_length: DWORD,
        return_length: *mut DWORD,
    ) -> BOOL;
    fn CreateWellKnownSid(
        sid_type: DWORD,
        domain_sid: PSID,
        sid: PSID,
        sid_length: *mut DWORD,
    ) -> BOOL;
    fn CopySid(destination_sid_length: DWORD, destination: PSID, source: PSID) -> BOOL;
    fn IsValidSid(sid: PSID) -> BOOL;
}

#[repr(C)]
#[derive(Default)]
struct Luid {
    low_part: DWORD,
    high_part: i32,
}

#[repr(C)]
struct LuidAndAttributes {
    luid: Luid,
    attributes: DWORD,
}

#[repr(C)]
struct TokenPrivileges {
    privilege_count: DWORD,
    privileges: [LuidAndAttributes; 1],
}

const SE_FILE_OBJECT: u32 = 1;
const DACL_SECURITY_INFORMATION: u32 = 0x0000_0004;
const GRANT_ACCESS_MODE: u32 = 1;
const DENY_ACCESS_MODE: u32 = 3;
const CONTAINER_INHERIT_ACE: u32 = 0x0000_0002;
const OBJECT_INHERIT_ACE: u32 = 0x0000_0001;
const INHERIT_ONLY_ACE_FLAG: u8 = 0x08;
const ACCESS_DENIED_ACE_TYPE: u8 = 1;
const GENERIC_READ_MASK: DWORD = 0x8000_0000;
const GENERIC_WRITE_MASK: DWORD = 0x4000_0000;
const FILE_GENERIC_READ_MASK: DWORD = 0x0012_0089;
const FILE_GENERIC_WRITE_MASK: DWORD = 0x0012_0116;
const FILE_WRITE_DATA_MASK: DWORD = 0x0000_0001;
const FILE_APPEND_DATA_MASK: DWORD = 0x0000_0002;
const FILE_WRITE_EA_MASK: DWORD = 0x0000_0010;
const FILE_WRITE_ATTRIBUTES_MASK: DWORD = 0x0000_0080;
const DELETE_MASK: DWORD = 0x0001_0000;
const FILE_DELETE_CHILD_MASK: DWORD = 0x0000_0040;
/// Write-only deny mask for read-only workspace subtrees (`.git/hooks`,
/// `.git/config`, `.github/workflows`, `.hz`, `.mcp.json`, `.vscode`) so
/// sandboxed children can still read config/git metadata while writes/deletes
/// fail closed at the NTFS DACL layer.
const DENY_WRITE_ACE_MASK: DWORD = FILE_GENERIC_WRITE_MASK
    | FILE_WRITE_DATA_MASK
    | FILE_APPEND_DATA_MASK
    | FILE_WRITE_EA_MASK
    | FILE_WRITE_ATTRIBUTES_MASK
    | GENERIC_WRITE_MASK
    | DELETE_MASK
    | FILE_DELETE_CHILD_MASK;

/// Read+write deny mask for a capability SID (HorizonCode DenyAceKind masks,
/// combined): FILE_GENERIC_READ|GENERIC_READ | write set.
const DENY_ACE_MASK: DWORD = FILE_GENERIC_READ_MASK
    | GENERIC_READ_MASK
    | DENY_WRITE_ACE_MASK;

/// Mandatory read-only workspace subtrees (Codex `windows-sandbox-rs` +
/// Linux `unix_impl.rs` parity).
const MANDATORY_WORKSPACE_RO_SUBTREES: &[&str] = &[
    ".git/hooks",
    ".git/config",
    ".github/workflows",
    ".hz",
    ".mcp.json",
    ".vscode",
];

fn mandatory_workspace_ro_paths(workspace: &std::path::Path) -> Vec<std::path::PathBuf> {
    MANDATORY_WORKSPACE_RO_SUBTREES
        .iter()
        .map(|rel| workspace.join(rel.replace('/', "\\")))
        .filter(|p| p.exists())
        .collect()
}

#[repr(C)]
struct TrusteeW {
    multiple_trustee: *mut c_void,
    multiple_trustee_operation: u32,
    trustee_form: u32,
    trustee_type: u32,
    name: *mut u16,
}

#[repr(C)]
#[derive(Default)]
struct ExplicitAccessW {
    access_permissions: DWORD,
    access_mode: DWORD,
    inheritance: DWORD,
    trustee: TrusteeW,
}

impl Default for TrusteeW {
    fn default() -> Self {
        Self {
            multiple_trustee: std::ptr::null_mut(),
            multiple_trustee_operation: 0,
            trustee_form: 0, // TRUSTEE_IS_SID
            trustee_type: 0, // TRUSTEE_IS_UNKNOWN
            name: std::ptr::null_mut(),
        }
    }
}

#[repr(C)]
struct Acl {
    revision: u8,
    sbz1: u8,
    size: u16,
    ace_count: u16,
    sbz2: u16,
}

#[link(name = "advapi32")]
extern "system" {
    fn GetNamedSecurityInfoW(
        object_name: *const u16,
        object_type: u32,
        security_info: u32,
        owner: *mut c_void,
        group: *mut c_void,
        dacl: *mut *mut Acl,
        sacl: *mut *mut c_void,
        security_descriptor: *mut *mut c_void,
    ) -> DWORD;
    fn SetNamedSecurityInfoW(
        object_name: *mut u16,
        object_type: u32,
        security_info: u32,
        owner: *mut c_void,
        group: *mut c_void,
        dacl: *mut Acl,
        sacl: *mut c_void,
    ) -> DWORD;
    fn SetEntriesInAclW(
        entry_count: DWORD,
        entries: *const ExplicitAccessW,
        old_acl: *mut Acl,
        new_acl: *mut *mut Acl,
    ) -> DWORD;
    fn GetAce(acl: *const Acl, index: DWORD, ace: *mut *mut c_void) -> DWORD;
    fn EqualSid(sid1: PSID, sid2: PSID) -> BOOL;
}

/// Fetch the DACL for `path`; caller frees the descriptor with LocalFree
/// (the DACL pointer is owned by it). Returns (descriptor, dacl).
fn fetch_named_dacl(path: &std::path::Path) -> Result<(*mut c_void, *mut Acl), String> {
    let wide = to_wide_nul(&path.to_string_lossy());
    let mut sd: *mut c_void = std::ptr::null_mut();
    let mut dacl: *mut Acl = std::ptr::null_mut();
    let code = unsafe {
        GetNamedSecurityInfoW(
            wide.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut dacl,
            std::ptr::null_mut(),
            &mut sd,
        )
    };
    if code != 0 {
        if !sd.is_null() {
            unsafe { LocalFree(sd) };
        }
        return Err(format!("GetNamedSecurityInfoW failed for {}: {}", path.display(), code));
    }
    Ok((sd, dacl))
}

fn convert_sid_text(sid_text: &str) -> Result<PSID, String> {
    validate_capability_sid(sid_text)?;
    let wide = to_wide_nul(sid_text);
    let mut raw: PSID = std::ptr::null_mut();
    let parsed = unsafe { ConvertStringSidToSidW(wide.as_ptr(), &mut raw) };
    if parsed == 0 || raw.is_null() {
        return Err(format!("ConvertStringSidToSidW failed: {}", std::io::Error::last_os_error()));
    }
    Ok(raw)
}

/// Apply (idempotent SET-style replace via DENY_ACCESS mode) a deny ACE
/// for `sid_text` on `path`, inheriting to children (ruling 1341,
/// Phase 1b; HorizonCode acl.rs add_deny_ace shape). Fails closed.
fn apply_deny_ace_for_sid(path: &std::path::Path, sid_text: &str) -> Result<(), String> {
    let psid = convert_sid_text(sid_text)?;
    let result = apply_explicit_ace(path, psid, DENY_ACCESS_MODE, DENY_ACE_MASK);
    unsafe { LocalFree(psid) };
    result
}

/// Apply a write-only DENY ACE for `sid_text` on `path` so reads continue to
/// work while modifications/deletions are blocked at the DACL layer.
fn apply_deny_write_ace_for_sid(path: &std::path::Path, sid_text: &str) -> Result<(), String> {
    let psid = convert_sid_text(sid_text)?;
    let result = apply_explicit_ace(path, psid, DENY_ACCESS_MODE, DENY_WRITE_ACE_MASK);
    unsafe { LocalFree(psid) };
    result
}

/// Grant write-capable ACE for `sid_text` on `path` (HorizonCode
/// ensure_allow_write_aces shape). Required under WRITE_RESTRICTED:
/// writes pass only when the object grants a restricting SID.
fn apply_allow_ace_for_sid(path: &std::path::Path, sid_text: &str) -> Result<(), String> {
    let psid = convert_sid_text(sid_text)?;
    const ALLOW_MASK: DWORD = FILE_GENERIC_READ_MASK
        | FILE_GENERIC_WRITE_MASK
        | 0x0012_00A0 // FILE_GENERIC_EXECUTE
        | DELETE_MASK
        | GENERIC_READ_MASK
        | GENERIC_WRITE_MASK
        | 0x2000_0000; // GENERIC_EXECUTE
    let result = apply_explicit_ace(path, psid, GRANT_ACCESS_MODE, ALLOW_MASK);
    unsafe { LocalFree(psid) };
    result
}
/// Revoke ACEs for `sid_text` on `path` by rebuilding the DACL without
/// them. SetEntriesInAcl REVOKE_ACCESS matching proved unreliable on
/// this host (merge succeeds, nothing removed — ruling 1341 probe);
/// copying surviving ACEs verbatim is deterministic.
fn revoke_ace_for_sid(path: &std::path::Path, sid_text: &str) -> Result<(), String> {
    let psid = convert_sid_text(sid_text)?;
    let result = revoke_ace_for_raw_sid(path, psid);
    unsafe { LocalFree(psid) };
    result
}

fn revoke_ace_for_raw_sid(path: &std::path::Path, psid: PSID) -> Result<(), String> {
    let (sd, dacl) = fetch_named_dacl(path)?;
    if dacl.is_null() {
        if !sd.is_null() { unsafe { LocalFree(sd) }; }
        return Ok(()); // null DACL: nothing to revoke (Codex shape)
    }
    let count = unsafe { (*dacl).ace_count } as DWORD;
    // Rebuild manually: 8-byte ACL header + verbatim surviving ACEs.
    // (CreateAcl has no import lib in this link set.)
    let mut bytes: Vec<u8> = vec![0u8; 8];
    let mut kept: u16 = 0;
    for index in 0..count {
        let mut ace: *mut c_void = std::ptr::null_mut();
        if unsafe { GetAce(dacl, index, &mut ace) } == 0 || ace.is_null() { continue; }
        let base = ace as *const u8;
        let ace_type = unsafe { *base };
        let ace_size = unsafe { std::ptr::read_unaligned(base.add(2).cast::<u16>()) } as usize;
        // Revoke removes DENY ACEs only; allow ACEs for the SID persist
        // (workspace grants are lifecycle-managed separately).
        let ours = ace_type == ACCESS_DENIED_ACE_TYPE
            && unsafe { EqualSid(base.add(8).cast_mut().cast(), psid) } != 0;
        if ours { continue; }
        bytes.extend_from_slice(unsafe { std::slice::from_raw_parts(base, ace_size) });
        kept += 1;
    }
    bytes[0] = 2; // ACL_REVISION
    let total = bytes.len() as u16;
    bytes[2..4].copy_from_slice(&total.to_le_bytes());
    bytes[4..6].copy_from_slice(&kept.to_le_bytes());
    let mut result = Ok(());
    {
        let wide = to_wide_nul(&path.to_string_lossy());
        let code = unsafe {
            SetNamedSecurityInfoW(
                wide.as_ptr() as *mut u16,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                bytes.as_ptr().cast_mut().cast(),
                std::ptr::null_mut(),
            )
        };
        if code != 0 {
            result = Err(format!("SetNamedSecurityInfoW(revoke) failed for {}: {}", path.display(), code));
        }
    }
    if !sd.is_null() { unsafe { LocalFree(sd) }; }
    result
}

fn apply_explicit_ace(path: &std::path::Path, psid: PSID, mode: DWORD, mask: DWORD) -> Result<(), String> {
    apply_explicit_ace_inherit(path, psid, mode, mask, CONTAINER_INHERIT_ACE | OBJECT_INHERIT_ACE)
}

fn apply_explicit_ace_inherit(path: &std::path::Path, psid: PSID, mode: DWORD, mask: DWORD, inheritance: DWORD) -> Result<(), String> {
    let (sd, dacl) = fetch_named_dacl(path)?;
    if dacl.is_null() {
        unsafe { LocalFree(sd) };
        return Err(format!("null DACL on {}: cannot apply ACE safely", path.display()));
    }
    let trustee = TrusteeW {
        name: psid.cast::<u16>(),
        ..Default::default()
    };
    let explicit = ExplicitAccessW {
        access_permissions: mask,
        access_mode: mode,
        inheritance,
        trustee,
    };
    let mut new_dacl: *mut Acl = std::ptr::null_mut();
    let code = unsafe { SetEntriesInAclW(1, &explicit, dacl, &mut new_dacl) };
    if code != 0 {
        if !sd.is_null() { unsafe { LocalFree(sd) }; }
        return Err(format!("SetEntriesInAclW failed for {}: {}", path.display(), code));
    }
    let mut result = Ok(());
    {
        let wide = to_wide_nul(&path.to_string_lossy());
        let code2 = unsafe {
            SetNamedSecurityInfoW(
                wide.as_ptr() as *mut u16,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                new_dacl,
                std::ptr::null_mut(),
            )
        };
        if code2 != 0 {
            result = Err(format!("SetNamedSecurityInfoW failed for {}: {}", path.display(), code2));
        }
    }
    if !new_dacl.is_null() { unsafe { LocalFree(new_dacl.cast()) }; }
    if !sd.is_null() { unsafe { LocalFree(sd) }; }
    result
}

/// True when an effective (non-inherit-only) DENY ACE for `sid_text`
/// with any DENY_ACE_MASK bit is present on `path`.
fn dacl_has_deny_for_sid(path: &std::path::Path, sid_text: &str) -> Result<bool, String> {
    let psid = convert_sid_text(sid_text)?;
    let result = dacl_has_deny_for_raw_sid(path, psid);
    unsafe { LocalFree(psid) };
    result
}

fn dacl_has_deny_for_raw_sid(path: &std::path::Path, psid: PSID) -> Result<bool, String> {
    let (sd, dacl) = fetch_named_dacl(path)?;
    if dacl.is_null() {
        if !sd.is_null() { unsafe { LocalFree(sd) }; }
        return Ok(false);
    }
    let count = unsafe { (*dacl).ace_count } as DWORD;
    let mut found = false;
    for index in 0..count {
        let mut ace: *mut c_void = std::ptr::null_mut();
        let ok = unsafe { GetAce(dacl, index, &mut ace) };
        if ok == 0 || ace.is_null() { continue; }
        let base = ace as *const u8;
        let ace_type = unsafe { *base };
        let ace_flags = unsafe { *base.add(1) };
        if ace_type != ACCESS_DENIED_ACE_TYPE || (ace_flags & INHERIT_ONLY_ACE_FLAG) != 0 { continue; }
        let mask = unsafe { std::ptr::read_unaligned(base.add(4).cast::<DWORD>()) };
        if mask & DENY_ACE_MASK == 0 { continue; }
        let sid_ptr: PSID = unsafe { base.add(8).cast_mut().cast() };
        if unsafe { EqualSid(sid_ptr, psid) } != 0 { found = true; break; }
    }
    if !sd.is_null() { unsafe { LocalFree(sd) }; }
    Ok(found)
}

#[link(name = "advapi32")]
extern "system" {
    fn LookupPrivilegeValueW(
        system_name: *const u16,
        name: *const u16,
        luid: *mut Luid,
    ) -> BOOL;
    fn AdjustTokenPrivileges(
        token_handle: HANDLE,
        disable_all_privileges: BOOL,
        new_state: *const TokenPrivileges,
        buffer_length: DWORD,
        previous_state: *mut c_void,
        return_length: *mut DWORD,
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

fn resolve_job_memory_limit_bytes() -> Option<usize> {
    let mb = match std::env::var("HZ_SANDBOX_JOB_MEMORY_MB") {
        Ok(raw) => raw.trim().parse::<usize>().unwrap_or(DEFAULT_JOB_MEMORY_MB),
        Err(_) => DEFAULT_JOB_MEMORY_MB,
    };
    if mb == 0 {
        None
    } else {
        Some(mb.saturating_mul(1024 * 1024))
    }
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
    if let Some(mem_bytes) = resolve_job_memory_limit_bytes() {
        ext.basic_limit_information.limit_flags |= JOB_OBJECT_LIMIT_JOB_MEMORY;
        ext.job_memory_limit = mem_bytes;
    }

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

const SE_GROUP_LOGON_ID: DWORD = 0xC000_0000;
const TOKEN_GROUPS_CLASS: u32 = 2;
const TOKEN_LINKED_TOKEN_CLASS: u32 = 19;
const WIN_WORLD_SID: DWORD = 1;
const SE_PRIVILEGE_ENABLED: DWORD = 0x0000_0002;

/// Copy a SID into an owned byte buffer (HorizonCode token_groups decode shape).
fn copy_sid_bytes(sid: PSID) -> Option<Vec<u8>> {
    if sid.is_null() || unsafe { IsValidSid(sid) } == 0 {
        return None;
    }
    let len = unsafe { GetLengthSid(sid) } as usize;
    if len == 0 || len > 68 {
        return None;
    }
    let mut buf = vec![0u8; len];
    let ok = unsafe { CopySid(len as DWORD, buf.as_mut_ptr().cast(), sid) };
    if ok == 0 { None } else { Some(buf) }
}

fn scan_token_groups_for_logon(token: HANDLE) -> Option<Vec<u8>> {
    let mut needed: DWORD = 0;
    unsafe { GetTokenInformation(token, TOKEN_GROUPS_CLASS, std::ptr::null_mut(), 0, &mut needed) };
    if needed == 0 {
        return None;
    }
    let mut buffer = vec![0u8; needed as usize];
    let ok = unsafe {
        GetTokenInformation(token, TOKEN_GROUPS_CLASS, buffer.as_mut_ptr().cast(), needed, &mut needed)
    };
    if ok == 0 {
        return None;
    }
    #[repr(C)]
    struct TokenGroupsHeader {
        group_count: DWORD,
        groups: [SidAndAttributes; 0],
    }
    let offset = std::mem::offset_of!(TokenGroupsHeader, groups);
    let stride = std::mem::size_of::<SidAndAttributes>();
    if (needed as usize) < offset {
        return None;
    }
    let count = u32::from_le_bytes(buffer[0..4].try_into().ok()?) as usize;
    if count > (needed as usize - offset) / stride {
        return None;
    }
    for index in 0..count {
        let entry_offset = offset + index * stride;
        let entry: SidAndAttributes = unsafe {
            std::ptr::read_unaligned(buffer.as_ptr().add(entry_offset).cast())
        };
        if entry.attributes & SE_GROUP_LOGON_ID == SE_GROUP_LOGON_ID {
            let sid_offset = (entry.sid as usize).wrapping_sub(buffer.as_ptr() as usize);
            if sid_offset > buffer.len().saturating_sub(8) {
                return None;
            }
            return copy_sid_bytes(entry.sid);
        }
    }
    None
}

/// Logon-session SID bytes for `token` (HorizonCode get_logon_sid_bytes shape:
/// TokenGroups scan, then TokenLinkedToken fallback).
fn get_logon_sid_bytes(token: HANDLE) -> Result<Vec<u8>, String> {
    if let Some(v) = scan_token_groups_for_logon(token) {
        return Ok(v);
    }
    let mut needed: DWORD = 0;
    unsafe { GetTokenInformation(token, TOKEN_LINKED_TOKEN_CLASS, std::ptr::null_mut(), 0, &mut needed) };
    if needed >= std::mem::size_of::<HANDLE>() as DWORD {
        let mut buf = vec![0u8; needed as usize];
        let ok = unsafe {
            GetTokenInformation(token, TOKEN_LINKED_TOKEN_CLASS, buf.as_mut_ptr().cast(), needed, &mut needed)
        };
        if ok != 0 {
            let linked: HANDLE = unsafe { std::ptr::read_unaligned(buf.as_ptr().cast()) };
            if !linked.is_null() {
                let res = scan_token_groups_for_logon(linked);
                unsafe { CloseHandle(linked) };
                if let Some(v) = res {
                    return Ok(v);
                }
            }
        }
    }
    Err("logon SID not present on token".to_string())
}

fn world_sid_bytes() -> Result<Vec<u8>, String> {
    let mut size: DWORD = 0;
    unsafe { CreateWellKnownSid(WIN_WORLD_SID, std::ptr::null_mut(), std::ptr::null_mut(), &mut size) };
    if size == 0 {
        return Err(format!("CreateWellKnownSid(World) size failed: {}", std::io::Error::last_os_error()));
    }
    let mut buf = vec![0u8; size as usize];
    let ok = unsafe { CreateWellKnownSid(WIN_WORLD_SID, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut size) };
    if ok == 0 {
        return Err(format!("CreateWellKnownSid(World) failed: {}", std::io::Error::last_os_error()));
    }
    Ok(buf)
}

fn enable_se_change_notify(token: HANDLE) -> Result<(), String> {
    let name = to_wide_nul("SeChangeNotifyPrivilege");
    let mut luid = Luid::default();
    let ok = unsafe { LookupPrivilegeValueW(std::ptr::null(), name.as_ptr(), &mut luid) };
    if ok == 0 {
        return Err(format!("LookupPrivilegeValueW(SeChangeNotifyPrivilege) failed: {}", std::io::Error::last_os_error()));
    }
    let tp = TokenPrivileges {
        privilege_count: 1,
        privileges: [LuidAndAttributes { luid, attributes: SE_PRIVILEGE_ENABLED }],
    };
    let ok2 = unsafe { AdjustTokenPrivileges(token, 0, &tp, 0, std::ptr::null_mut(), std::ptr::null_mut()) };
    if ok2 == 0 {
        return Err(format!("AdjustTokenPrivileges(SeChangeNotifyPrivilege) failed: {}", std::io::Error::last_os_error()));
    }
    Ok(())
}

/// Capability SID shapes (rulings **1327**/**1338**, Windows design
/// Phase 1a): AppContainer `S-1-15-3-<a>-<b>-<c>-<d>` or HorizonCode
/// domain-shaped `S-1-5-21-<a>-<b>-<c>-<d>`, decimal u32 components.
/// Validated before conversion so a malformed operator/kernel-supplied
/// SID fails closed.
fn validate_capability_sid(sid: &str) -> Result<(), String> {
    let rest = sid
        .strip_prefix("S-1-15-3-")
        .or_else(|| sid.strip_prefix("S-1-5-21-"))
        .ok_or_else(|| format!("capability SID must start with S-1-15-3- or S-1-5-21-: {sid}"))?;
    let parts: Vec<&str> = rest.split('-').collect();
    if parts.len() != 4 {
        return Err(format!("capability SID must have 4 components after its prefix: {sid}"));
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
/// Bun children keep Medium integrity (ruling 1353): bun opens script
/// files with write intent and fails EPERM at Low IL on Medium files.
/// Hardened: verify the resolved executable path lives in a trusted Bun
/// install location (`\.bun\bin\`, `BUN_INSTALL`, `Program Files`, etc.)
/// so an arbitrary workspace/temp `bun.exe` cannot bypass Low Integrity.
fn normalize_win_path_lower(p: &std::path::Path) -> String {
    let s = p.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
    s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
}

fn is_trusted_bun_path(
    resolved: &std::path::Path,
    bun_install: Option<&str>,
    user_profile: Option<&str>,
    program_files: Option<&str>,
    program_files_x86: Option<&str>,
    local_app_data: Option<&str>,
) -> bool {
    let canonical = std::fs::canonicalize(resolved).unwrap_or_else(|_| resolved.to_path_buf());
    let norm = normalize_win_path_lower(&canonical);
    let base = norm.rsplit('\\').next().unwrap_or("");
    if base != "bun.exe" && base != "bun" {
        return false;
    }
    // Explicitly reject anything under %TEMP% / %TMP% or %LOCALAPPDATA%\Temp so
    // attacker-writable temp dirs can never bypass Low Integrity.
    for env_key in ["TEMP", "TMP"] {
        if let Ok(raw) = std::env::var(env_key) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                let t_path = std::path::Path::new(trimmed);
                let t_canon = std::fs::canonicalize(t_path).unwrap_or_else(|_| t_path.to_path_buf());
                let t_norm = normalize_win_path_lower(&t_canon);
                let t_prefix = format!("{}\\", t_norm.trim_end_matches('\\'));
                if norm.starts_with(&t_prefix) {
                    return false;
                }
            }
        }
    }
    if let Some(lad) = local_app_data.map(str::trim).filter(|s| !s.is_empty()) {
        let lad_path = std::path::Path::new(lad);
        let lad_canon = std::fs::canonicalize(lad_path).unwrap_or_else(|_| lad_path.to_path_buf());
        let lad_norm = normalize_win_path_lower(&lad_canon);
        let lad_trim = lad_norm.trim_end_matches('\\');
        if norm.starts_with(&format!(r"{lad_trim}\temp\")) {
            return false;
        }
    }
    if let Some(bi) = bun_install.map(str::trim).filter(|s| !s.is_empty()) {
        let bi_path = std::path::Path::new(bi);
        let bi_canon = std::fs::canonicalize(bi_path).unwrap_or_else(|_| bi_path.to_path_buf());
        let bi_norm = normalize_win_path_lower(&bi_canon);
        let bi_trim = bi_norm.trim_end_matches('\\');
        let prefix = if bi_trim.ends_with(r"\bin") {
            format!(r"{bi_trim}\")
        } else {
            format!(r"{bi_trim}\bin\")
        };
        if norm.starts_with(&prefix) {
            return true;
        }
    }
    if let Some(up) = user_profile.map(str::trim).filter(|s| !s.is_empty()) {
        let up_path = std::path::Path::new(up);
        let up_canon = std::fs::canonicalize(up_path).unwrap_or_else(|_| up_path.to_path_buf());
        let up_norm = normalize_win_path_lower(&up_canon);
        let up_trim = up_norm.trim_end_matches('\\');
        if norm.starts_with(&format!(r"{up_trim}\.bun\bin\"))
            || norm.starts_with(&format!(r"{up_trim}\scoop\apps\bun\"))
            || norm.starts_with(&format!(r"{up_trim}\scoop\shims\"))
        {
            return true;
        }
    }
    for root in [program_files, program_files_x86]
        .into_iter()
        .flatten()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let r_path = std::path::Path::new(root);
        let r_canon = std::fs::canonicalize(r_path).unwrap_or_else(|_| r_path.to_path_buf());
        let r_norm = normalize_win_path_lower(&r_canon);
        let prefix = format!("{}\\", r_norm.trim_end_matches('\\'));
        if norm.starts_with(&prefix) {
            return true;
        }
    }
    if let Some(lad) = local_app_data.map(str::trim).filter(|s| !s.is_empty()) {
        let lad_path = std::path::Path::new(lad);
        let lad_canon = std::fs::canonicalize(lad_path).unwrap_or_else(|_| lad_path.to_path_buf());
        let lad_norm = normalize_win_path_lower(&lad_canon);
        let lad_trim = lad_norm.trim_end_matches('\\');
        if norm.starts_with(&format!(r"{lad_trim}\bun\bin\"))
            || norm.starts_with(&format!(r"{lad_trim}\programs\bun\"))
        {
            return true;
        }
    }
    norm.starts_with(r"c:\programdata\chocolatey\lib\bun\")
}

fn resolve_program_on_path(program: &str) -> Option<std::path::PathBuf> {
    let p = std::path::Path::new(program);
    if program.contains('\\') || program.contains('/') {
        if p.is_file() {
            return Some(std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf()));
        }
        return None;
    }
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidates: Vec<std::path::PathBuf> = if program.to_ascii_lowercase().ends_with(".exe") {
            vec![dir.join(program)]
        } else {
            vec![dir.join(format!("{program}.exe")), dir.join(program)]
        };
        for cand in candidates {
            if cand.is_file() {
                return Some(std::fs::canonicalize(&cand).unwrap_or(cand));
            }
        }
    }
    None
}

fn program_is_bun(program: &str) -> bool {
    let base = program.rsplit(['\\', '/']).next().unwrap_or(program);
    let stem = base
        .strip_suffix(".exe")
        .or_else(|| base.strip_suffix(".EXE"))
        .unwrap_or(base);
    if !stem.eq_ignore_ascii_case("bun") {
        return false;
    }
    let Some(resolved) = resolve_program_on_path(program) else {
        return false;
    };
    is_trusted_bun_path(
        &resolved,
        std::env::var("BUN_INSTALL").ok().as_deref(),
        std::env::var("USERPROFILE").ok().as_deref(),
        std::env::var("ProgramFiles").ok().as_deref(),
        std::env::var("ProgramFiles(x86)").ok().as_deref(),
        std::env::var("LOCALAPPDATA").ok().as_deref(),
    )
}

fn create_restricted_low_integrity_token(capability_sid: Option<&str>, skip_low_integrity: bool) -> Result<HandleGuard, String> {
    let mut proc_token: HANDLE = std::ptr::null_mut();
    let access = TOKEN_DUPLICATE
        | TOKEN_QUERY
        | TOKEN_ASSIGN_PRIMARY
        | TOKEN_ADJUST_DEFAULT
        | TOKEN_ADJUST_SESSIONID
        | TOKEN_ADJUST_PRIVILEGES;
    let opened = unsafe { OpenProcessToken(GetCurrentProcess(), access, &mut proc_token) };
    if opened == 0 || proc_token.is_null() {
        return Err(format!(
            "OpenProcessToken failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    let _proc_guard = HandleGuard(proc_token);

    // Optional capability SID (Phase 1a, ruling 1338): HorizonCode
    // windows-sandbox-rs create_token_with_caps_from shape. Restrict
    // entries are [capability, logon, everyone] with attributes 0 and
    // flags DISABLE_MAX_PRIVILEGE|LUA_TOKEN|WRITE_RESTRICTED. The bare
    // single-entry/SE_GROUP_ENABLED shape probed in 1327 returned
    // ERROR_INVALID_PARAMETER (87) on this host; this shape is the
    // reference implementation's.
    let mut capability_sid_raw: PSID = std::ptr::null_mut();
    #[allow(unused_assignments)]
    let mut logon_bytes: Vec<u8> = Vec::new();
    #[allow(unused_assignments)]
    let mut everyone_bytes: Vec<u8> = Vec::new();
    let mut entries: Vec<SidAndAttributes> = Vec::new();
    let mut flags = DISABLE_MAX_PRIVILEGE | LUA_TOKEN;
    if let Some(sid_text) = capability_sid {
        validate_capability_sid(sid_text)?;
        let wide = to_wide_nul(sid_text);
        let parsed = unsafe { ConvertStringSidToSidW(wide.as_ptr(), &mut capability_sid_raw) };
        if parsed == 0 || capability_sid_raw.is_null() {
            return Err(format!(
                "ConvertStringSidToSidW(capability SID) failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        logon_bytes = get_logon_sid_bytes(proc_token)?;
        everyone_bytes = world_sid_bytes()?;
        entries = vec![
            SidAndAttributes { sid: capability_sid_raw, attributes: 0 },
            SidAndAttributes { sid: logon_bytes.as_mut_ptr().cast(), attributes: 0 },
            SidAndAttributes { sid: everyone_bytes.as_mut_ptr().cast(), attributes: 0 },
        ];
        flags |= WRITE_RESTRICTED;
    }
    let (cap_count, cap_ptr): (DWORD, *const c_void) = if entries.is_empty() {
        (0, std::ptr::null())
    } else {
        (entries.len() as DWORD, entries.as_ptr().cast())
    };

    let mut restricted: HANDLE = std::ptr::null_mut();
    let created = unsafe {
        CreateRestrictedToken(
            proc_token,
            flags,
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

    // Ruling 1353: Bun script launches open files with write intent and
    // fail EPERM at Low integrity on Medium-IL files (probed: Low label
    // reads fine; node/cmd unaffected). For bun children keep the
    // inherited Medium label — the restricted token still applies.
    if !skip_low_integrity {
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
    }
    // DISABLE_MAX_PRIVILEGE leaves SeChangeNotifyPrivilege disabled;
    // HorizonCode re-enables it so the child can traverse directories.
    // Ruling 1353: do so for every restricted token — without it, Bun
    // script launches under the token fail EPERM on file opens that
    // need traverse checks (win32 MCP fixtures). Fail closed.
    enable_se_change_notify(restricted_guard.0)?;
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

fn is_stripped_injection_env_var(key: &str) -> bool {
    key.eq_ignore_ascii_case("NODE_OPTIONS")
        || key.eq_ignore_ascii_case("LD_PRELOAD")
        || key.eq_ignore_ascii_case("DYLD_INSERT_LIBRARIES")
        || key.eq_ignore_ascii_case("PYTHONSTARTUP")
        || key.eq_ignore_ascii_case("RUBYOPT")
        || key.eq_ignore_ascii_case("PERL5OPT")
        || key.eq_ignore_ascii_case("BASH_ENV")
}

fn build_environment_block(proxy_port: Option<u16>) -> Result<Vec<u16>, String> {
    let mut entries: Vec<(String, String)> = std::env::vars()
        .filter(|(k, _)| !is_stripped_injection_env_var(k))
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

/// Phase-1b probe (ruling 1341): deny-ACE apply -> observable -> revoke
/// roundtrip on a throwaway temp file. Never touches user files.
fn probe_deny_acl_roundtrip() -> bool {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let file = std::env::temp_dir().join(format!("hz-deny-probe-{}-{}.txt", std::process::id(), nanos));
    if std::fs::write(&file, b"probe").is_err() {
        return false;
    }
    let sid = "S-1-5-21-1-2-3-4";
    let applied = apply_deny_ace_for_sid(&file, sid).is_ok() && dacl_has_deny_for_sid(&file, sid).unwrap_or(false);
    let revoked = revoke_ace_for_sid(&file, sid).is_ok() && !dacl_has_deny_for_sid(&file, sid).unwrap_or(true);
    let _ = std::fs::remove_file(&file);
    applied && revoked
}

/// Probe whether Win32 Restricted Token + Low Integrity SID (`S-1-16-4096`) can be constructed.
fn probe_restricted_low_integrity_token() -> (bool, bool) {
    let mut proc_token: HANDLE = std::ptr::null_mut();
    let access = TOKEN_DUPLICATE
        | TOKEN_QUERY
        | TOKEN_ASSIGN_PRIMARY
        | TOKEN_ADJUST_DEFAULT
        | TOKEN_ADJUST_SESSIONID
        | TOKEN_ADJUST_PRIVILEGES;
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
            create_restricted_low_integrity_token(Some("S-1-5-21-1-2-3-4"), false).is_ok();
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
        let deny_acl_capable = capability_sid_capable && probe_deny_acl_roundtrip();
        if deny_acl_capable {
            enforced.push("deny-acl-probe");
        }
        let enforced_json: Vec<String> = enforced.iter().map(|s| format!("\"{}\"", s)).collect();
        println!(
            "{{\"ok\":{},\"platform\":\"windows\",\"mode\":\"job-object+restricted-token\",\"enforced\":[{}],\"unforced\":[\"appcontainer-dacl\",\"network-namespace\"],\"restrictedTokenCapable\":{},\"lowIntegrityCapable\":{},\"capabilitySidCapable\":{},\"denyAclCapable\":{},\"note\":\"Win32 Job Object enforced; Restricted Token + Low Integrity SID applied via CreateProcessAsUserW; capability SID via restrict array [cap, logon, everyone] + WRITE_RESTRICTED (Phase 1a, ruling 1338); AppContainer DACL & network namespace remain open\"}}",
            job_ok,
            enforced_json.join(","),
            token_ok,
            low_il_ok,
            capability_sid_capable,
            deny_acl_capable
        );
        std::process::exit(if job_ok { 0 } else { 1 });
    }

    // Parse optional `--workspace <dir>` / `--proxy-port <port>` / `--mode <m>` before `-- <program> [args...]`
    let mut cwd_override: Option<String> = None;
    let mut mode_arg: Option<String> = None;
    let mut capability_sid_arg: Option<String> = None;
    let mut deny_acl_paths: Vec<String> = Vec::new();
    let mut allow_acl_paths: Vec<String> = Vec::new();
    let mut revoke_acl_paths: Vec<String> = Vec::new();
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
            } else if args[i] == "--deny-acl-path" {
                if i + 1 >= end {
                    eprintln!("hz-sandbox-exec (windows): --deny-acl-path requires a value");
                    std::process::exit(2);
                }
                deny_acl_paths.push(args[i + 1].clone());
                i += 2;
            } else if args[i] == "--allow-acl-path" {
                if i + 1 >= end {
                    eprintln!("hz-sandbox-exec (windows): --allow-acl-path requires a value");
                    std::process::exit(2);
                }
                allow_acl_paths.push(args[i + 1].clone());
                i += 2;
            } else if args[i] == "--revoke-acl-path" {
                if i + 1 >= end {
                    eprintln!("hz-sandbox-exec (windows): --revoke-acl-path requires a value");
                    std::process::exit(2);
                }
                revoke_acl_paths.push(args[i + 1].clone());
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

    // Phase-1b DACL ops (ruling 1341): explicit flags require the
    // capability SID they key off; revokes run before denies so a path
    // listed in both ends denied. Fail closed before any spawn.
    if (!deny_acl_paths.is_empty() || !allow_acl_paths.is_empty() || !revoke_acl_paths.is_empty()) && capability_sid_arg.is_none() {
        eprintln!("hz-sandbox-exec (windows): --deny-acl-path/--allow-acl-path/--revoke-acl-path require --capability-sid");
        std::process::exit(2);
    }
    if let Some(sid_text) = capability_sid_arg.as_deref() {
        for path in &revoke_acl_paths {
            if let Err(e) = revoke_ace_for_sid(std::path::Path::new(path), sid_text) {
                eprintln!("hz-sandbox-exec (windows): revoke ACL failed: {e}");
                std::process::exit(2);
            }
        }
        // Under --mode read-only, do not grant write ACEs via --allow-acl-path
        // and automatically enforce a write-deny ACE on the workspace root.
        if mode != "read-only" {
            for path in &allow_acl_paths {
                if let Err(e) = apply_allow_ace_for_sid(std::path::Path::new(path), sid_text) {
                    eprintln!("hz-sandbox-exec (windows): apply allow ACL failed: {e}");
                    std::process::exit(2);
                }
            }
        }
        for path in &deny_acl_paths {
            if let Err(e) = apply_deny_ace_for_sid(std::path::Path::new(path), sid_text) {
                eprintln!("hz-sandbox-exec (windows): apply deny ACL failed: {e}");
                std::process::exit(2);
            }
        }
        if mode == "workspace-write" {
            let ws_target = cwd_override
                .as_deref()
                .map(std::path::PathBuf::from)
                .or_else(|| std::env::current_dir().ok());
            if let Some(ws) = ws_target {
                for protected in mandatory_workspace_ro_paths(&ws) {
                    if let Err(e) = apply_deny_write_ace_for_sid(&protected, sid_text) {
                        eprintln!(
                            "hz-sandbox-exec (windows): mandatory workspace RO deny-write ACL failed for {}: {e}",
                            protected.display()
                        );
                        std::process::exit(2);
                    }
                }
            }
        }
        if mode == "read-only" {
            let ro_target = cwd_override
                .as_deref()
                .map(std::path::PathBuf::from)
                .or_else(|| std::env::current_dir().ok());
            match ro_target {
                Some(ws) => {
                    if let Err(e) = apply_deny_ace_for_sid(&ws, sid_text) {
                        eprintln!("hz-sandbox-exec (windows): read-only workspace deny ACL failed: {e}");
                        std::process::exit(2);
                    }
                }
                None => {
                    eprintln!("hz-sandbox-exec (windows): --mode read-only requires a resolvable workspace path");
                    std::process::exit(2);
                }
            }
        }
    }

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
        let skip_low_il = program_is_bun(&cmd_args[0]);
        if mode == "read-only" && skip_low_il && capability_sid_arg.is_none() {
            eprintln!(
                "hz-sandbox-exec (windows): --mode read-only for bun requires --capability-sid to enforce write restriction"
            );
            std::process::exit(2);
        }
        let restricted_token = match create_restricted_low_integrity_token(capability_sid_arg.as_deref(), skip_low_il) {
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
        assert!(validate_capability_sid("S-1-5-21-1-2-3-4").is_ok());
        assert!(validate_capability_sid("S-1-5-32-544").is_err());
        assert!(validate_capability_sid("S-1-5-21-1-2-3").is_err());
        assert!(validate_capability_sid("s-1-15-3-1-2-3-4").is_err());
        assert!(validate_capability_sid("S-1-15-3-1-2-3-4294967296").is_err());
        assert!(validate_capability_sid("S-1-15-3--2-3-4").is_err());
        assert!(validate_capability_sid("S-1-15-3-a-b-c-d").is_err());
    }

    #[test]
    fn capability_sid_restrict_array_accepted_codex_shape() {
        // Ruling 1338: the 1327 refusal came from the probe shape, not the
        // host. HorizonCode windows-sandbox-rs create_token_with_caps_from uses
        // restrict entries [capability, logon, everyone] (attributes 0),
        // flags DISABLE_MAX_PRIVILEGE|LUA_TOKEN|WRITE_RESTRICTED, and
        // S-1-5-21 domain-shaped capability SIDs. Mirroring that shape
        // must succeed here.
        assert!(create_restricted_low_integrity_token(Some("S-1-5-21-1-2-3-4"), false).is_ok());
        // AppContainer-shaped SIDs still refuse in the restrict array on
        // this host: they belong to a full AppContainer token
        // (CreateAppContainerToken), not CreateRestrictedToken. The
        // domain-shaped SID above is the working capability carrier.
        assert!(create_restricted_low_integrity_token(Some("S-1-15-3-1-2-3-4"), false).is_err());
    }

    #[test]
    fn win_deny_acl_apply_and_revoke_roundtrip() {
        // Ruling 1341 (Phase 1b): deny ACE for the capability SID must be
        // observable in the DACL after apply and gone after revoke. The
        // temp target is ours; revoke runs even on assertion unwind paths
        // below via explicit ordering (apply -> check -> revoke -> check).
        let dir = std::env::temp_dir().join(format!(
            "hz-deny-acl-test-{}-{}",
            std::process::id(),
            uuid_tag()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("sentinel.txt"), b"secret").unwrap();
        let sid = "S-1-5-21-1-2-3-4";
        assert!(!dacl_has_deny_for_sid(&dir, sid).unwrap());
        apply_deny_ace_for_sid(&dir, sid).unwrap();
        let applied = dacl_has_deny_for_sid(&dir, sid).unwrap();
        revoke_ace_for_sid(&dir, sid).unwrap();
        let revoked = !dacl_has_deny_for_sid(&dir, sid).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(applied, "deny ACE must be present after apply");
        assert!(revoked, "deny ACE must be gone after revoke");
    }

    fn uuid_tag() -> String {
        format!("{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos())
    }

    #[test]
    fn restricted_token_rejects_bad_capability_sid() {
        assert!(create_restricted_low_integrity_token(Some("S-1-5-32-544"), false).is_err());
    }

    #[test]
    fn is_trusted_bun_path_rejects_localappdata_temp_and_arbitrary_subdirs() {
        let lad = r"C:\Users\Alice\AppData\Local";
        let up = r"C:\Users\Alice";
        let pf = r"C:\Program Files";

        // %LOCALAPPDATA%\Temp\bun.exe and arbitrary %LOCALAPPDATA% subdirs MUST be rejected.
        assert!(!is_trusted_bun_path(
            std::path::Path::new(r"C:\Users\Alice\AppData\Local\Temp\bun.exe"),
            None,
            Some(up),
            Some(pf),
            None,
            Some(lad),
        ));
        assert!(!is_trusted_bun_path(
            std::path::Path::new(r"C:\Users\Alice\AppData\Local\Evil\bun.exe"),
            None,
            Some(up),
            Some(pf),
            None,
            Some(lad),
        ));

        // Known Bun install locations MUST be accepted.
        assert!(is_trusted_bun_path(
            std::path::Path::new(r"C:\Users\Alice\AppData\Local\bun\bin\bun.exe"),
            None,
            Some(up),
            Some(pf),
            None,
            Some(lad),
        ));
        assert!(is_trusted_bun_path(
            std::path::Path::new(r"C:\Users\Alice\.bun\bin\bun.exe"),
            None,
            Some(up),
            Some(pf),
            None,
            Some(lad),
        ));
        assert!(is_trusted_bun_path(
            std::path::Path::new(r"C:\Program Files\bun\bun.exe"),
            None,
            Some(up),
            Some(pf),
            None,
            Some(lad),
        ));
    }

    #[test]
    fn confined_job_with_memory_limit_succeeds() {
        assert!(create_confined_job().is_ok());
        assert_eq!(resolve_job_memory_limit_bytes(), Some(DEFAULT_JOB_MEMORY_MB * 1024 * 1024));
    }

    #[test]
    fn env_sanitization_strips_code_injection_vars() {
        for key in [
            "NODE_OPTIONS",
            "LD_PRELOAD",
            "DYLD_INSERT_LIBRARIES",
            "PYTHONSTARTUP",
            "RUBYOPT",
            "PERL5OPT",
            "BASH_ENV",
            "pythonstartup",
        ] {
            assert!(is_stripped_injection_env_var(key), "expected {key} stripped");
        }
        assert!(!is_stripped_injection_env_var("PATH"));
        assert!(!is_stripped_injection_env_var("RUST_LOG"));
    }

    #[test]
    fn mandatory_workspace_ro_paths_and_write_deny_roundtrip() {
        let dir = std::env::temp_dir().join(format!(
            "hz-win-ro-subtrees-{}-{}",
            std::process::id(),
            uuid_tag()
        ));
        std::fs::create_dir_all(dir.join(".git").join("hooks")).unwrap();
        std::fs::create_dir_all(dir.join(".hz")).unwrap();
        std::fs::write(dir.join(".mcp.json"), b"{}").unwrap();
        let found = mandatory_workspace_ro_paths(&dir);
        assert_eq!(found.len(), 3);
        let sid = "S-1-5-21-1-2-3-4";
        for p in &found {
            apply_deny_write_ace_for_sid(p, sid).unwrap();
            assert!(dacl_has_deny_for_sid(p, sid).unwrap());
            revoke_ace_for_sid(p, sid).unwrap();
            assert!(!dacl_has_deny_for_sid(p, sid).unwrap());
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
