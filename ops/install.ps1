$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$BinDir = if ($env:HZ_INSTALL_DIR) { $env:HZ_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "HorizonCode\bin" }
New-Item -ItemType Directory -Force -Path $BinDir | Out-Null

$DistDir = Join-Path $RepoRoot "dist"
$ExePath = Join-Path $DistDir "hzcode.exe"

if (Test-Path $ExePath) {
  Copy-Item -Force $ExePath (Join-Path $BinDir "hzcode.exe")
  foreach ($artifact in @("hz-kernel.exe", "hz-sandbox-exec.exe", "hz-pty-daemon.exe", "kernel.sha256.win32")) {
    $candidates = @(
      (Join-Path $DistDir $artifact),
      (Join-Path $RepoRoot "kernel\target\release\$artifact"),
      (Join-Path $RepoRoot "kernel\$artifact"),
      (Join-Path $RepoRoot $artifact)
    )
    $src = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
    if ($src) {
      Copy-Item -Force $src (Join-Path $BinDir $artifact)
    } else {
      Write-Warning "Companion artifact '$artifact' not found; skipping (runtime trust/sandbox features may be degraded)."
    }
  }
  foreach ($nativesSrc in @((Join-Path $DistDir "hz-natives.exe"), (Join-Path $RepoRoot "natives\target\release\hz-natives.exe"))) {
    if (Test-Path $nativesSrc) {
      Copy-Item -Force $nativesSrc (Join-Path $BinDir "hz-natives.exe")
      break
    }
  }
  $installedKernel = Join-Path $BinDir "hz-kernel.exe"
  $installedPin = Join-Path $BinDir "kernel.sha256.win32"
  if ((Test-Path $installedKernel) -and (Test-Path $installedPin)) {
    $expectedLine = (Get-Content -Path $installedPin -TotalCount 1).Trim()
    $expectedHash = ($expectedLine -split '\s+')[0].ToLowerInvariant()
    $actualHash = (Get-FileHash -Algorithm SHA256 -Path $installedKernel).Hash.ToLowerInvariant()
    if ($expectedHash -ne $actualHash) {
      throw "Kernel SHA-256 mismatch: installed hz-kernel.exe ($actualHash) does not match kernel.sha256.win32 ($expectedHash)"
    }
  }
  Write-Host "Installed standalone hzcode binaries -> $BinDir" -ForegroundColor Cyan
} else {
  $CmdShim = @"
@echo off
rem HorizonCode Windows launcher — checkout-bound shim preserving --no-env-file
setlocal
set "ROOT=$RepoRoot"
set "BUN_CMD=bun"
where bun >nul 2>nul
if errorlevel 1 (
  if exist "%USERPROFILE%\.bun\bin\bun.exe" (
    set "BUN_CMD=%USERPROFILE%\.bun\bin\bun.exe"
  )
)
if not defined HZ_TUI_MODE set "HZ_TUI_MODE=studio"
"%BUN_CMD%" --no-env-file run "%ROOT%\app\src\cli.ts" %*
exit /b %ERRORLEVEL%
"@
  $Ps1Shim = @"
#!/usr/bin/env pwsh
# HorizonCode PowerShell launcher — checkout-bound shim preserving --no-env-file
`$ErrorActionPreference = "Stop"
`$Root = "$RepoRoot"
`$BunCmd = Get-Command bun -ErrorAction SilentlyContinue
if (`$null -ne `$BunCmd) {
  `$Bun = `$BunCmd.Source
} elseif (Test-Path (Join-Path `$HOME ".bun\bin\bun.exe")) {
  `$Bun = Join-Path `$HOME ".bun\bin\bun.exe"
} else {
  `$Bun = "bun"
}
if (-not `$env:HZ_TUI_MODE) {
  `$env:HZ_TUI_MODE = "studio"
}
& `$Bun --no-env-file run (Join-Path `$Root "app\src\cli.ts") @args
exit `$LASTEXITCODE
"@
  Set-Content -Path (Join-Path $BinDir "hzcode.cmd") -Value $CmdShim -Encoding ASCII
  [System.IO.File]::WriteAllText((Join-Path $BinDir "hzcode.ps1"), "$Ps1Shim`n", [System.Text.UTF8Encoding]::new($false))
  Write-Host "Installed checkout-bound hzcode launchers -> $BinDir (repo: $RepoRoot)" -ForegroundColor Cyan
}

# Automatically add $BinDir to User PATH if not already present (idempotent)
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
$pathEntries = @()
if ($userPath) {
  $pathEntries = $userPath -split ';' | Where-Object { $_ -and $_.Trim() -ne "" }
}
$normalizedBin = $BinDir.TrimEnd('\')
$alreadyOnPath = $pathEntries | Where-Object { $_.TrimEnd('\') -ieq $normalizedBin }
if (-not $alreadyOnPath) {
  $newUserPath = if ($userPath) { "$userPath;$BinDir" } else { $BinDir }
  [Environment]::SetEnvironmentVariable("Path", $newUserPath, "User")
  Write-Host "Added $BinDir to your User PATH." -ForegroundColor Green
} else {
  Write-Host "$BinDir is already on your User PATH." -ForegroundColor DarkGray
}

# Also expose in the current shell session
if (($env:Path -split ';' | Where-Object { $_.TrimEnd('\') -ieq $normalizedBin }).Count -eq 0) {
  $env:Path = "$BinDir;$env:Path"
}

Write-Host ""
Write-Host "HorizonCode is ready! Open a new terminal (or use this one) and run:" -ForegroundColor Green
Write-Host "  hzcode --version   # Verify installation"
Write-Host "  hzcode --help      # View all commands & flags"
Write-Host "  hzcode doctor      # Check kernel pin & sandbox health"
Write-Host "  hzcode login       # Connect an LLM provider"
Write-Host "  hzcode             # Launch the interactive TUI"
