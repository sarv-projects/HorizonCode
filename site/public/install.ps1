# HorizonCode (hzcode) Windows Installer
#
# Environment overrides:
#   $env:HZ_VERSION      — install a specific release tag (e.g. "v0.1.0")
#   $env:HZ_INSTALL_DIR  — custom binary directory (default: %LOCALAPPDATA%\HorizonCode\bin)
#   $env:HZ_FROM_SOURCE  — set to "1" to force building from source

$ErrorActionPreference = "Stop"

$Repo = "sarv-projects/HorizonCode"
$GhBase = "https://github.com/" + $Repo
$GhApiLatest = "https://" + "api.github.com/repos/" + $Repo + "/releases/latest"
$BinDir = if ($env:HZ_INSTALL_DIR) { $env:HZ_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "HorizonCode\bin" }
$SrcDir = Join-Path $env:LOCALAPPDATA "HorizonCode\src"
$Target = "windows-x64"

function Add-ToUserPath([string]$Dir) {
  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  $entries = @()
  if ($userPath) {
    $entries = $userPath -split ';' | Where-Object { $_ -and $_.Trim() -ne "" }
  }
  $norm = $Dir.TrimEnd('\')
  if (-not ($entries | Where-Object { $_.TrimEnd('\') -ieq $norm })) {
    $newPath = if ($userPath) { "$userPath;$Dir" } else { $Dir }
    [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
    Write-Host "Added $Dir to your User PATH." -ForegroundColor Green
  }
  if (($env:Path -split ';' | Where-Object { $_.TrimEnd('\') -ieq $norm }).Count -eq 0) {
    $env:Path = "$Dir;$env:Path"
  }
}

function Install-FromRelease([string]$Tag) {
  $archiveName = "hzcode-$Tag-$Target.zip"
  $downloadUrl = "$GhBase/releases/download/$Tag/$archiveName"
  $sumsUrl = "$GhBase/releases/download/$Tag/SHA256SUMS.txt"

  $tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("hzcode-install-" + [System.Guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Force -Path $tmpDir, $BinDir | Out-Null

  try {
    $archivePath = Join-Path $tmpDir $archiveName
    $sumsPath = Join-Path $tmpDir "SHA256SUMS.txt"

    Write-Host "Downloading HorizonCode $Tag ($Target)..." -ForegroundColor Cyan
    Invoke-WebRequest -Uri $downloadUrl -OutFile $archivePath -UseBasicParsing

    try {
      Invoke-WebRequest -Uri $sumsUrl -OutFile $sumsPath -UseBasicParsing
      $expectedLine = Get-Content $sumsPath | Where-Object { $_ -match "\s+$([regex]::Escape($archiveName))$" } | Select-Object -First 1
      if ($expectedLine) {
        $expectedHash = ($expectedLine.Trim() -split '\s+')[0].ToLowerInvariant()
        $actualHash = (Get-FileHash -Algorithm SHA256 -Path $archivePath).Hash.ToLowerInvariant()
        if ($expectedHash -ne $actualHash) {
          throw "SHA-256 verification failed for $archiveName (expected $expectedHash, got $actualHash)"
        }
        Write-Host "Verified SHA-256 checksum." -ForegroundColor Green
      }
    } catch {
      Write-Warning "Could not verify SHA256SUMS.txt: $_"
    }

    $extractDir = Join-Path $tmpDir "extract"
    Expand-Archive -Path $archivePath -DestinationPath $extractDir -Force

    foreach ($file in @("hzcode.exe", "hz-kernel.exe", "hz-sandbox-exec.exe", "hz-pty-daemon.exe", "kernel.sha256.win32", "LICENSE", "NOTICE")) {
      $src = Join-Path $extractDir $file
      if (Test-Path $src) {
        Copy-Item -Force $src (Join-Path $BinDir $file)
      }
    }

    Add-ToUserPath $BinDir
    Write-Host "Installed HorizonCode $Tag -> $BinDir" -ForegroundColor Cyan
  } finally {
    Remove-Item -Recurse -Force $tmpDir -ErrorAction SilentlyContinue
  }
}

function Install-FromSource {
  Write-Host "Building HorizonCode standalone binaries from source..." -ForegroundColor Cyan
  foreach ($cmd in @("git", "cargo", "bun")) {
    if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
      throw "Required tool '$cmd' not found on PATH. Install Bun (https://bun.sh), Rust (https://rustup.rs), and Git, then retry."
    }
  }

  if (Test-Path (Join-Path $SrcDir ".git")) {
    Write-Host "Updating source checkout in $SrcDir..."
    git -C $SrcDir pull --ff-only
  } else {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $SrcDir) | Out-Null
    git clone "$GhBase.git" $SrcDir
  }

  Push-Location $SrcDir
  try {
    Push-Location kernel
    cargo build --release --locked --bin hz-kernel --bin hz-sandbox-exec --bin hz-pty-daemon
    Pop-Location

    Push-Location app
    bun install
    Pop-Location

    $env:HZ_INSTALL_DIR = $BinDir
    & (Join-Path $SrcDir "ops\build-binary.ps1")
    & (Join-Path $SrcDir "ops\install.ps1")
  } finally {
    Pop-Location
  }
}

$installed = $false
if ($env:HZ_FROM_SOURCE -ne "1") {
  $tag = $env:HZ_VERSION
  if (-not $tag) {
    try {
      $rel = Invoke-RestMethod -Uri $GhApiLatest -Headers @{ "User-Agent" = "hzcode-installer" }
      if ($rel -and $rel.tag_name) {
        $tag = $rel.tag_name
      }
    } catch {
      $tag = $null
    }
  }

  if ($tag) {
    try {
      Install-FromRelease $tag
      $installed = $true
    } catch {
      Write-Warning "Prebuilt release download failed ($_). Falling back to source build..."
    }
  } else {
    Write-Host "No prebuilt GitHub Release tag found yet — building standalone binaries from source." -ForegroundColor Yellow
  }
}

if (-not $installed) {
  Install-FromSource
} else {
  Write-Host ""
  Write-Host "HorizonCode is ready! Open a new terminal (or use this one) and run:" -ForegroundColor Green
  Write-Host "  hzcode --version   # Verify installation"
  Write-Host "  hzcode --help      # View all commands & flags"
  Write-Host "  hzcode doctor      # Check kernel pin & sandbox health"
  Write-Host "  hzcode login       # Connect an LLM provider"
  Write-Host "  hzcode             # Launch the interactive TUI"
}
