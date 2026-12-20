//! Cross-process exclusive byte-range file lock for supervisor leases.
//!
//! Unix: non-blocking POSIX `flock(LOCK_EX|LOCK_NB)`.
//! Windows: non-blocking `LockFileEx` (`LOCKFILE_EXCLUSIVE_LOCK|FAIL_IMMEDIATELY`).
//! Other targets: unsupported (caller fails closed).

use std::fmt;
use std::fs::{File, OpenOptions};
use std::path::Path;
use std::time::{Duration, Instant};

/// Held exclusive OS file lock. Dropping unlocks (process exit also releases).
/// `Debug` is implemented manually because Windows OVERLAPPED is not Debug.
pub struct ExclusiveOsFileLock {
    file: File,
    #[cfg(windows)]
    overlapped: Box<windows_sys::Win32::System::IO::OVERLAPPED>,
}

impl fmt::Debug for ExclusiveOsFileLock {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ExclusiveOsFileLock")
            .field("file", &self.file)
            .finish()
    }
}

impl ExclusiveOsFileLock {
    /// Open `path` (creating parent dirs) and take a non-blocking exclusive lock.
    pub fn try_acquire(path: &Path) -> Result<Self, ()> {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let file = open_lock_file(path).map_err(|_| ())?;
        Self::try_lock(file).map_err(|_| ())
    }

    /// Open `path` (creating parent dirs) and acquire an exclusive OS file lock,
    /// retrying until `max_wait` elapses. The lockfile is NEVER unlinked; on
    /// drop or process exit/crash, the OS kernel releases the lock automatically
    /// without any age-based stale-takeover race window.
    pub fn acquire(path: &Path, max_wait: Duration) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("cannot create lock dir {}: {}", parent.display(), e))?;
        }
        let mut file = open_lock_file(path)
            .map_err(|e| format!("cannot open lock {}: {}", path.display(), e))?;
        let started = Instant::now();
        let retry_delay = Duration::from_millis(5);
        loop {
            match Self::try_lock(file) {
                Ok(lock) => {
                    let _ = lock.write_pid(std::process::id());
                    return Ok(lock);
                }
                Err(returned_file) => {
                    if started.elapsed() >= max_wait {
                        return Err(format!("timed out waiting for lock {}", path.display()));
                    }
                    file = returned_file;
                    std::thread::sleep(retry_delay);
                }
            }
        }
    }

    #[cfg(unix)]
    fn try_lock(file: File) -> Result<Self, File> {
        use std::os::fd::AsRawFd;
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if rc != 0 {
            return Err(file);
        }
        Ok(Self { file })
    }

    #[cfg(windows)]
    fn try_lock(file: File) -> Result<Self, File> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::HANDLE;
        use windows_sys::Win32::Storage::FileSystem::{
            LockFileEx, LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY,
        };
        use windows_sys::Win32::System::IO::OVERLAPPED;
        let mut overlapped: Box<OVERLAPPED> = Box::new(unsafe { std::mem::zeroed() });
        let handle = file.as_raw_handle() as HANDLE;
        let ok = unsafe {
            LockFileEx(
                handle,
                LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
                0,
                u32::MAX,
                u32::MAX,
                overlapped.as_mut(),
            )
        };
        if ok == 0 {
            return Err(file);
        }
        Ok(Self { file, overlapped })
    }

    #[cfg(not(any(unix, windows)))]
    fn try_lock(file: File) -> Result<Self, File> {
        Err(file)
    }

    #[allow(dead_code)]
    pub fn file(&self) -> &File {
        &self.file
    }

    /// Write the holder PID directly through the already-open locked handle so
    /// Windows mandatory `LockFileEx` never self-collides with `ERROR_LOCK_VIOLATION`.
    pub fn write_pid(&self, pid: u32) -> std::io::Result<()> {
        use std::io::{Seek, SeekFrom, Write};
        let mut f = &self.file;
        f.set_len(0)?;
        f.seek(SeekFrom::Start(0))?;
        f.write_all(format!("{pid}\n").as_bytes())?;
        f.flush()
    }
}

impl Drop for ExclusiveOsFileLock {
    fn drop(&mut self) {
        // Mark the lockfile explicitly released (`0\n`) while still holding the OS lock
        // so TypeScript `file-lock.ts` callers never mistake a long-lived Rust kernel PID
        // left in the never-unlinked lockfile for an actively held lock (DEF-11).
        let _ = self.write_pid(0);
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            unsafe {
                libc::flock(self.file.as_raw_fd(), libc::LOCK_UN);
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::Foundation::HANDLE;
            use windows_sys::Win32::Storage::FileSystem::UnlockFileEx;
            let handle = self.file.as_raw_handle() as HANDLE;
            unsafe {
                let _ = UnlockFileEx(handle, 0, u32::MAX, u32::MAX, self.overlapped.as_mut());
            }
        }
    }
}

fn open_lock_file(path: &Path) -> std::io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
    }
    opts.open(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn isolated_lock_path(name: &str) -> std::path::PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        std::env::temp_dir().join(format!(
            "hz-os-lock-{}-{}-{}",
            name,
            std::process::id(),
            SEQ.fetch_add(1, Ordering::SeqCst)
        ))
    }

    #[test]
    fn exclusive_os_file_lock_blocks_second_holder() {
        let path = isolated_lock_path("exclusive");
        let first = ExclusiveOsFileLock::try_acquire(&path).expect("first acquire");
        let second = ExclusiveOsFileLock::try_acquire(&path);
        assert!(second.is_err(), "{second:?}");
        drop(first);
        let third = ExclusiveOsFileLock::try_acquire(&path).expect("after release");
        drop(third);
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn write_pid_through_locked_handle_succeeds_without_lock_collision() {
        use std::io::{Read, Seek, SeekFrom};
        let path = isolated_lock_path("write-pid");
        let lock = ExclusiveOsFileLock::try_acquire(&path).expect("acquire");
        lock.write_pid(424242).expect("write pid through locked handle");
        lock.write_pid(std::process::id())
            .expect("overwrite shorter/different pid through locked handle");
        let mut f = lock.file();
        f.seek(SeekFrom::Start(0)).expect("seek");
        let mut contents = String::new();
        f.read_to_string(&mut contents).expect("read");
        assert_eq!(contents, format!("{}\n", std::process::id()));
        drop(lock);
        let _ = fs::remove_file(&path);
    }
}
