<#
.SYNOPSIS
  Builds the Catalase Windows INSTALLER (NSIS) and the auto-update feed files.

.DESCRIPTION
  1. Builds the AI backend if packages\ai-backend\dist\ai-backend.exe is missing.
  2. npm ci, version check, then electron-builder.
  Output (apps\desktop\dist): Catalase-Setup-<version>.exe, its .blockmap,
  and latest.yml (what the auto-updater reads). Upload all three to the release.

  Needs: Node.js 24.x, and the backend prerequisites (Python 3.12).
  Unsigned unless CATALASE_SIGNING is set (see docs\RELEASING.md); unsigned
  builds show SmartScreen "unknown publisher".

.PARAMETER RebuildBackend
  Rebuild ai-backend.exe even if it exists.
#>
param([switch]$RebuildBackend)
$ErrorActionPreference = 'Stop'

$Root    = Split-Path -Parent $PSScriptRoot
$Desktop = Join-Path $Root 'apps\desktop'
$Backend = Join-Path $Root 'packages\ai-backend\dist\ai-backend.exe'

function Step($m) { Write-Host "`n==> $m" -ForegroundColor Cyan }
function Run([string]$cmd) {
  Invoke-Expression $cmd
  if ($LASTEXITCODE -ne 0) { throw "Command failed ($LASTEXITCODE): $cmd" }
}

Step 'Checking Node.js'
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Node.js not found. Install Node 24.x from nodejs.org.' }
Write-Host "Node $(node --version), npm $(npm --version)"

if ($RebuildBackend -or -not (Test-Path $Backend)) {
  Step 'Building the AI backend'
  & (Join-Path $PSScriptRoot 'backend-windows.ps1')
} else {
  Write-Host "Using existing backend: $Backend"
}

Set-Location $Desktop
Step 'Installing dependencies (npm ci)'
Run 'npm ci'

Step 'Checking version consistency'
Run 'npm run check:version'

Step 'Building the installer (5-10 minutes)'
Run 'npm run dist:win'

Step 'Done'
$dist = Join-Path $Desktop 'dist'
Get-ChildItem $dist -File | Where-Object { $_.Name -match '\.(exe|blockmap|yml)$' -and $_.Name -ne 'builder-debug.yml' } | ForEach-Object {
  $hash = if ($_.Extension -eq '.exe') { (Get-FileHash $_.FullName -Algorithm SHA256).Hash } else { '' }
  '{0}  {1:N1} MB  {2}' -f $_.Name, ($_.Length / 1MB), $hash
}
& (Join-Path $PSScriptRoot 'make-checksums.ps1') -Path $dist
Write-Host "`nOutput folder: $dist"
