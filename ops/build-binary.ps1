$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
$DistDir = Join-Path $RepoRoot "dist"
New-Item -ItemType Directory -Force -Path $DistDir | Out-Null

$BunCmd = Get-Command bun -ErrorAction SilentlyContinue
if ($null -ne $BunCmd) {
  $Bun = $BunCmd.Source
} elseif (Test-Path (Join-Path $HOME ".bun\bin\bun.exe")) {
  $Bun = Join-Path $HOME ".bun\bin\bun.exe"
} else {
  $Bun = "bun"
}

$Entry = Join-Path $RepoRoot "app\src\cli.ts"
$OutFile = Join-Path $DistDir "hzcode.exe"

Write-Host "Building standalone hzcode.exe via bun build --compile..."
# Run from $RepoRoot with relative paths — Bun on Windows hits EPERM when --outfile is an absolute drive path.
Push-Location $RepoRoot
try {
  Remove-Item -Force $OutFile -ErrorAction SilentlyContinue
  & $Bun build --compile --minify --no-compile-autoload-dotenv "app\src\cli.ts" --outfile "dist\hzcode.exe"
  if ($LASTEXITCODE -ne 0) {
    throw "bun build --compile failed with exit code $LASTEXITCODE"
  }
} finally {
  Pop-Location
}

$KernelReleaseDir = Join-Path $RepoRoot "kernel\target\release"
foreach ($bin in @("hz-kernel.exe", "hz-sandbox-exec.exe", "hz-pty-daemon.exe")) {
  $src = Join-Path $KernelReleaseDir $bin
  if (-not (Test-Path $src)) {
    throw "Missing required Rust binary: $src (build with: cargo build --release --locked --manifest-path kernel/Cargo.toml)"
  }
  Copy-Item -Force $src (Join-Path $DistDir $bin)
  Write-Host "Copied: dist\$bin"
}

$NativesSrc = Join-Path $RepoRoot "natives\target\release\hz-natives.exe"
if (Test-Path $NativesSrc) {
  Copy-Item -Force $NativesSrc (Join-Path $DistDir "hz-natives.exe")
  Write-Host "Copied: dist\hz-natives.exe"
} else {
  Write-Host "NOTE: Optional accelerator $NativesSrc not built (build with: cargo build --release --locked --manifest-path natives/Cargo.toml)" -ForegroundColor DarkGray
}

$PinSrc = Join-Path $RepoRoot "kernel\kernel.sha256.win32"
$PinDst = Join-Path $DistDir "kernel.sha256.win32"
$DistKernel = Join-Path $DistDir "hz-kernel.exe"
$ActualHash = (Get-FileHash -Algorithm SHA256 -Path $DistKernel).Hash.ToLowerInvariant()
$Utf8NoBom = [System.Text.UTF8Encoding]::new($false)

if (Test-Path $PinSrc) {
  $PinnedHash = ((Get-Content -Raw -Path $PinSrc).Trim() -split '\s+')[0].ToLowerInvariant()
  if ($PinnedHash -eq $ActualHash) {
    Copy-Item -Force $PinSrc $PinDst
    Write-Host "Copied: dist\kernel.sha256.win32 (verified $ActualHash)"
  } else {
    Write-Warning "Stale kernel\kernel.sha256.win32 ($PinnedHash != $ActualHash); regenerating dist\kernel.sha256.win32 from built binary"
    [System.IO.File]::WriteAllText($PinDst, "$ActualHash  hz-kernel.exe`n", $Utf8NoBom)
    Write-Host "Regenerated: dist\kernel.sha256.win32 ($ActualHash)"
  }
} else {
  [System.IO.File]::WriteAllText($PinDst, "$ActualHash  hz-kernel.exe`n", $Utf8NoBom)
  Write-Host "Generated: dist\kernel.sha256.win32 ($ActualHash)"
}

$SizeMB = [Math]::Round((Get-Item $OutFile).Length / 1MB, 2)
Write-Host "Built: $OutFile (${SizeMB} MB)"
