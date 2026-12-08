<#
.SYNOPSIS
  Installs Catalase from the setup exe, for use in CI or a clean local re-test.
.NOTES
  Confirmed 2026-09-03 (documents/Findings.md): this is an NSIS installer
  (Nullsoft Install System v3.04) with requestedExecutionLevel="asInvoker", so /S is the
  correct silent flag. Despite that manifest, running it non-interactively on this machine
  still failed with exit code 1223 (ERROR_CANCELLED) - a real UAC elevation prompt, so
  treat a 1223 here as "needs elevation", not "wrong flag".

  INSTALL LOCATION IS NOT FIXED. This NSIS installer decides where to put the app from how
  it is run: elevated it uses C:\Program Files\Catalase (all users), and a silent /S run
  without elevation installs per-user under %LOCALAPPDATA%\Programs\catalase. The 1.0.2
  install produced both at different moments, so this script checks both rather than
  asserting one. suite/fixtures/install-paths.ts resolves the same way for the test suite.
#>
param(
    [Parameter(Mandatory = $true)]
    [string]$InstallerPath,
    # Asserted after install. The 0.1.0 assessment began on a machine that already had
    # 0.1.0 installed, which is easy to mistake for "the installer ran" - checking the
    # version explicitly makes that distinction visible instead of assumed.
    [string]$ExpectedVersion = ""
)

if (-not (Test-Path $InstallerPath)) {
    throw "Installer not found at $InstallerPath"
}

Write-Host "Installing Catalase from $InstallerPath ..."
$proc = Start-Process -FilePath $InstallerPath -ArgumentList "/S" -PassThru -Wait
if ($proc.ExitCode -ne 0) {
    throw "Installer exited with code $($proc.ExitCode)"
}

$candidates = @(
    "C:\Program Files\Catalase\Catalase.exe",
    (Join-Path $env:LOCALAPPDATA "Programs\catalase\Catalase.exe")
)
$exePath = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $exePath) {
    throw "Install produced no Catalase.exe in any known location ($($candidates -join '; ')) - the silent flag may be wrong for this installer."
}
$actual = (Get-Item $exePath).VersionInfo.ProductVersion
# Windows stores a file version as four numbers, so a pre-release such as 1.0.0-alpha.8 shows up as
# 1.0.0.0 on the exe. Compare the numeric part only; the full semver version is checked by the suite
# itself (CATALASE_EXPECTED_VERSION against what the app reports in About).
$expectedCore = ($ExpectedVersion -split '[-+]')[0]
if ($expectedCore -and $actual -notlike "$expectedCore*") {
    throw "Installed Catalase reports version $actual, expected $expectedCore* (from $ExpectedVersion)"
}
Write-Host "Catalase $actual installed at $exePath"
