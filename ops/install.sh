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
    for src in "$ROOT/dist/$bin" "$ROOT/kernel/target/release/$bin"; do
      if [[ -x "$src" ]]; then
        cp "$src" "$PREFIX/$bin"
        chmod +x "$PREFIX/$bin"
        break
      fi
    done
  done
  for pin in "kernel.sha256.$PLATFORM" "kernel.sha256"; do
    for src in "$ROOT/dist/$pin" "$ROOT/kernel/$pin" "$ROOT/$pin"; do
      if [[ -f "$src" ]]; then
        cp "$src" "$PREFIX/$pin"
        break
      fi
    done
  done
else
  ln -sf "$ROOT/bin/hzcode" "$PREFIX/hzcode"
  chmod +x "$PREFIX/hzcode"
fi
echo "Installed hzcode -> $PREFIX/hzcode"
echo "Ensure $PREFIX is on your PATH, then run: hzcode"
