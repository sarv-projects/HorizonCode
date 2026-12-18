#!/usr/bin/env bash
set -euo pipefail
PREFIX="${HZ_PREFIX:-$HOME/.local/bin}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
mkdir -p "$PREFIX"
if [[ -x "$ROOT/dist/hzcode" ]]; then
  cp "$ROOT/dist/hzcode" "$PREFIX/hzcode"
  chmod +x "$PREFIX/hzcode"
  PLATFORM="linux"
  if [[ "$(uname -s)" == "Darwin" ]]; then PLATFORM="darwin"; fi
  for bin in hz-kernel hz-sandbox-exec hz-pty-daemon; do
    BIN_COPIED=0
    for src in "$ROOT/dist/$bin" "$ROOT/kernel/target/release/$bin"; do
      if [[ -x "$src" ]]; then
        cp "$src" "$PREFIX/$bin"
        chmod +x "$PREFIX/$bin"
        BIN_COPIED=1
        break
      fi
    done
    if [[ "$BIN_COPIED" -eq 0 ]]; then
      echo "WARNING: companion binary '$bin' not found; skipping (runtime trust/sandbox features may be degraded)." >&2
    fi
  done
  PIN_COPIED=0
  for src in "$ROOT/dist/kernel.sha256.$PLATFORM" "$ROOT/kernel/kernel.sha256.$PLATFORM" "$ROOT/kernel.sha256.$PLATFORM"; do
    if [[ -f "$src" ]]; then
      cp "$src" "$PREFIX/kernel.sha256.$PLATFORM"
      PIN_COPIED=1
      break
    fi
  done
  if [[ "$PIN_COPIED" -eq 0 && "$PLATFORM" == "linux" ]]; then
    for src in "$ROOT/dist/kernel.sha256" "$ROOT/kernel/kernel.sha256" "$ROOT/kernel.sha256"; do
      if [[ -f "$src" ]]; then
        cp "$src" "$PREFIX/kernel.sha256"
        PIN_COPIED=1
        break
      fi
    done
  fi
  if [[ "$PIN_COPIED" -eq 0 ]]; then
    echo "WARNING: platform kernel pin 'kernel.sha256.$PLATFORM' not found; skipping (kernel pin verification may fail closed)." >&2
  fi
else
  ln -sf "$ROOT/bin/hzcode" "$PREFIX/hzcode"
  chmod +x "$PREFIX/hzcode"
fi
echo "Installed hzcode -> $PREFIX/hzcode"
echo "Ensure $PREFIX is on your PATH, then run: hzcode"
