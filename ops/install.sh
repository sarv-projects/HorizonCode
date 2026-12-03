#!/usr/bin/env bash
set -euo pipefail
PREFIX="${HZ_PREFIX:-$HOME/.local/bin}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
mkdir -p "$PREFIX"
if [[ -x "$ROOT/dist/hzcode" ]]; then
  cp "$ROOT/dist/hzcode" "$PREFIX/hzcode"
else
  ln -sf "$ROOT/bin/hzcode" "$PREFIX/hzcode"
fi
chmod +x "$PREFIX/hzcode"
echo "Installed hzcode -> $PREFIX/hzcode"
echo "Ensure $PREFIX is on your PATH, then run: hzcode"
