param(
    [switch]$Fast
)

$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Push-Location $ScriptDir

$ContainerId = $null
$SetTempDbUrl = $false

try {
    if (-not (Test-Path "node_modules")) {
        Write-Host "==> [TypeScript] Installing npm dependencies (npm ci)..." -ForegroundColor Cyan
        npm ci
        if ($LASTEXITCODE -ne 0) {
            throw "npm ci failed with exit code $LASTEXITCODE"
        }
    }

    Write-Host "==> [TypeScript] Running strict TypeScript compiler gate (zero errors/warnings)..." -ForegroundColor Cyan
    npm run lint
    if ($LASTEXITCODE -ne 0) {
        throw "TypeScript strict typecheck (npm run lint) failed with exit code $LASTEXITCODE"
    }

    Write-Host "==> [TypeScript] Building production dist output..." -ForegroundColor Cyan
    npm run build
    if ($LASTEXITCODE -ne 0) {
        throw "TypeScript build (npm run build) failed with exit code $LASTEXITCODE"
    }

    if ($Fast) {
        Write-Host "==> [TypeScript] Running fast verification (Architecture, Schema-per-Module, and Unit tests)..." -ForegroundColor Cyan
        npm test
        if ($LASTEXITCODE -ne 0) {
            throw "Test suite (npm test) failed with exit code $LASTEXITCODE"
        }
    }
    else {
        if (-not $env:APP_TEST_DATABASE_URL) {
            Write-Host "==> [TypeScript] Starting ephemeral postgres:18-alpine container for integration & coverage tests..." -ForegroundColor Cyan
            $ContainerId = (docker run -d `
                -p 127.0.0.1::5432 `
                -e POSTGRES_DB=modular_monolith_test `
                -e POSTGRES_USER=modular_monolith `
                -e POSTGRES_PASSWORD=modular_monolith `
                postgres:18-alpine).Trim()

            if ($LASTEXITCODE -ne 0 -or -not $ContainerId) {
                throw "Failed to start ephemeral postgres:18-alpine Docker container."
            }

            $portMapping = (docker port $ContainerId 5432/tcp | Select-Object -First 1).Trim()
            if ($LASTEXITCODE -ne 0 -or $portMapping -notmatch ':(\d+)$') {
                throw "Failed to determine mapped PostgreSQL host port from '$portMapping'."
            }
            $hostPort = $Matches[1]

            $ready = $false
            for ($i = 0; $i -lt 60; $i++) {
                docker exec $ContainerId pg_isready -U modular_monolith -d modular_monolith_test | Out-Null
                if ($LASTEXITCODE -eq 0) {
                    $ready = $true
                    break
                }
                Start-Sleep -Milliseconds 500
            }

            if (-not $ready) {
                throw "Timed out waiting for PostgreSQL container ($ContainerId) to become ready."
            }

            $env:APP_TEST_DATABASE_URL = "postgres://modular_monolith:modular_monolith@127.0.0.1:$hostPort/modular_monolith_test"
            $SetTempDbUrl = $true
            Write-Host "==> [TypeScript] PostgreSQL 18 ready on 127.0.0.1:$hostPort" -ForegroundColor DarkCyan
        }

        Write-Host "==> [TypeScript] Running Architecture, Unit & PostgreSQL Integration tests with >= 90% line coverage gate..." -ForegroundColor Cyan
        npm run test:coverage
        if ($LASTEXITCODE -ne 0) {
            throw "Coverage test suite (npm run test:coverage) failed with exit code $LASTEXITCODE"
        }
    }

    Write-Host "==> [TypeScript] ALL VERIFICATION GATES PASSED." -ForegroundColor Green
}
finally {
    if ($SetTempDbUrl) {
        Remove-Item Env:APP_TEST_DATABASE_URL -ErrorAction SilentlyContinue
    }
    if ($ContainerId) {
        Write-Host "==> [TypeScript] Cleaning up ephemeral PostgreSQL container..." -ForegroundColor DarkGray
        docker rm -f $ContainerId 2>$null | Out-Null
    }
    Pop-Location
}
