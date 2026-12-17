"""Probe denied syscalls under hz-sandbox-exec (docs/33 §5.3)."""
import ctypes
import os
import platform

ARCH_SYS_BPF = {
    "x86_64": 321,
    "amd64": 321,
    "aarch64": 280,
    "arm64": 280,
}
sys_bpf = ARCH_SYS_BPF.get(platform.machine().lower(), 321)

libc = ctypes.CDLL("libc.so.6", use_errno=True)
# SYS_bpf (321 x86_64, 280 aarch64) — denied by seccomp filter
libc.syscall(sys_bpf, 0, 0, 0)
errno = ctypes.get_errno()
print(os.strerror(errno) if errno else "allowed")
