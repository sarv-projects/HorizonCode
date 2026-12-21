#!/usr/bin/env bash
# HorizonCode (hzcode) macOS / Linux / WSL Installer
#
# Environment overrides:
#   HZ_VERSION      — install a specific release tag (e.g. "v0.1.0")
#   HZ_PREFIX       — custom binary directory (default: ~/.local/bin)
#   HZ_FROM_SOURCE  — set to "1" to force building from source

set -euo pipefail

REPO="sarv-projects/HorizonCode"
GH_BASE="https://github.com/${REPO}"
GH_API_LATEST="https://""api.github.com/repos/${REPO}/releases/latest"
PREFIX="${HZ_PREFIX:-$HOME/.local/bin}"
SRC_DIR="${HZ_SRC_DIR:-$HOME/.hzcode/src}"

OS="$(uname -s)"
ARCH="$(uname -m)"

case "$OS" in
  Linux)
    PLATFORM="linux"
    TARGET="linux-x64"
    ;;
  Darwin)
    PLATFORM="darwin"
    if [[ "$ARCH" == "arm64" || "$ARCH" == "aarch64" ]]; then
      TARGET="darwin-arm64"
    else
      TARGET="darwin-x64"
    fi
    ;;
  *)
    echo "Unsupported OS: $OS. On Windows, run the PowerShell installer (install.ps1)." >&2
    exit 1
    ;;
esac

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

ensure_path() {
  if [[ ":$PATH:" != *":$PREFIX:"* ]]; then
    local shell_name
    shell_name="$(basename "${SHELL:-sh}")"
    case "$shell_name" in
      zsh) add_to_path_file "$HOME/.zshrc" "export PATH=\"$PREFIX:\$PATH\"" ;;
      bash)
        if [[ -f "$HOME/.bashrc" ]]; then
          add_to_path_file "$HOME/.bashrc" "export PATH=\"$PREFIX:\$PATH\""
        else
          add_to_path_file "$HOME/.profile" "export PATH=\"$PREFIX:\$PATH\""
        fi
        ;;
      fish) add_to_path_file "$HOME/.config/fish/config.fish" "fish_add_path \"$PREFIX\"" ;;
      *) add_to_path_file "$HOME/.profile" "export PATH=\"$PREFIX:\$PATH\"" ;;
    esac
  fi
}

install_from_release() {
  local tag="$1"
  local archive="hzcode-${tag}-${TARGET}.tar.gz"
  local url="${GH_BASE}/releases/download/${tag}/${archive}"
  local sums_url="${GH_BASE}/releases/download/${tag}/SHA256SUMS.txt"
  local tmp_dir
  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "$tmp_dir"' RETURN

  echo "Downloading HorizonCode ${tag} (${TARGET})..."
  curl -fsSL "$url" -o "$tmp_dir/$archive"

  if curl -fsSL "$sums_url" -o "$tmp_dir/SHA256SUMS.txt" 2>/dev/null; then
    local expected actual
    expected="$(awk -v f="$archive" '$2 == f {print tolower($1); exit}' "$tmp_dir/SHA256SUMS.txt")"
    if [[ -n "$expected" ]]; then
      if command -v sha256sum >/dev/null 2>&1; then
        actual="$(sha256sum "$tmp_dir/$archive" | awk '{print tolower($1)}')"
      else
        actual="$(shasum -a 256 "$tmp_dir/$archive" | awk '{print tolower($1)}')"
      fi
      if [[ "$expected" != "$actual" ]]; then
        echo "ERROR: SHA-256 verification failed for $archive (expected $expected, got $actual)" >&2
        return 1
      fi
      echo "Verified SHA-256 checksum."
    fi
  fi

  mkdir -p "$PREFIX" "$tmp_dir/extract"
  tar -xzf "$tmp_dir/$archive" -C "$tmp_dir/extract"
  for bin in hzcode hz-kernel hz-sandbox-exec hz-pty-daemon; do
    if [[ -f "$tmp_dir/extract/$bin" ]]; then
      cp "$tmp_dir/extract/$bin" "$PREFIX/$bin"
      chmod +x "$PREFIX/$bin"
    fi
  done
  if [[ -f "$tmp_dir/extract/kernel.sha256.$PLATFORM" ]]; then
    cp "$tmp_dir/extract/kernel.sha256.$PLATFORM" "$PREFIX/kernel.sha256.$PLATFORM"
  fi
  ensure_path
  echo "Installed HorizonCode ${tag} -> $PREFIX"
}

install_from_source() {
  echo "Building HorizonCode standalone binaries from source..."
  for cmd in git cargo bun; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      echo "ERROR: '$cmd' is required to build from source. Install Bun (https://bun.sh), Rust (https://rustup.rs), and git, then retry." >&2
      exit 1
    fi
  done

  if [[ -d "$SRC_DIR/.git" ]]; then
    echo "Updating source checkout in $SRC_DIR..."
    git -C "$SRC_DIR" pull --ff-only
  else
    mkdir -p "$(dirname "$SRC_DIR")"
    git clone "${GH_BASE}.git" "$SRC_DIR"
  fi

  (cd "$SRC_DIR/kernel" && cargo build --release --locked --bin hz-kernel --bin hz-sandbox-exec --bin hz-pty-daemon)
  (cd "$SRC_DIR/app" && bun install)
  (unset BASH_ENV; cd "$SRC_DIR" && bash "$SRC_DIR/ops/build-binary.sh" && HZ_PREFIX="$PREFIX" bash "$SRC_DIR/ops/install.sh")
}

INSTALLED=0
if [[ "${HZ_FROM_SOURCE:-0}" != "1" ]]; then
  TAG="${HZ_VERSION:-}"
  if [[ -z "$TAG" ]]; then
    TAG="$(curl -fsSL -H "User-Agent: hzcode-installer" "$GH_API_LATEST" 2>/dev/null \
      | sed -n 's/.*"tag_name":[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1 || true)"
  fi
  if [[ -n "$TAG" ]]; then
    if install_from_release "$TAG"; then
      INSTALLED=1
    else
      echo "WARNING: Prebuilt release download failed; falling back to source build..." >&2
    fi
  else
    echo "No prebuilt GitHub Release tag found yet — building standalone binaries from source."
  fi
fi

if [[ "$INSTALLED" -eq 0 ]]; then
  install_from_source
else
  cat <<EOF

HorizonCode is ready! Restart your shell (or run: export PATH="$PREFIX:\$PATH") and run:
  hzcode --version   # Verify installation
  hzcode --help      # View all commands & flags
  hzcode doctor      # Check kernel pin & sandbox health
  hzcode login       # Connect an LLM provider
  hzcode             # Launch the interactive TUI
EOF
fi
