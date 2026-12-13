//! hz-pty-daemon — restart-surviving PTY/session owner (ruling **1317**;
//! design: `docs/design/pty-daemon.md` P1).
//!
//! The kernel proxies `shell_session.*` effects here so interactive
//! sessions outlive kernel restarts. This daemon is a durability boundary,
//! NOT a privilege boundary: same-user only, secret-authenticated IPC on a
//! state-dir unix socket (0600). Windows runs no daemon in P1 — the
//! non-unix entry refuses honestly (ConPTY arrives with design P3).

#[cfg(not(unix))]
fn main() {
    eprintln!("hz-pty-daemon: unix only in P1 (posix_openpt); Windows ConPTY backend is design P3");
    std::process::exit(2);
}

#[cfg(unix)]
mod unix_impl;

#[cfg(unix)]
fn main() {
    unix_impl::main();
}
