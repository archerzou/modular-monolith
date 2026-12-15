param(
    [switch]$Fast,
    [switch]$SkipWeb,
    [switch]$IncludeCli,
    [switch]$Coverage,
    [switch]$Conformance,
    [ValidateSet("dotnet", "rust", "go", "typescript", "python", "java", "all")]
    [string]$Runtime = "dotnet"
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $true
$RepoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $RepoRoot

$CleanupDotNetCoverageDir = $false
$DotNetCoverageDir = if ($Coverage) {
    Join-Path $RepoRoot "coverage"
} else {
    $CleanupDotNetCoverageDir = $true
    Join-Path $RepoRoot "artifacts/coverage-dotnet-$([Guid]::NewGuid().ToString('N').Substring(0, 8))"
}

try {
    $SelectedRuntimes = if ($Runtime -eq "all") {
        @("dotnet", "rust", "go", "typescript", "python", "java")
    } else {
        @($Runtime.ToLowerInvariant())
    }

    if ($SelectedRuntimes -contains "dotnet") {
        Write-Host "==> [.NET 11] Restoring & compiling ModularMonolith.slnx (TreatWarningsAsErrors=true)..." -ForegroundColor Cyan
        dotnet build ModularMonolith.slnx
    } elseif ($Conformance) {
        Write-Host "==> [.NET 11] Restoring & compiling ModularMonolith.ConformanceTests..." -ForegroundColor Cyan
        dotnet build tests/ModularMonolith.ConformanceTests/ModularMonolith.ConformanceTests.csproj
    }

    if ($SelectedRuntimes -contains "dotnet") {
        Write-Host "==> [.NET 11] Running Architecture & Schema-per-Module Guardrails..." -ForegroundColor Cyan
        dotnet test tests/ModularMonolith.ArchitectureTests/ModularMonolith.ArchitectureTests.csproj --no-build

        if ($Fast -and -not $Coverage) {
            Write-Host "==> [.NET 11] Running Domain & Channels Pub/Sub Unit Tests (fast mode)..." -ForegroundColor Cyan
            dotnet test tests/ModularMonolith.UnitTests/ModularMonolith.UnitTests.csproj --no-build
        } else {
            if ($Coverage -and (Test-Path $DotNetCoverageDir)) {
                Remove-Item -Path $DotNetCoverageDir -Recurse -Force
            }
            New-Item -ItemType Directory -Path $DotNetCoverageDir -Force | Out-Null

            Write-Host "==> [.NET 11] Running Domain & Channels Pub/Sub Unit Tests with coverage..." -ForegroundColor Cyan
            dotnet test tests/ModularMonolith.UnitTests/ModularMonolith.UnitTests.csproj --no-build `
                --settings tests/coverage.runsettings `
                --collect:"XPlat Code Coverage" `
                --results-directory (Join-Path $DotNetCoverageDir "unit")

            if (-not $Fast) {
                Write-Host "==> [.NET 11] Running PostgreSQL Testcontainers Integration Tests with coverage..." -ForegroundColor Cyan
                dotnet test tests/ModularMonolith.IntegrationTests/ModularMonolith.IntegrationTests.csproj --no-build `
                    --settings tests/coverage.runsettings `
                    --collect:"XPlat Code Coverage" `
                    --results-directory (Join-Path $DotNetCoverageDir "integration")

                Write-Host "==> [.NET 11] Enforcing >= 95% merged line coverage gate..." -ForegroundColor Cyan
                dotnet run scripts/CheckDotNetCoverage.cs -- $DotNetCoverageDir --min 95
            }
        }
    }

    foreach ($lang in ($SelectedRuntimes | Where-Object { $_ -ne "dotnet" })) {
        $langVerify = Join-Path $RepoRoot "runtimes/$lang/verify.ps1"
        if (-not (Test-Path $langVerify)) {
            throw "Missing verification script for runtime '$lang' at $langVerify"
        }

        if ($Fast -and -not $Coverage) {
            Write-Host "==> [$lang] Running Fast Build, Architecture/SQL Guardrails & Unit Tests..." -ForegroundColor Cyan
            & pwsh -NoProfile -File $langVerify -Fast
        } else {
            Write-Host "==> [$lang] Running Zero-Warning Build, Architecture/SQL Guardrails, Unit + Integration Tests & >= 95% Coverage..." -ForegroundColor Cyan
            & pwsh -NoProfile -File $langVerify
        }
        if ($LASTEXITCODE -ne 0) {
            throw "Verification failed for runtime '$lang' (exit code $LASTEXITCODE)."
        }
    }

    Write-Host "==> [Polyglot SQL Gate] Auditing module SQL schema isolation across selected runtime(s)..." -ForegroundColor Cyan
    dotnet run scripts/PolyglotCli.cs -- audit-sql --runtime $Runtime

    if ($Conformance) {
        $confList = ($SelectedRuntimes -join ",")
        Write-Host "==> [Black-Box Conformance] Verifying runtime container(s) [$confList] against PostgreSQL 18..." -ForegroundColor Cyan
        $prevEnv = $env:APP_CONFORMANCE_RUNTIMES
        try {
            $env:APP_CONFORMANCE_RUNTIMES = $confList
            dotnet test tests/ModularMonolith.ConformanceTests/ModularMonolith.ConformanceTests.csproj --no-build --logger "console;verbosity=normal"
        }
        finally {
            $env:APP_CONFORMANCE_RUNTIMES = $prevEnv
        }
    }

    if (-not $SkipWeb) {
        Write-Host "==> [Web UI] Verifying React + TailwindCSS Tests (>= 90% Coverage) & Production Build..." -ForegroundColor Cyan
        Push-Location (Join-Path $RepoRoot "src/Web")
        try {
            if (-not (Test-Path "node_modules")) {
                npm ci
            }
            if (-not $Fast -or $Coverage) {
                npm run test:coverage
            }
            npm run build
        }
        finally {
            Pop-Location
        }
    }

    if ($IncludeCli -or ($Runtime -eq "all" -and -not $SkipWeb)) {
        Write-Host "==> [CLI] Verifying create-modular-monolith Tests (>= 90% Coverage)..." -ForegroundColor Cyan
        Push-Location (Join-Path $RepoRoot "cli/create-modular-monolith")
        try {
            if ($Fast -and -not $Coverage) {
                npm test
            } else {
                npm run test:coverage
            }
        }
        finally {
            Pop-Location
        }
    }

    Write-Host "`nAll quality gates passed." -ForegroundColor Green
}
finally {
    if ($CleanupDotNetCoverageDir -and (Test-Path $DotNetCoverageDir)) {
        Remove-Item -Path $DotNetCoverageDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    Pop-Location
}
