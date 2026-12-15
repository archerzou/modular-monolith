#!/usr/bin/env pwsh
param(
    [switch]$Fast
)

$ErrorActionPreference = "Stop"

$GoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$MinCoverage = 90.0
$HasLocalGo = [bool](Get-Command go -ErrorAction SilentlyContinue)

if ($Fast) {
    if ($HasLocalGo) {
        Push-Location $GoRoot
        try {
            Write-Host "==> Running local go vet ./... (fast mode)"
            go vet ./...
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

            Write-Host "==> Running local go test -v ./... (fast mode)"
            go test -v ./...
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        } finally {
            Pop-Location
        }
    } else {
        Write-Host "==> Local 'go' toolchain not found; running fast verification inside golang:1.27-alpine container..."
        docker run --rm `
            -v "${GoRoot}:/workspace/runtimes/go" `
            -v modular-monolith-go-cache:/go/pkg/mod `
            -w /workspace/runtimes/go `
            golang:1.27-alpine `
            sh -c "go vet ./... && go test -v ./..."
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }

    Write-Host "==> Go 1.27 fast verification gates passed!"
    exit 0
}

$RunId = [guid]::NewGuid().ToString("N").Substring(0, 8)
$PgContainer = ""
$DockerNet = ""
$CoverageFile = Join-Path $GoRoot "coverage.out"
$PrevDbUrl = $env:APP_TEST_DATABASE_URL
$DbUrlSetByScript = $false

function Wait-ForPostgresReady([string]$ContainerName) {
    Write-Host "==> Waiting for PostgreSQL container '$ContainerName' to become ready..."
    for ($i = 0; $i -lt 60; $i++) {
        docker exec $ContainerName pg_isready -U modular_monolith -d modular_monolith_test *> $null
        if ($LASTEXITCODE -eq 0) {
            return
        }
        Start-Sleep -Milliseconds 500
    }
    throw "PostgreSQL container '$ContainerName' did not become ready in time."
}

try {
    if ($HasLocalGo) {
        if ([string]::IsNullOrWhiteSpace($env:APP_TEST_DATABASE_URL)) {
            $PgContainer = "modular-monolith-go-pg-$RunId"
            Write-Host "==> Starting ephemeral postgres:18-alpine container '$PgContainer'..."
            docker run -d --name $PgContainer `
                -e POSTGRES_USER=modular_monolith `
                -e POSTGRES_PASSWORD=modular_monolith_test_password `
                -e POSTGRES_DB=modular_monolith_test `
                -p 127.0.0.1::5432 `
                postgres:18-alpine *> $null
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

            Wait-ForPostgresReady $PgContainer

            $PortBinding = (docker port $PgContainer 5432/tcp | Select-Object -First 1).Trim()
            $HostPort = ($PortBinding -split ":")[-1]
            $env:APP_TEST_DATABASE_URL = "postgres://modular_monolith:modular_monolith_test_password@127.0.0.1:${HostPort}/modular_monolith_test?sslmode=disable"
            $DbUrlSetByScript = $true
        }

        Push-Location $GoRoot
        try {
            Write-Host "==> Running local go vet ./..."
            go vet ./...
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

            Write-Host "==> Running local go test with coverage (unit + PostgreSQL integration)..."
            go test -count=1 -coverprofile=coverage.out -coverpkg=./internal/... ./...
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

            $CoverOutput = go tool cover -func=coverage.out
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
            $CoverOutput | ForEach-Object { Write-Host $_ }

            $TotalLine = $CoverOutput | Where-Object { $_ -match '^total:' } | Select-Object -Last 1
            if (-not $TotalLine -or $TotalLine -notmatch '([0-9]+(?:\.[0-9]+)?)%') {
                throw "Failed to parse total statement coverage from 'go tool cover -func=coverage.out'."
            }
            $TotalPct = [double]::Parse($Matches[1], [System.Globalization.CultureInfo]::InvariantCulture)
            if ($TotalPct -lt $MinCoverage) {
                throw ("Statement coverage {0:F1}% is below the required minimum of {1:F1}%." -f $TotalPct, $MinCoverage)
            }
            Write-Host ("==> Go statement coverage gate passed: {0:F1}% >= {1:F1}%" -f $TotalPct, $MinCoverage)
        } finally {
            Pop-Location
        }
    } else {
        Write-Host "==> Local 'go' toolchain not found; running full verification with coverage inside golang:1.27-alpine..."
        $ContainerDbUrl = $env:APP_TEST_DATABASE_URL
        $DockerArgs = @("run", "--rm")

        if ([string]::IsNullOrWhiteSpace($ContainerDbUrl)) {
            $DockerNet = "modular-monolith-go-net-$RunId"
            $PgContainer = "modular-monolith-go-pg-$RunId"

            Write-Host "==> Creating ephemeral Docker network '$DockerNet' and postgres:18-alpine '$PgContainer'..."
            docker network create $DockerNet *> $null
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

            docker run -d --name $PgContainer --network $DockerNet `
                -e POSTGRES_USER=modular_monolith `
                -e POSTGRES_PASSWORD=modular_monolith_test_password `
                -e POSTGRES_DB=modular_monolith_test `
                postgres:18-alpine *> $null
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

            Wait-ForPostgresReady $PgContainer

            $ContainerDbUrl = "postgres://modular_monolith:modular_monolith_test_password@${PgContainer}:5432/modular_monolith_test?sslmode=disable"
            $DockerArgs += @("--network", $DockerNet)
        }

        $ContainerCmd = @'
set -eu
go vet ./...
go test -count=1 -coverprofile=/tmp/coverage.out -coverpkg=./internal/... ./...
go tool cover -func=/tmp/coverage.out
TOTAL=$(go tool cover -func=/tmp/coverage.out | awk '/^total:/ { gsub(/%/, "", $NF); print $NF }')
echo "==> Go total statement coverage: ${TOTAL}%"
awk -v t="$TOTAL" -v min="90.0" 'BEGIN { exit (t + 0 < min + 0) ? 1 : 0 }' || {
  echo "ERROR: Go statement coverage ${TOTAL}% is below the required 90.0% threshold!" >&2
  exit 1
}
'@

        $DockerArgs += @(
            "-e", "APP_TEST_DATABASE_URL=$ContainerDbUrl",
            "-v", "${GoRoot}:/workspace/runtimes/go",
            "-v", "modular-monolith-go-cache:/go/pkg/mod",
            "-w", "/workspace/runtimes/go",
            "golang:1.27-alpine",
            "sh", "-c", ($ContainerCmd -replace "`r", "")
        )

        & docker @DockerArgs
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
} finally {
    if ($DbUrlSetByScript) {
        if ($null -eq $PrevDbUrl) {
            Remove-Item Env:APP_TEST_DATABASE_URL -ErrorAction SilentlyContinue
        } else {
            $env:APP_TEST_DATABASE_URL = $PrevDbUrl
        }
    }
    if (Test-Path $CoverageFile) {
        Remove-Item -Force $CoverageFile -ErrorAction SilentlyContinue
    }
    if ($PgContainer) {
        docker rm -f $PgContainer *> $null
    }
    if ($DockerNet) {
        docker network rm $DockerNet *> $null
    }
}

Write-Host "==> Go 1.27 verification gates passed!"
