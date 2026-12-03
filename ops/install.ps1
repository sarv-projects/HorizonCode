$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$BinDir = Join-Path $env:LOCALAPPDATA "HorizonCode\bin"
New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
Copy-Item -Force (Join-Path $Root "bin\hzcode.cmd") (Join-Path $BinDir "hzcode.cmd")
Copy-Item -Force (Join-Path $Root "bin\hzcode.ps1") (Join-Path $BinDir "hzcode.ps1")
Write-Host "Installed hzcode launchers to $BinDir"
Write-Host "Add $BinDir to your User PATH, then run: hzcode"
