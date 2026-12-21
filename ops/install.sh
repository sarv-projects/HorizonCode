#!/usr/bin/env bash
set -euo pipefail

PREFIX="${HZ_PREFIX:-$HOME/.local/bin}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
mkdir -p "$PREFIX"

if [[ -x "$ROOT/dist/hzcode" ]]; then
  cp "$ROOT/dist/hzcode" "$PREFIX/.hzcode.tmp.$$"
  chmod +x "$PREFIX/.hzcode.tmp.$$"
  mv -f "$PREFIX/.hzcode.tmp.$$" "$PREFIX/hzcode"
  PLATFORM="linux"
  if [[ "$(uname -s)" == "Darwin" ]]; then PLATFORM="darwin"; fi
  for bin in hz-kernel hz-sandbox-exec hz-pty-daemon; do
    BIN_COPIED=0
    for src in "$ROOT/dist/$bin" "$ROOT/kernel/target/release/$bin"; do
      if [[ -x "$src" ]]; then
        cp "$src" "$PREFIX/.${bin}.tmp.$$"
        chmod +x "$PREFIX/.${bin}.tmp.$$"
        mv -f "$PREFIX/.${bin}.tmp.$$" "$PREFIX/$bin"
        BIN_COPIED=1
        break
      fi
    done
    if [[ "$BIN_COPIED" -eq 0 ]]; then
      echo "WARNING: companion binary '$bin' not found; skipping (runtime trust/sandbox features may be degraded)." >&2
    fi
  done
  for src in "$ROOT/dist/hz-natives" "$ROOT/natives/target/release/hz-natives"; do
    if [[ -x "$src" ]]; then
      cp "$src" "$PREFIX/hz-natives"
      chmod +x "$PREFIX/hz-natives"
      break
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
  else
    PIN_FILE="$PREFIX/kernel.sha256.$PLATFORM"
    if [[ ! -f "$PIN_FILE" && -f "$PREFIX/kernel.sha256" ]]; then
      PIN_FILE="$PREFIX/kernel.sha256"
    fi
    if [[ -x "$PREFIX/hz-kernel" && -f "$PIN_FILE" ]]; then
      EXPECTED_HASH="$(head -n 1 "$PIN_FILE" | awk '{print tolower($1)}')"
      if command -v sha256sum >/dev/null 2>&1; then
        ACTUAL_HASH="$(sha256sum "$PREFIX/hz-kernel" | awk '{print tolower($1)}')"
      elif command -v shasum >/dev/null 2>&1; then
        ACTUAL_HASH="$(shasum -a 256 "$PREFIX/hz-kernel" | awk '{print tolower($1)}')"
      else
        ACTUAL_HASH=""
      fi
      if [[ -n "$ACTUAL_HASH" && "$EXPECTED_HASH" != "$ACTUAL_HASH" ]]; then
        echo "ERROR: Kernel SHA-256 mismatch: installed hz-kernel ($ACTUAL_HASH) does not match $PIN_FILE ($EXPECTED_HASH)" >&2
        exit 1
      fi
    fi
  fi
  echo "Installed standalone hzcode binaries -> $PREFIX"
else
  ln -sf "$ROOT/bin/hzcode" "$PREFIX/hzcode"
  chmod +x "$PREFIX/hzcode"
  echo "Installed hzcode launcher -> $PREFIX/hzcode"
fi

# Automatically add $PREFIX to shell PATH if missing (idempotent)
add_to_path_file() {
  local rc_file="$1"
  local export_line="$2"
  if [[ -f "$rc_file" ]] && grep -Fq "$PREFIX" "$rc_file" 2>/dev/null; then
    return 0
  fi
  mkdir -p "$(dirname "$rc_file")"
  printf '\n# HorizonCode CLI\n%s\n' "$export_line" >> "$rc_file"
  echo "Added $PREFIX to $rc_file"
}

if [[ ":$PATH:" != *":$PREFIX:"* ]]; then
  SHELL_NAME="$(basename "${SHELL:-sh}")"
  case "$SHELL_NAME" in
    zsh)
      add_to_path_file "$HOME/.zshrc" "export PATH=\"$PREFIX:\$PATH\""
      ;;
    bash)
      if [[ -f "$HOME/.bashrc" ]]; then
        add_to_path_file "$HOME/.bashrc" "export PATH=\"$PREFIX:\$PATH\""
      else
        add_to_path_file "$HOME/.profile" "export PATH=\"$PREFIX:\$PATH\""
      fi
      ;;
    fish)
      add_to_path_file "$HOME/.config/fish/config.fish" "fish_add_path \"$PREFIX\""
      ;;
    *)
      add_to_path_file "$HOME/.profile" "export PATH=\"$PREFIX:\$PATH\""
      ;;
  esac
fi

cat <<EOF

HorizonCode is ready! Restart your shell (or run: export PATH="$PREFIX:\$PATH") and run:
  hzcode --version   # Verify installation
  hzcode --help      # View all commands & flags
  hzcode doctor      # Check kernel pin & sandbox health
  hzcode login       # Connect an LLM provider
  hzcode             # Launch the interactive TUI
EOF
