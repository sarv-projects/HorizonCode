#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
mkdir -p "$ROOT/dist"
echo "Building standalone hzcode binary via bun build --compile..."
bun build --compile --minify --no-compile-autoload-dotenv "$ROOT/app/src/cli.ts" --outfile "$ROOT/dist/hzcode"
echo "Built: $ROOT/dist/hzcode ($(du -h "$ROOT/dist/hzcode" | cut -f1))"
