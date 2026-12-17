# Optional PATH helper for WSL when system GCC is missing.
# If /usr/bin/gcc exists (build-essential), use the system toolchain only.
if [ -x /usr/bin/gcc ]; then
  : # system cc/gcc/ar — do not prepend conda wrappers
else
  export PATH="${HOME}/.local/bin:${HOME}/.local/miniforge3/bin:${PATH}"
fi

# Repo-local helper binaries (when this file is sourced from a checkout).
_HZ_REPO="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." 2>/dev/null && pwd)"
if [ -n "$_HZ_REPO" ]; then
  if [ -x "$_HZ_REPO/kernel/target/release/hz-sandbox-exec" ]; then
    export HZ_SANDBOX_EXEC_BIN="$_HZ_REPO/kernel/target/release/hz-sandbox-exec"
  fi
  if [ -x "$_HZ_REPO/natives/target/release/hz-natives" ]; then
    export HZ_NATIVES_BIN="$_HZ_REPO/natives/target/release/hz-natives"
  fi
fi
unset _HZ_REPO