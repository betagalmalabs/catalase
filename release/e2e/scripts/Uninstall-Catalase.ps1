<#
.SYNOPSIS
  Uninstalls Catalase using its bundled uninstaller, for CI cleanup or a fresh re-test.
.NOTES
  Same NSIS/asInvoker confirmation as Install-Catalase.ps1 (documents/Findings.md) - /S
  should work silently without a UAC prompt.
#>
# An elevated install lands in Program Files, a silent non-elevated one per-user (see Install-Catalase.ps1).
$uninstallerPath = @(
    "C:\Program Files\Catalase\Uninstall Catalase.exe",
    (Join-Path $env:LOCALAPPDATA "Programs\catalase\Uninstall Catalase.exe")
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $uninstallerPath) {
    Write-Host "Catalase is not installed (no uninstaller found) - nothing to do."
    return
}

Write-Host "Uninstalling Catalase..."
$proc = Start-Process -FilePath $uninstallerPath -ArgumentList "/S" -PassThru -Wait
if ($proc.ExitCode -ne 0) {
    throw "Uninstaller exited with code $($proc.ExitCode)"
}
Write-Host "Catalase uninstalled."
