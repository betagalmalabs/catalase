<#
.SYNOPSIS
  Backend for the Windows PORTABLE desktop build.

.DESCRIPTION
  The portable app is the same Windows app in a single self-extracting exe,
  so it bundles the same ai-backend.exe. This script reuses it when it
  already exists and builds it (via backend-windows.ps1) when it does not.

.PARAMETER Rebuild
  Rebuild the backend even if dist\ai-backend.exe exists.
#>
param([switch]$Rebuild)
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$exe  = Join-Path $Root 'packages\ai-backend\dist\ai-backend.exe'

if ($Rebuild -or -not (Test-Path $exe)) {
  & (Join-Path $PSScriptRoot 'backend-windows.ps1')   # throws on failure
} else {
  Write-Host "Reusing existing backend: $exe (use -Rebuild to rebuild)"
}
