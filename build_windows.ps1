param(
    [string]$Python = 'python',
    [string]$OutDir = (Join-Path $PSScriptRoot 'dist'),
    [string]$BuildDir = (Join-Path $PSScriptRoot 'build')
)
$ErrorActionPreference = 'Stop'
Push-Location -LiteralPath $PSScriptRoot
try {
    & $Python -B build_ui.py
    if ($LASTEXITCODE -ne 0) { throw 'Failed to bundle the board UI.' }
    $license = & $Python -c "import sys; from pathlib import Path; print(Path(sys.base_prefix)/'LICENSE.txt')"
    if (-not (Test-Path -LiteralPath $license)) { throw 'Missing Python license.' }
    # Explicit asset list. Never include local labels, exports, or sessions.
    $options = @(
        '--onefile', '--windowed', '--noupx', '--name', 'Codex-Monitor',
        '--icon', "$PSScriptRoot\monitor.ico", '--distpath', $OutDir,
        '--specpath', $BuildDir, '--workpath', $BuildDir,
        '--add-data', "$PSScriptRoot\index.html:.",
        '--add-data', "$PSScriptRoot\app.js:.",
        '--add-data', "$PSScriptRoot\app.css:.",
        '--add-data', "$($license):.",
        'windows_main.py'
    )
    & $Python -B -m PyInstaller @options
    if ($LASTEXITCODE -ne 0) { throw 'Failed to build Codex-Monitor.exe.' }
    Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $OutDir 'Codex-Monitor.exe')
} finally {
    Pop-Location
}
