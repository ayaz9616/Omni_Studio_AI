<#
.SYNOPSIS
    Configure apps/api/.env to use PostgreSQL 17 (+ pgvector) and run Alembic migrations.
.PARAMETER Mode
    'docker' starts the pgvector/pgvector:pg17 container from docker/docker-compose.yml.
    'local' connects to an already-running PostgreSQL 17 service.
#>
[CmdletBinding()]
param(
    [ValidateSet("docker", "local")]
    [string]$Mode = "docker",
    [string]$HostName = "127.0.0.1",
    [int]$Port = 5432,
    [string]$User = "omnistudio",
    [string]$Password = "omnistudio",
    [string]$Database = "omnistudio",
    [string]$DatabaseUrl = "",
    [switch]$SkipMigrate
)

$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$ApiDir = Join-Path $RepoRoot "apps\api"
$EnvPath = Join-Path $ApiDir ".env"
$ComposeFile = Join-Path $RepoRoot "docker\docker-compose.yml"
$AlembicExe = Join-Path $ApiDir ".venv\Scripts\alembic.exe"
$VersionsDir = Join-Path $ApiDir "alembic\versions"

function Test-TcpPort {
    param(
        [string]$TargetHost,
        [int]$TargetPort,
        [int]$TimeoutMs = 1200
    )
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $async = $client.BeginConnect($TargetHost, $TargetPort, $null, $null)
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

Write-Host "=== OmniStudio AI PostgreSQL 17 Setup ($Mode) ===" -ForegroundColor Cyan

if (-not (Test-Path $EnvPath)) {
    Write-Host "[setup] apps/api/.env missing; running init-env.ps1..." -ForegroundColor Yellow
    & (Join-Path $PSScriptRoot "init-env.ps1")
}

if ($Mode -eq "docker") {
    if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
        throw "Docker CLI not found. Install Docker Desktop or re-run with -Mode local."
    }

    Write-Host "[docker] Starting PostgreSQL 17 (pgvector/pgvector:pg17)..." -ForegroundColor Green
    $env:POSTGRES_USER = $User
    $env:POSTGRES_PASSWORD = $Password
    $env:POSTGRES_DB = $Database
    $env:POSTGRES_PORT = "$Port"

    & docker compose -f $ComposeFile up -d db
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to start Docker db service (exit code $LASTEXITCODE)."
    }

    Write-Host "[docker] Waiting for PostgreSQL health check..." -ForegroundColor Cyan
    $ready = $false
    for ($i = 0; $i -lt 30; $i++) {
        & docker compose -f $ComposeFile exec -T db pg_isready -U $User -d $Database *> $null
        if ($LASTEXITCODE -eq 0) {
            $ready = $true
            break
        }
        Start-Sleep -Seconds 2
    }
    if (-not $ready) {
        throw "PostgreSQL container did not become ready within 60 seconds."
    }
    Write-Host "[docker] PostgreSQL 17 with pgvector is ready on ${HostName}:${Port}." -ForegroundColor Green
} else {
    Write-Host "[local] Checking TCP connectivity to ${HostName}:${Port}..." -ForegroundColor Cyan
    if (-not (Test-TcpPort -TargetHost $HostName -TargetPort $Port)) {
        throw "Cannot reach PostgreSQL at ${HostName}:${Port}. Verify the PostgreSQL 17 service is running and accepting connections."
    }
    Write-Host "[local] Reachable. Note: OmniStudio AI enables pgvector automatically if installed, or falls back to JSON embeddings + NumPy cosine + PostgreSQL tsvector FTS." -ForegroundColor Yellow
}

if ([string]::IsNullOrWhiteSpace($DatabaseUrl)) {
    $escapedUser = [Uri]::EscapeDataString($User)
    $escapedPass = [Uri]::EscapeDataString($Password)
    $escapedDb = [Uri]::EscapeDataString($Database)
    $DatabaseUrl = "postgresql+asyncpg://${escapedUser}:${escapedPass}@${HostName}:${Port}/${escapedDb}"
}

$lines = Get-Content -Path $EnvPath -Encoding UTF8
$updated = @()
$found = $false
foreach ($line in $lines) {
    if ($line -match '^DATABASE_URL=') {
        $updated += "DATABASE_URL=$DatabaseUrl"
        $found = $true
    } else {
        $updated += $line
    }
}
if (-not $found) {
    $updated += "DATABASE_URL=$DatabaseUrl"
}

[System.IO.File]::WriteAllLines($EnvPath, [string[]]$updated, (New-Object System.Text.UTF8Encoding($false)))
Write-Host "[env] Updated DATABASE_URL in apps/api/.env (target: ${HostName}:${Port}/${Database})." -ForegroundColor Green

if (-not $SkipMigrate) {
    if (-not (Test-Path $AlembicExe)) {
        throw "Alembic executable not found at '$AlembicExe'. Install API dependencies first."
    }

    $revisions = @()
    if (Test-Path $VersionsDir) {
        $revisions = @(Get-ChildItem -Path $VersionsDir -Filter "*.py" -ErrorAction SilentlyContinue)
    }

    Push-Location $ApiDir
    try {
        if ($revisions.Count -eq 0) {
            Write-Host "[alembic] No revision files yet in apps/api/alembic/versions/." -ForegroundColor Yellow
            Write-Host "[alembic] Generate your initial migration with: alembic revision --autogenerate -m `"initial schema`"" -ForegroundColor Cyan
            Write-Host "[alembic] Or start FastAPI once to initialize tables automatically via init_db()." -ForegroundColor Cyan
        } else {
            Write-Host "[alembic] Running 'alembic upgrade head'..." -ForegroundColor Green
            & $AlembicExe upgrade head
            if ($LASTEXITCODE -ne 0) {
                throw "Alembic upgrade failed with exit code $LASTEXITCODE."
            }
            Write-Host "[alembic] Database schema upgraded to head." -ForegroundColor Green
        }
    } finally {
        Pop-Location
    }
}
