//! hz-sandbox-exec — portable confinement before exec (docs/33 §5.3).
//!
//! - Linux (incl. WSL): Landlock + seccomp + mount/rlimit confinement (`unix_impl`).
//! - Windows: Win32 Job Object process-tree, active-process cap & UI isolation (`win_impl`).
//! - macOS / other Unix: honest exit-2 refusal (Landlock/seccomp unavailable).

#[cfg(windows)]
mod win_impl;

#[cfg(windows)]
fn main() {
    win_impl::entry();
}

#[cfg(all(unix, not(target_os = "linux")))]
fn main() {
    eprintln!("hz-sandbox-exec: Linux (incl. WSL) or Windows Job Object only; Landlock/seccomp confinement is unavailable on this Unix target");
    std::process::exit(2);
}

#[cfg(target_os = "linux")]
mod unix_impl;

#[cfg(target_os = "linux")]
fn main() {
    unix_impl::entry();
}
