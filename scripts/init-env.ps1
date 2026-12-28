<#
.SYNOPSIS
    Generate a fresh apps/api/.env file with cryptographically random JWT_SECRET and FERNET_KEY.
.PARAMETER Force
    Overwrite an existing apps/api/.env file.
#>
[CmdletBinding()]
param(
    [switch]$Force
)

$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$EnvExample = Join-Path $RepoRoot ".env.example"
$ApiDir = Join-Path $RepoRoot "apps\api"
$EnvPath = Join-Path $ApiDir ".env"

if ((Test-Path $EnvPath) -and (-not $Force)) {
    Write-Host "[init-env] apps/api/.env already exists. Use -Force to regenerate." -ForegroundColor Yellow
    exit 0
}

if (-not (Test-Path $EnvExample)) {
    throw "Template file not found: $EnvExample"
}

function New-RandomBytes {
    param([int]$Length)
    $bytes = New-Object byte[] $Length
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $rng.GetBytes($bytes)
    } finally {
        $rng.Dispose()
    }
    return $bytes
}

# 48 random bytes -> URL-safe Base64 string (64 chars) for HS256 JWT signing
$jwtBytes = New-RandomBytes -Length 48
$jwtSecret = [Convert]::ToBase64String($jwtBytes).Replace("+", "-").Replace("/", "_").TrimEnd("=")

# 32 random bytes -> standard URL-safe Base64 (44 chars with padding) matching cryptography.fernet.Fernet
$fernetBytes = New-RandomBytes -Length 32
$fernetKey = [Convert]::ToBase64String($fernetBytes).Replace("+", "-").Replace("/", "_")

$lines = Get-Content -Path $EnvExample -Encoding UTF8
$sawJwt = $false
$sawFernet = $false

$updated = foreach ($line in $lines) {
    if ($line -match '^JWT_SECRET=') {
        $sawJwt = $true
        "JWT_SECRET=$jwtSecret"
    } elseif ($line -match '^FERNET_KEY=') {
        $sawFernet = $true
        "FERNET_KEY=$fernetKey"
    } else {
        $line
    }
}

if (-not $sawJwt) {
    $updated += "JWT_SECRET=$jwtSecret"
}
if (-not $sawFernet) {
    $updated += "FERNET_KEY=$fernetKey"
}

if (-not (Test-Path $ApiDir)) {
    New-Item -ItemType Directory -Path $ApiDir -Force | Out-Null
}

[System.IO.File]::WriteAllLines($EnvPath, [string[]]$updated, (New-Object System.Text.UTF8Encoding($false)))

Write-Host "[init-env] Created apps/api/.env with fresh random JWT_SECRET and FERNET_KEY." -ForegroundColor Green
Write-Host "[init-env] Review FREELLMAPI_API_KEY, DATABASE_URL, and optional OAuth keys in apps/api/.env as needed." -ForegroundColor Cyan
