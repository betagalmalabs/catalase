<#
.SYNOPSIS
  Builds the Catalase AI backend (ai-backend.exe) for Windows.

.DESCRIPTION
  Creates packages\ai-backend\.venv, installs the pinned requirements and
  PyInstaller, freezes the backend, then starts the result and checks that
  /health answers. Output: packages\ai-backend\dist\ai-backend.exe

  Needs: Python 3.11+ (3.12 recommended) and internet (pip, tokenizer file).

.PARAMETER SkipVerify
  Do not start the built exe and probe /health.
#>
param([switch]$SkipVerify)
$ErrorActionPreference = 'Stop'
$StartDir = (Get-Location).Path   # the build changes directory; put the caller back afterwards

$Root    = Split-Path -Parent $PSScriptRoot
$Backend = Join-Path $Root 'packages\ai-backend'

function Step($m) { Write-Host "`n==> $m" -ForegroundColor Cyan }
function Run([string]$exe, [string[]]$args_) {
  & $exe @args_
  if ($LASTEXITCODE -ne 0) { throw "Command failed ($LASTEXITCODE): $exe $($args_ -join ' ')" }
}

try {
Step 'Finding Python 3.11+'
$py = $null
$candidates = @(
  @{ Exe = 'py';     Args = @('-3.12') },
  @{ Exe = 'py';     Args = @('-3.11') },
  @{ Exe = 'python'; Args = @() }
)
foreach ($c in $candidates) {
  try {
    $v = & $c.Exe @($c.Args) -c "import sys;print('%d.%d'%sys.version_info[:2])" 2>$null
    if ($LASTEXITCODE -eq 0 -and [version]$v -ge [version]'3.11') { $py = $c; Write-Host "Using Python $v"; break }
  } catch { }
}
if (-not $py) { throw 'Python 3.11 or newer was not found. Install Python 3.12 (64-bit) and tick "Add python.exe to PATH".' }
$pyExe  = $py.Exe
$pyArgs = $py.Args

Set-Location $Backend

Step 'Creating virtual environment (.venv)'
$venvPy = Join-Path $Backend '.venv\Scripts\python.exe'
if (-not (Test-Path $venvPy)) { Run $pyExe ($pyArgs + @('-m','venv','.venv')) }

Step 'Installing requirements and PyInstaller'
Run $venvPy @('-m','pip','install','--upgrade','pip')
Run $venvPy @('-m','pip','install','-r','requirements.txt')
Run $venvPy @('-m','pip','install','pyinstaller')

Step 'Freezing the backend (several minutes)'
Run $venvPy @('build_ai_backend.py')

$exe = Join-Path $Backend 'dist\ai-backend.exe'
if (-not (Test-Path $exe)) { throw "Expected $exe was not produced." }

if (-not $SkipVerify) {
  Step 'Verifying the frozen backend answers /health'
  $proc = Start-Process -FilePath $exe -PassThru -WindowStyle Hidden
  $ok = $false
  try {
    for ($i = 0; $i -lt 30 -and -not $ok; $i++) {
      Start-Sleep -Seconds 2
      try { $r = Invoke-RestMethod -Uri 'http://127.0.0.1:7432/health' -TimeoutSec 3; $ok = $true; Write-Host "Health reply: $($r | ConvertTo-Json -Compress)" } catch { }
    }
  } finally {
    & taskkill /F /T /PID $proc.Id 2>&1 | Out-Null
  }
  if (-not $ok) { throw 'The frozen backend did not answer /health within 60 s.' }
}

Step 'Done'
Get-Item $exe | ForEach-Object { '{0}  ({1:N1} MB)' -f $_.FullName, ($_.Length / 1MB) }
} finally { Set-Location $StartDir }
