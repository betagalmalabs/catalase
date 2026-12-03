<#
.SYNOPSIS
  Builds the Catalase Windows INSTALLER (NSIS) and the auto-update feed files.

.DESCRIPTION
  1. Builds the AI backend if packages\ai-backend\dist\ai-backend.exe is missing or older than the backend source.
  2. npm ci, version check, then electron-builder (which writes to apps\desktop\dist, its own scratch folder).
  3. Copies ONLY the release files into release\out\windows (or -OutDir):
       Catalase-<version>-win-x64-setup.exe, its .blockmap, the update feed (alpha.yml / latest.yml),
     then writes SHA256SUMS.txt there. electron-builder's unpacked app and debug files stay behind.

  Needs: Node.js 24.x, and the backend prerequisites (Python 3.12).
  Unsigned unless CATALASE_SIGNING is set (see docs\RELEASING.md); unsigned
  builds show SmartScreen "unknown publisher".

  Official builds: set CATALASE_GATE_URL (https://<gate>) first so the app is built with its update feed.
  Unset = a build with no update feed.

.PARAMETER RebuildBackend
  Force a rebuild of ai-backend.exe (it is rebuilt automatically when missing or older than the source).

.PARAMETER OutDir
  Where the release files go. Default: <repo>\release\out\windows.
#>
param(
  [switch]$RebuildBackend,
  [string]$OutDir
)
$ErrorActionPreference = 'Stop'
$StartDir = (Get-Location).Path   # the build changes directory; put the caller back afterwards

$Root    = Split-Path -Parent $PSScriptRoot
$Desktop = Join-Path $Root 'apps\desktop'
$Backend = Join-Path $Root 'packages\ai-backend\dist\ai-backend.exe'
if (-not $OutDir) { $OutDir = Join-Path $Root 'release\out\windows' }

function Step($m) { Write-Host "`n==> $m" -ForegroundColor Cyan }
function Run([string]$cmd) {
  Invoke-Expression $cmd
  if ($LASTEXITCODE -ne 0) { throw "Command failed ($LASTEXITCODE): $cmd" }
}

try {
Step 'Checking Node.js'
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Node.js not found. Install Node 24.x from nodejs.org.' }
Write-Host "Node $(node --version), npm $(npm --version)"

# A leftover ai-backend.exe from before the last backend code change would ship
# the OLD backend inside a NEW app, so rebuild when any source file is newer.
$BackendStale = $false
if (Test-Path $Backend) {
  $built = (Get-Item $Backend).LastWriteTimeUtc
  $newer = Get-ChildItem (Join-Path $Root 'packages\ai-backend') -Recurse -File -Include *.py,*.spec,requirements*.txt -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -notmatch '\\(dist|build|tests|\.venv|venv|__pycache__)\\' -and $_.LastWriteTimeUtc -gt $built } |
    Select-Object -First 1
  if ($newer) { $BackendStale = $true; Write-Host "ai-backend.exe is older than $($newer.Name); rebuilding it." }
}
if ($RebuildBackend -or $BackendStale -or -not (Test-Path $Backend)) {
  Step 'Building the AI backend'
  & (Join-Path $PSScriptRoot 'backend-windows.ps1')
} else {
  Write-Host "Using existing backend: $Backend (up to date with the source)"
}
# electron-builder bundles exactly this file (extraResources in electron-builder.config.js).
if (-not (Test-Path $Backend)) { throw "The AI backend was not produced at $Backend" }

if ($env:CATALASE_GATE_URL) { $env:CATALASE_UPDATE_URL = $env:CATALASE_GATE_URL.TrimEnd('/') + '/v1/updates' }

Set-Location $Desktop
Step 'Installing dependencies (npm ci)'
Run 'npm ci'

Step 'Checking version consistency'
Run 'npm run check:version'

Step 'Building the installer (5-10 minutes)'
Run 'npm run dist:win'

Step 'Collecting release files'
$dist = Join-Path $Desktop 'dist'
$version = (Get-Content (Join-Path $Desktop 'package.json') -Raw | ConvertFrom-Json).version
# Only this version's installer + blockmap, and the update feed. Older installers left in dist\ are ignored.
$files = Get-ChildItem $dist -File | Where-Object {
  ($_.Name -like "Catalase-$version-win-*.exe") -or ($_.Name -like "Catalase-$version-win-*.exe.blockmap") -or
  ($_.Extension -eq '.yml' -and $_.Name -ne 'builder-debug.yml' -and $_.Name -ne 'builder-effective-config.yaml')
}
if (-not ($files | Where-Object { $_.Extension -eq '.exe' })) { throw "No Catalase-$version-win-x64-setup.exe found in $dist - did the build fail?" }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$files | Copy-Item -Destination $OutDir -Force

Step 'Done'
Get-ChildItem $OutDir -File | Where-Object { $_.Name -match '\.(exe|blockmap|yml)$' } | ForEach-Object {
  $hash = if ($_.Extension -eq '.exe') { (Get-FileHash $_.FullName -Algorithm SHA256).Hash } else { '' }
  '{0}  {1:N1} MB  {2}' -f $_.Name, ($_.Length / 1MB), $hash
}
& (Join-Path $PSScriptRoot 'make-checksums.ps1') -Path $OutDir
Write-Host "`nRelease files: $OutDir"
Write-Host "AI backend used: $Backend"
} finally { Set-Location $StartDir }
