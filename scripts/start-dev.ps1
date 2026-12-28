<#
.SYNOPSIS
    One-click Windows dev launcher for OmniStudio AI (FastAPI + Vite).
.PARAMETER NewWindows
    Launch FastAPI and Vite in separate console windows instead of streaming both in the current terminal.
#>
[CmdletBinding()]
param(
    [switch]$NewWindows
)

$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$ApiDir = Join-Path $RepoRoot "apps\api"
$EnvPath = Join-Path $ApiDir ".env"
$VenvPython = Join-Path $ApiDir ".venv\Scripts\python.exe"
$VenvUvicorn = Join-Path $ApiDir ".venv\Scripts\uvicorn.exe"

function Test-TcpPort {
    param(
        [string]$HostName = "127.0.0.1",
        [int]$Port,
        [int]$TimeoutMs = 800
    )
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $async = $client.BeginConnect($HostName, $Port, $null, $null)
        if ($async.AsyncWaitHandle.WaitOne($TimeoutMs, $false) -and $client.Connected) {
            $client.EndConnect($async)
            return $true
        }
        return $false
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}

Write-Host ""
Write-Host "=== OmniStudio AI Dev Launcher ===" -ForegroundColor Cyan

# Ensure .env exists
if (-not (Test-Path $EnvPath)) {
    Write-Host "[setup] apps/api/.env missing; running init-env.ps1..." -ForegroundColor Yellow
    & (Join-Path $PSScriptRoot "init-env.ps1")
}

# Verify backend virtual environment
if (-not (Test-Path $VenvUvicorn)) {
    throw "Backend virtualenv uvicorn not found at '$VenvUvicorn'. Create it with: uv venv apps/api/.venv ; uv pip install -e apps/api"
}

# Check external model gateways
$freellmUp = Test-TcpPort -Port 31415
$agyUp = Test-TcpPort -Port 24180

if ($freellmUp) {
    Write-Host "[check] FreeLLMAPI (127.0.0.1:31415) : ONLINE" -ForegroundColor Green
} else {
    Write-Host "[check] FreeLLMAPI (127.0.0.1:31415) : OFFLINE (start FreeLLMAPI or configure custom providers in UI)" -ForegroundColor Yellow
}

if ($agyUp) {
    Write-Host "[check] agy-byom   (127.0.0.1:24180) : ONLINE" -ForegroundColor Green
} else {
    Write-Host "[check] agy-byom   (127.0.0.1:24180) : OFFLINE (optional; freeai models unavailable until started)" -ForegroundColor Yellow
}

$apiBusy = Test-TcpPort -Port 8000
$webBusy = Test-TcpPort -Port 5173

Write-Host ""
Write-Host "  Web UI   : http://localhost:5173" -ForegroundColor White
Write-Host "  API Docs : http://127.0.0.1:8000/docs" -ForegroundColor White
Write-Host "  Health   : http://127.0.0.1:8000/health" -ForegroundColor White
Write-Host ""

if ($NewWindows) {
    if (-not $apiBusy) {
        Start-Process -FilePath $VenvUvicorn `
            -ArgumentList @("app.main:app", "--host", "127.0.0.1", "--port", "8000", "--reload") `
            -WorkingDirectory $ApiDir | Out-Null
        Write-Host "[start] FastAPI launched in a new window." -ForegroundColor Green
    } else {
        Write-Host "[skip] Port 8000 already in use; assuming FastAPI is running." -ForegroundColor Yellow
    }

    if (-not $webBusy) {
        Start-Process -FilePath "cmd.exe" `
            -ArgumentList @("/k", "cd /d `"$RepoRoot`" && npm run dev:web") | Out-Null
        Write-Host "[start] Vite dev server launched in a new window." -ForegroundColor Green
    } else {
        Write-Host "[skip] Port 5173 already in use; assuming Vite dev server is running." -ForegroundColor Yellow
    }
    exit 0
}

$procs = @()
try {
    if (-not $apiBusy) {
        Write-Host "[start] Starting FastAPI on 127.0.0.1:8000..." -ForegroundColor Green
        $apiProc = Start-Process -FilePath $VenvUvicorn `
            -ArgumentList @("app.main:app", "--host", "127.0.0.1", "--port", "8000", "--reload") `
            -WorkingDirectory $ApiDir `
            -NoNewWindow -PassThru
        $procs += $apiProc
    } else {
        Write-Host "[skip] Port 8000 already in use; reusing existing API server." -ForegroundColor Yellow
    }

    if (-not $webBusy) {
        Write-Host "[start] Starting Vite dev server on localhost:5173..." -ForegroundColor Green
        $webProc = Start-Process -FilePath "cmd.exe" `
            -ArgumentList @("/c", "npm run dev:web") `
            -WorkingDirectory $RepoRoot `
            -NoNewWindow -PassThru
        $procs += $webProc
    } else {
        Write-Host "[skip] Port 5173 already in use; reusing existing Vite server." -ForegroundColor Yellow
    }

    if ($procs.Count -eq 0) {
        Write-Host "[info] Both servers are already running." -ForegroundColor Cyan
        exit 0
    }

    Write-Host "Press Ctrl+C to stop both services." -ForegroundColor DarkGray
    while ($true) {
        $alive = $false
        foreach ($p in $procs) {
            if (-not $p.HasExited) {
                $alive = $true
            }
        }
        if (-not $alive) {
            break
        }
        Start-Sleep -Milliseconds 500
    }
} finally {
    foreach ($p in $procs) {
        if (-not $p.HasExited) {
            & taskkill /pid $p.Id /T /F 2>$null | Out-Null
        }
    }
    Write-Host "[stop] OmniStudio AI dev services stopped." -ForegroundColor Yellow
}
