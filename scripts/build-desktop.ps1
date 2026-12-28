<#
.SYNOPSIS
    Build OmniStudio AI web bundle and package Windows Electron executables (NSIS installer + portable .exe).
.PARAMETER SkipWebBuild
    Reuse existing apps/web/dist instead of rebuilding apps/web.
#>
[CmdletBinding()]
param(
    [switch]$SkipWebBuild
)

$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$WebDist = Join-Path $RepoRoot "apps\web\dist"
$DesktopDir = Join-Path $RepoRoot "apps\desktop"
$DesktopWebDist = Join-Path $DesktopDir "web-dist"
$DesktopIconIco = Join-Path $DesktopDir "assets\icon.ico"
$IconScript = Join-Path $DesktopDir "scripts\generate_icons.py"
$VenvPython = Join-Path $RepoRoot "apps\api\.venv\Scripts\python.exe"
$ReleaseDir = Join-Path $DesktopDir "release"

Write-Host "=== OmniStudio AI Windows Desktop Build ===" -ForegroundColor Cyan

Push-Location $RepoRoot
try {
    if (-not $SkipWebBuild) {
        Write-Host "[1/4] Building apps/web..." -ForegroundColor Green
        & npm run build:web
        if ($LASTEXITCODE -ne 0) {
            throw "Web build failed with exit code $LASTEXITCODE"
        }
    } else {
        Write-Host "[1/4] Skipping apps/web build (-SkipWebBuild)." -ForegroundColor Yellow
    }

    if (-not (Test-Path (Join-Path $WebDist "index.html"))) {
        throw "Built web frontend not found at '$WebDist\index.html'."
    }

    Write-Host "[2/4] Copying apps/web/dist -> apps/desktop/web-dist..." -ForegroundColor Green
    if (Test-Path $DesktopWebDist) {
        Remove-Item -Path $DesktopWebDist -Recurse -Force
    }
    New-Item -ItemType Directory -Path $DesktopWebDist -Force | Out-Null
    Copy-Item -Path (Join-Path $WebDist "*") -Destination $DesktopWebDist -Recurse -Force

    if ((-not (Test-Path $DesktopIconIco)) -and (Test-Path $IconScript)) {
        Write-Host "[icon] Generating missing desktop icons..." -ForegroundColor Yellow
        if (Test-Path $VenvPython) {
            & $VenvPython $IconScript
        } else {
            & python $IconScript
        }
        if ($LASTEXITCODE -ne 0) {
            throw "Icon generation failed with exit code $LASTEXITCODE"
        }
    }

    Write-Host "[3/4] Compiling apps/desktop TypeScript..." -ForegroundColor Green
    & npm run build:desktop
    if ($LASTEXITCODE -ne 0) {
        throw "Desktop TypeScript build failed with exit code $LASTEXITCODE"
    }

    Write-Host "[4/4] Packaging Windows executables (NSIS + portable)..." -ForegroundColor Green
    & npm run dist:win
    if ($LASTEXITCODE -ne 0) {
        throw "electron-builder failed with exit code $LASTEXITCODE"
    }

    Write-Host ""
    Write-Host "Build completed! Artifacts:" -ForegroundColor Green
    if (Test-Path $ReleaseDir) {
        Get-ChildItem -Path $ReleaseDir -Filter "*.exe" | ForEach-Object {
            $sizeMb = [Math]::Round($_.Length / 1MB, 2)
            Write-Host ("  - {0} ({1} MB)" -f $_.FullName, $sizeMb) -ForegroundColor White
        }
    }
} finally {
    Pop-Location
}
