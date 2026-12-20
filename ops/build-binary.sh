#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST="$ROOT/dist"
mkdir -p "$DIST"
echo "Building standalone hzcode binary via bun build --compile..."
bun build --compile --minify --no-compile-autoload-dotenv "$ROOT/app/src/cli.ts" --outfile "$DIST/hzcode"

KERNEL_RELEASE_DIR="$ROOT/kernel/target/release"
for bin in hz-kernel hz-sandbox-exec hz-pty-daemon; do
  src="$KERNEL_RELEASE_DIR/$bin"
  if [[ ! -f "$src" ]]; then
    echo "ERROR: Missing required Rust binary: $src (build with: cargo build --release --locked --manifest-path kernel/Cargo.toml)" >&2
    exit 1
  fi
  cp "$src" "$DIST/$bin"
  chmod +x "$DIST/$bin"
  echo "Copied: dist/$bin"
done

NATIVES_SRC="$ROOT/natives/target/release/hz-natives"
if [[ -f "$NATIVES_SRC" ]]; then
  cp "$NATIVES_SRC" "$DIST/hz-natives"
  chmod +x "$DIST/hz-natives"
  echo "Copied: dist/hz-natives"
else
  echo "NOTE: Optional accelerator $NATIVES_SRC not built (build with: cargo build --release --locked --manifest-path natives/Cargo.toml)" >&2
fi

PLATFORM="linux"
if [[ "$(uname -s)" == "Darwin" ]]; then
  PLATFORM="darwin"
fi

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_HASH="$(sha256sum "$DIST/hz-kernel" | awk '{print $1}')"
else
  ACTUAL_HASH="$(shasum -a 256 "$DIST/hz-kernel" | awk '{print $1}')"
fi

PIN_DST="$DIST/kernel.sha256.$PLATFORM"
PIN_SRC=""
if [[ -f "$ROOT/kernel/kernel.sha256.$PLATFORM" ]]; then
  PIN_SRC="$ROOT/kernel/kernel.sha256.$PLATFORM"
elif [[ "$PLATFORM" == "linux" && -f "$ROOT/kernel/kernel.sha256" ]]; then
  PIN_SRC="$ROOT/kernel/kernel.sha256"
fi

if [[ -n "$PIN_SRC" ]]; then
  PINNED_HASH="$(awk '{print tolower($1); exit}' "$PIN_SRC")"
  if [[ "$PINNED_HASH" == "$ACTUAL_HASH" ]]; then
    cp "$PIN_SRC" "$PIN_DST"
    echo "Copied: dist/kernel.sha256.$PLATFORM (verified $ACTUAL_HASH)"
  else
    echo "WARNING: Stale $PIN_SRC ($PINNED_HASH != $ACTUAL_HASH); regenerating dist/kernel.sha256.$PLATFORM from built binary" >&2
    printf '%s  hz-kernel\n' "$ACTUAL_HASH" > "$PIN_DST"
    echo "Regenerated: dist/kernel.sha256.$PLATFORM ($ACTUAL_HASH)"
  fi
else
  printf '%s  hz-kernel\n' "$ACTUAL_HASH" > "$PIN_DST"
  echo "Generated: dist/kernel.sha256.$PLATFORM ($ACTUAL_HASH)"
fi

echo "Built: $DIST/hzcode ($(du -h "$DIST/hzcode" | cut -f1))"
