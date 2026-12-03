<#
.SYNOPSIS
  Builds the Catalase Windows PORTABLE exe (single file, no installer).

.DESCRIPTION
  Same app and backend as the installer, packed as one self-extracting exe
  that runs from any folder or USB stick and needs no admin rights.
  Output: apps\desktop\dist-portable\Catalase-<version>-win-x64-portable.exe

  Notes: the portable build does NOT auto-update (Settings > About says so);
  download the next release instead. Unsigned unless CATALASE_SIGNING is set.

.PARAMETER RebuildBackend
  Rebuild ai-backend.exe even if it exists.
#>
param([switch]$RebuildBackend)
$ErrorActionPreference = 'Stop'

$Root    = Split-Path -Parent $PSScriptRoot
$Desktop = Join-Path $Root 'apps\desktop'

function Step($m) { Write-Host "`n==> $m" -ForegroundColor Cyan }
function Run([string]$cmd) {
  Invoke-Expression $cmd
  if ($LASTEXITCODE -ne 0) { throw "Command failed ($LASTEXITCODE): $cmd" }
}

Step 'Checking Node.js'
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Node.js not found. Install Node 24.x from nodejs.org.' }
Write-Host "Node $(node --version), npm $(npm --version)"

Step 'Preparing the AI backend'
if ($RebuildBackend) { & (Join-Path $PSScriptRoot 'backend-portable.ps1') -Rebuild }
else                 { & (Join-Path $PSScriptRoot 'backend-portable.ps1') }

Set-Location $Desktop
Step 'Installing dependencies (npm ci)'
Run 'npm ci'

Step 'Checking version consistency'
Run 'npm run check:version'

Step 'Building the portable exe (5-10 minutes)'
Run 'npm run build:renderer'
# Separate output folder so the installer's update feed (latest.yml) in dist\ is left alone.
Run 'npx electron-builder --win portable --publish never --config electron-builder.config.js -c.directories.output=dist-portable'

Step 'Done'
$dist = Join-Path $Desktop 'dist-portable'
Get-ChildItem $dist -Filter *.exe | ForEach-Object {
  '{0}  {1:N1} MB  SHA256 {2}' -f $_.Name, ($_.Length / 1MB), (Get-FileHash $_.FullName -Algorithm SHA256).Hash
}
& (Join-Path $PSScriptRoot 'make-checksums.ps1') -Path $dist
Write-Host "`nOutput folder: $dist"
