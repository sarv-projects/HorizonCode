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
& $Bun build --compile --minify --no-compile-autoload-dotenv $Entry --outfile $OutFile
if ($LASTEXITCODE -ne 0) {
  throw "bun build --compile failed with exit code $LASTEXITCODE"
}

$KernelReleaseDir = Join-Path $RepoRoot "kernel\target\release"
foreach ($bin in @("hz-kernel.exe", "hz-sandbox-exec.exe", "hz-pty-daemon.exe")) {
  $src = Join-Path $KernelReleaseDir $bin
  if (Test-Path $src) {
    Copy-Item -Force $src (Join-Path $DistDir $bin)
    Write-Host "Copied: dist\$bin"
  } else {
    Write-Warning "Missing Rust binary: $src (build with: cargo build --release --locked --manifest-path kernel/Cargo.toml)"
  }
}

$PinSrc = Join-Path $RepoRoot "kernel\kernel.sha256.win32"
$PinDst = Join-Path $DistDir "kernel.sha256.win32"
$DistKernel = Join-Path $DistDir "hz-kernel.exe"
if (Test-Path $PinSrc) {
  Copy-Item -Force $PinSrc $PinDst
  Write-Host "Copied: dist\kernel.sha256.win32"
} elseif (Test-Path $DistKernel) {
  $Hash = (Get-FileHash -Algorithm SHA256 -Path $DistKernel).Hash.ToLowerInvariant()
  $Utf8NoBom = New-Object System.Text.UTF8Encoding $false
  [System.IO.File]::WriteAllText($PinDst, "$Hash  hz-kernel.exe`n", $Utf8NoBom)
  Write-Host "Generated: dist\kernel.sha256.win32 ($Hash)"
} else {
  Write-Warning "Skipped dist\kernel.sha256.win32: neither kernel\kernel.sha256.win32 nor dist\hz-kernel.exe exists"
}

$SizeMB = [Math]::Round((Get-Item $OutFile).Length / 1MB, 2)
Write-Host "Built: $OutFile (${SizeMB} MB)"
