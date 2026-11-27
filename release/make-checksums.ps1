<#
.SYNOPSIS
  Writes SHA256SUMS.txt next to a folder of build artifacts.

.DESCRIPTION
  Called automatically by the release desktop scripts; can also be run by
  hand after copying artifacts from several build folders into one place,
  so a single checksum file covers everything you upload. Format matches
  Linux `sha256sum` output exactly (lowercase hex, two-space separator,
  LF line endings), so `sha256sum -c SHA256SUMS.txt` works as-is on
  Linux/WSL and `shasum -a 256 -c SHA256SUMS.txt` on macOS; Windows users
  verify single files with `certutil -hashfile <file> SHA256` and compare
  against the line for that file.

  Covers the distributable artifact types (exe/appimage/deb/rpm/dmg/zip) —
  the same set the CI release workflow hashes. Feed/blockmap files are
  not included: they are inputs to the updater, not things a user runs.

.PARAMETER Path
  The folder whose artifacts should be hashed. SHA256SUMS.txt is written
  into this same folder. Existing SHA256SUMS.txt is overwritten.

.EXAMPLE
  .\release\make-checksums.ps1 -Path apps\desktop\dist
#>
param(
    [Parameter(Mandatory = $true)]
    [string]$Path
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path $Path -PathType Container)) {
    throw "Not a folder: $Path"
}

# Sorted for deterministic output: the same folder content always produces
# a byte-identical SHA256SUMS.txt, so a diff between release bundles means
# the artifacts differ, not the file's ordering.
$artifacts = Get-ChildItem $Path -File |
    Where-Object { $_.Extension -in '.exe', '.appimage', '.deb', '.rpm', '.dmg', '.zip' } |
    Sort-Object Name

if (-not $artifacts) {
    throw "No distributable artifacts (.exe/.appimage/.deb/.rpm/.dmg/.zip) found in $Path"
}

$lines = foreach ($file in $artifacts) {
    # .ToLower(): Get-FileHash returns uppercase; Linux sha256sum (what the
    # CI workflow emits, and what -c tools round-trip against) is lowercase.
    $hash = (Get-FileHash $file.FullName -Algorithm SHA256).Hash.ToLower()
    '{0}  {1}' -f $hash, $file.Name
}

$out = Join-Path $Path 'SHA256SUMS.txt'
# LF endings + no BOM: a UTF-8 BOM would break `sha256sum -c` on Linux.
[System.IO.File]::WriteAllLines($out, $lines)
Write-Host "Wrote $out ($($artifacts.Count) artifact(s))"
$lines | ForEach-Object { Write-Host "  $_" }
