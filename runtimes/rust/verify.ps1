#!/usr/bin/env pwsh
param(
    [switch]$Fast
)

$ErrorActionPreference = "Stop"

$RustRoot = (Resolve-Path $PSScriptRoot).Path
# Sharing Cargo's mtime-based build artifacts across checkouts can reuse stale crate metadata.
$rootHash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($RustRoot)))
$targetVolume = "modular-monolith-rust-target-" + $rootHash.Substring(0, 16).ToLowerInvariant()
$CovIgnoreRegex = '(architecture-tests|[/\\]tests[/\\]|[/\\]main\.rs$)'
$MinLineCoverage = 90

function Wait-ForPostgres {
    param(
        [string]$ContainerName
    )
    for ($i = 0; $i -lt 45; $i++) {
        docker exec $ContainerName pg_isready -U modular_monolith -d modular_monolith_test 2>&1 | Out-Null
        if ($LASTEXITCODE -eq 0) {
            return
        }
        Start-Sleep -Seconds 1
    }
    throw "Timed out waiting for ephemeral PostgreSQL container '$ContainerName' to become ready."
}

if (Get-Command cargo -ErrorAction SilentlyContinue) {
    Push-Location $RustRoot
    $PgContainer = $null
    $PrevDbUrl = $env:APP_TEST_DATABASE_URL
    $SetTempDbUrl = $false
    try {
        Write-Host "==> [Rust] Running cargo clippy --workspace --all-targets -- -D warnings..."
        cargo clippy --workspace --all-targets -- -D warnings
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

        if ($Fast) {
            Write-Host "==> [Rust] Running fast test suite (cargo test --workspace)..."
            cargo test --workspace
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        }
        else {
            if ([string]::IsNullOrWhiteSpace($env:APP_TEST_DATABASE_URL)) {
                $Suffix = [guid]::NewGuid().ToString("N").Substring(0, 8)
                $PgContainer = "modular-monolith-rust-test-pg-$Suffix"
                Write-Host "==> [Rust] Starting ephemeral postgres:18-alpine container ($PgContainer)..."
                docker run -d --rm `
                    --name $PgContainer `
                    -p 127.0.0.1::5432 `
                    -e POSTGRES_USER=modular_monolith `
                    -e POSTGRES_PASSWORD=modular_monolith_test_pw `
                    -e POSTGRES_DB=modular_monolith_test `
                    postgres:18-alpine | Out-Null
                if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

                Wait-ForPostgres -ContainerName $PgContainer
                $PortMapping = (docker port $PgContainer 5432/tcp | Select-Object -First 1).Trim()
                $HostPort = ($PortMapping -split ':')[-1]
                $env:APP_TEST_DATABASE_URL = "postgres://modular_monolith:modular_monolith_test_pw@127.0.0.1:${HostPort}/modular_monolith_test"
                $SetTempDbUrl = $true
            }

            $InstalledComponents = rustup component list --installed 2>&1 | Out-String
            if ($InstalledComponents -notmatch "llvm-tools") {
                Write-Host "==> [Rust] Installing rustup component llvm-tools-preview..."
                rustup component add llvm-tools-preview
                if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
            }

            if (-not (Get-Command cargo-llvm-cov -ErrorAction SilentlyContinue)) {
                Write-Host "==> [Rust] Installing cargo-llvm-cov..."
                cargo install cargo-llvm-cov --locked
                if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
            }

            Write-Host "==> [Rust] Running cargo llvm-cov --workspace (threshold >= ${MinLineCoverage}% lines)..."
            cargo llvm-cov --workspace --ignore-filename-regex $CovIgnoreRegex --fail-under-lines $MinLineCoverage
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        }
    }
    finally {
        if ($SetTempDbUrl) {
            if ($null -eq $PrevDbUrl) {
                Remove-Item Env:\APP_TEST_DATABASE_URL -ErrorAction SilentlyContinue
            }
            else {
                $env:APP_TEST_DATABASE_URL = $PrevDbUrl
            }
        }
        if ($PgContainer) {
            docker rm -f $PgContainer 2>&1 | Out-Null
        }
        Pop-Location
    }
}
else {
    Write-Host "==> [Rust] Local cargo not found; running verification inside rust:1-trixie Docker container..."
    if ($Fast) {
        docker run --rm `
            -v "${RustRoot}:/workspace" `
            -v "modular-monolith-rustup:/usr/local/rustup" `
            -v "modular-monolith-cargo-registry:/usr/local/cargo/registry" `
            -v "modular-monolith-cargo-git:/usr/local/cargo/git" `
            -v "${targetVolume}:/workspace/target" `
            -w /workspace `
            rust:1-trixie `
            sh -c "(cargo clippy --version >/dev/null 2>&1 || rustup component add clippy) && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace"
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
    else {
        $Suffix = [guid]::NewGuid().ToString("N").Substring(0, 8)
        $PgContainer = $null
        $NetName = $null
        try {
            $DockerNetArgs = @()
            $DockerEnvArgs = @()
            if ([string]::IsNullOrWhiteSpace($env:APP_TEST_DATABASE_URL)) {
                $NetName = "modular-monolith-rust-test-net-$Suffix"
                $PgContainer = "modular-monolith-rust-test-pg-$Suffix"
                Write-Host "==> [Rust] Starting ephemeral postgres:18-alpine container ($PgContainer)..."
                docker network create $NetName | Out-Null
                if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

                docker run -d --rm `
                    --name $PgContainer `
                    --network $NetName `
                    --network-alias postgres `
                    -e POSTGRES_USER=modular_monolith `
                    -e POSTGRES_PASSWORD=modular_monolith_test_pw `
                    -e POSTGRES_DB=modular_monolith_test `
                    postgres:18-alpine | Out-Null
                if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

                Wait-ForPostgres -ContainerName $PgContainer
                $DockerNetArgs = @("--network", $NetName)
                $DockerEnvArgs = @("-e", "APP_TEST_DATABASE_URL=postgres://modular_monolith:modular_monolith_test_pw@postgres:5432/modular_monolith_test")
            }
            else {
                $DockerNetArgs = @("--add-host=host.docker.internal:host-gateway")
                $DockerEnvArgs = @("-e", "APP_TEST_DATABASE_URL=$($env:APP_TEST_DATABASE_URL)")
            }

            $ContainerCmd = @'
set -eu
export PATH="/opt/modular-monolith-cargo-tools/bin:$PATH"
mkdir -p /opt/modular-monolith-cargo-tools/bin
(cargo clippy --version >/dev/null 2>&1 || rustup component add clippy)
(rustup component list --installed | grep -q llvm-tools || rustup component add llvm-tools-preview)
if ! command -v cargo-llvm-cov >/dev/null 2>&1; then
    ARCH="$(uname -m)"
    echo "==> [Rust] Downloading prebuilt cargo-llvm-cov for ${ARCH}-unknown-linux-gnu..."
    if ! curl -LsSf "https://github.com/taiki-e/cargo-llvm-cov/releases/latest/download/cargo-llvm-cov-${ARCH}-unknown-linux-gnu.tar.gz" | tar xzf - -C /opt/modular-monolith-cargo-tools/bin; then
        echo "==> [Rust] Prebuilt download failed; falling back to cargo install cargo-llvm-cov --locked..."
        cargo install cargo-llvm-cov --locked --root /opt/modular-monolith-cargo-tools
    fi
fi
echo "==> [Rust] Running cargo clippy --workspace --all-targets -- -D warnings..."
cargo clippy --workspace --all-targets -- -D warnings
echo "==> [Rust] Running cargo llvm-cov --workspace (threshold >= 90% lines)..."
cargo llvm-cov --workspace --ignore-filename-regex '(architecture-tests|/tests/|/main\.rs$)' --fail-under-lines 90
'@
            $ContainerCmd = $ContainerCmd.Replace("`r`n", "`n")

            docker run --rm `
                @DockerNetArgs `
                @DockerEnvArgs `
                -v "${RustRoot}:/workspace" `
                -v "modular-monolith-rustup:/usr/local/rustup" `
                -v "modular-monolith-cargo-registry:/usr/local/cargo/registry" `
                -v "modular-monolith-cargo-git:/usr/local/cargo/git" `
                -v "modular-monolith-cargo-tools:/opt/modular-monolith-cargo-tools" `
                -v "${targetVolume}:/workspace/target" `
                -w /workspace `
                rust:1-trixie `
                sh -c $ContainerCmd
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        }
        finally {
            if ($PgContainer) {
                docker rm -f $PgContainer 2>&1 | Out-Null
            }
            if ($NetName) {
                docker network rm $NetName 2>&1 | Out-Null
            }
        }
    }
}

if ($Fast) {
    Write-Host "==> [Rust] Fast gate passed: clippy (-D warnings), unit tests, and architecture guardrails."
}
else {
    Write-Host "==> [Rust] Full gate passed: clippy (-D warnings), unit + PostgreSQL integration tests, architecture guardrails, and >= ${MinLineCoverage}% line coverage."
}
