//! hz-pty-daemon — restart-surviving PTY/session owner (ruling **1317**;
//! design: `docs/design/pty-daemon.md` P1).
//!
//! The kernel proxies `shell_session.*` effects here so interactive
//! sessions outlive kernel restarts. This daemon is a durability boundary,
//! NOT a privilege boundary: same-user only, secret-authenticated IPC on a
//! state-dir unix socket (0600). Windows runs no daemon in P1 — the
//! non-unix entry refuses honestly (ConPTY arrives with design P3).

#[cfg(unix)]
mod unix_impl;

#[cfg(windows)]
mod win32_impl;

#[cfg(unix)]
fn main() {
    unix_impl::main();
}

#[cfg(windows)]
fn main() {
    win32_impl::main();
}

#[cfg(not(any(unix, windows)))]
fn main() {
    eprintln!("hz-pty-daemon: unsupported platform (unix socket or ConPTY required)");
    std::process::exit(2);
}
