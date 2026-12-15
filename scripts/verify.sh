#!/usr/bin/env bash
set -euo pipefail

FAST=false
SKIP_WEB=false
INCLUDE_CLI=false
COVERAGE=false
CONFORMANCE=false
RUNTIME="dotnet"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --fast) FAST=true; shift ;;
    --skip-web) SKIP_WEB=true; shift ;;
    --include-cli) INCLUDE_CLI=true; shift ;;
    --coverage) COVERAGE=true; shift ;;
    --conformance) CONFORMANCE=true; shift ;;
    --runtime) RUNTIME="$2"; shift 2 ;;
    --runtime=*) RUNTIME="${1#*=}"; shift ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

DOTNET_COVERAGE_DIR=""
CLEANUP_DOTNET_COVERAGE_DIR=false
PARALLEL_LOG_DIR=""
cleanup() {
  if [ "$CLEANUP_DOTNET_COVERAGE_DIR" = true ] && [ -n "$DOTNET_COVERAGE_DIR" ] && [ -d "$DOTNET_COVERAGE_DIR" ]; then
    rm -rf "$DOTNET_COVERAGE_DIR" || true
  fi
  if [ -n "$PARALLEL_LOG_DIR" ] && [ -d "$PARALLEL_LOG_DIR" ]; then
    rm -rf "$PARALLEL_LOG_DIR" || true
  fi
}
trap cleanup EXIT

if [ "$RUNTIME" = "all" ]; then
  RUNTIMES=("dotnet" "rust" "go" "typescript" "python" "java")
else
  RUNTIMES=("$RUNTIME")
fi

contains_dotnet=false
for r in "${RUNTIMES[@]}"; do
  if [ "$r" = "dotnet" ]; then contains_dotnet=true; fi
done

PREPULL_PIDS=()
if [ "$FAST" = false ] && { [ "$contains_dotnet" = true ] || [ "$CONFORMANCE" = true ]; } && command -v docker >/dev/null 2>&1; then
  for img in "postgres:18-alpine" "testcontainers/ryuk:0.14.0"; do
    if ! docker image inspect "$img" >/dev/null 2>&1; then
      docker pull -q "$img" >/dev/null 2>&1 &
      PREPULL_PIDS+=($!)
    fi
  done
fi

if [ "$contains_dotnet" = true ]; then
  echo "==> [.NET 11] Restoring & compiling ModularMonolith.slnx (TreatWarningsAsErrors=true)..."
  dotnet build ModularMonolith.slnx
elif [ "$CONFORMANCE" = true ]; then
  echo "==> [.NET 11] Restoring & compiling ModularMonolith.ConformanceTests..."
  dotnet build tests/ModularMonolith.ConformanceTests/ModularMonolith.ConformanceTests.csproj
fi

RAN_SQL_AUDIT=false

if [ "$contains_dotnet" = true ]; then
  if [ "$FAST" = true ] && [ "$COVERAGE" = false ]; then
    echo "==> [.NET 11] Running Architecture & Schema-per-Module Guardrails..."
    dotnet test tests/ModularMonolith.ArchitectureTests/ModularMonolith.ArchitectureTests.csproj --no-build

    echo "==> [.NET 11] Running Domain & Channels Pub/Sub Unit Tests (fast mode)..."
    dotnet test tests/ModularMonolith.UnitTests/ModularMonolith.UnitTests.csproj --no-build
  else
    if [ "$COVERAGE" = true ]; then
      DOTNET_COVERAGE_DIR="$REPO_ROOT/coverage"
      rm -rf "$DOTNET_COVERAGE_DIR"
    else
      DOTNET_COVERAGE_DIR="$REPO_ROOT/artifacts/coverage-dotnet-$$-$(date +%s)"
      CLEANUP_DOTNET_COVERAGE_DIR=true
    fi
    mkdir -p "$DOTNET_COVERAGE_DIR"

    if [ "$FAST" = false ]; then
      for pid in "${PREPULL_PIDS[@]}"; do
        wait "$pid" 2>/dev/null || true
      done
      PREPULL_PIDS=()

      PARALLEL_LOG_DIR="$(mktemp -d)"
      echo "==> [.NET 11] Running Architecture, Unit (coverage), Integration (coverage) & SQL Audit in parallel..."

      dotnet test tests/ModularMonolith.ArchitectureTests/ModularMonolith.ArchitectureTests.csproj --no-build \
        > "$PARALLEL_LOG_DIR/arch.log" 2>&1 &
      PID_ARCH=$!

      dotnet test tests/ModularMonolith.UnitTests/ModularMonolith.UnitTests.csproj --no-build \
        --settings tests/coverage.runsettings \
        --collect:"XPlat Code Coverage" \
        --results-directory "$DOTNET_COVERAGE_DIR/unit" \
        > "$PARALLEL_LOG_DIR/unit.log" 2>&1 &
      PID_UNIT=$!

      dotnet test tests/ModularMonolith.IntegrationTests/ModularMonolith.IntegrationTests.csproj --no-build \
        --settings tests/coverage.runsettings \
        --collect:"XPlat Code Coverage" \
        --results-directory "$DOTNET_COVERAGE_DIR/integration" \
        > "$PARALLEL_LOG_DIR/integration.log" 2>&1 &
      PID_INTEG=$!

      PID_SQL=""
      if [ "$RUNTIME" = "dotnet" ]; then
        dotnet run scripts/PolyglotCli.cs -- audit-sql --runtime dotnet \
          > "$PARALLEL_LOG_DIR/sql.log" 2>&1 &
        PID_SQL=$!
        RAN_SQL_AUDIT=true
      fi

      FAIL=0
      wait "$PID_ARCH" || FAIL=1
      echo "--- [.NET 11] Architecture & Schema-per-Module Guardrails ---"
      cat "$PARALLEL_LOG_DIR/arch.log"

      wait "$PID_UNIT" || FAIL=1
      echo "--- [.NET 11] Domain & Channels Pub/Sub Unit Tests ---"
      cat "$PARALLEL_LOG_DIR/unit.log"

      wait "$PID_INTEG" || FAIL=1
      echo "--- [.NET 11] PostgreSQL Testcontainers Integration Tests ---"
      cat "$PARALLEL_LOG_DIR/integration.log"

      if [ -n "$PID_SQL" ]; then
        wait "$PID_SQL" || FAIL=1
        echo "--- [Polyglot SQL Gate] ---"
        cat "$PARALLEL_LOG_DIR/sql.log"
      fi

      if [ "$FAIL" -ne 0 ]; then
        exit 1
      fi

      echo "==> [.NET 11] Enforcing >= 95% merged line coverage gate..."
      dotnet run scripts/CheckDotNetCoverage.cs -- "$DOTNET_COVERAGE_DIR" --min 95
    else
      echo "==> [.NET 11] Running Architecture & Schema-per-Module Guardrails..."
      dotnet test tests/ModularMonolith.ArchitectureTests/ModularMonolith.ArchitectureTests.csproj --no-build

      echo "==> [.NET 11] Running Domain & Channels Pub/Sub Unit Tests with coverage..."
      dotnet test tests/ModularMonolith.UnitTests/ModularMonolith.UnitTests.csproj --no-build \
        --settings tests/coverage.runsettings \
        --collect:"XPlat Code Coverage" \
        --results-directory "$DOTNET_COVERAGE_DIR/unit"
    fi
  fi
fi

for r in "${RUNTIMES[@]}"; do
  if [ "$r" != "dotnet" ]; then
    if [ "$FAST" = true ] && [ "$COVERAGE" = false ]; then
      echo "==> [$r] Running Fast Build, Architecture/SQL Guardrails & Unit Tests..."
      bash "$REPO_ROOT/runtimes/$r/verify.sh" --fast
    else
      echo "==> [$r] Running Zero-Warning Build, Architecture/SQL Guardrails, Unit + Integration Tests & >= 95% Coverage..."
      bash "$REPO_ROOT/runtimes/$r/verify.sh"
    fi
  fi
done

if [ "$RAN_SQL_AUDIT" = false ]; then
  echo "==> [Polyglot SQL Gate] Auditing module SQL schema isolation across selected runtime(s)..."
  dotnet run scripts/PolyglotCli.cs -- audit-sql --runtime "$RUNTIME"
fi

if [ "$CONFORMANCE" = true ]; then
  for pid in "${PREPULL_PIDS[@]}"; do
    wait "$pid" 2>/dev/null || true
  done
  CONF_LIST="$(IFS=,; echo "${RUNTIMES[*]}")"
  echo "==> [Black-Box Conformance] Verifying runtime container(s) [$CONF_LIST] against PostgreSQL 18..."
  APP_CONFORMANCE_RUNTIMES="$CONF_LIST" dotnet test tests/ModularMonolith.ConformanceTests/ModularMonolith.ConformanceTests.csproj --no-build --logger "console;verbosity=normal"
fi

if [ "$SKIP_WEB" = false ]; then
  echo "==> [Web UI] Verifying React + TailwindCSS Tests (>= 90% Coverage) & Production Build..."
  (
    cd "$REPO_ROOT/src/Web"
    if [ ! -d "node_modules" ]; then
      npm ci
    fi
    if [ "$FAST" = false ] || [ "$COVERAGE" = true ]; then
      npm run test:coverage
    fi
    npm run build
  )
fi

if [ "$INCLUDE_CLI" = true ] || { [ "$RUNTIME" = "all" ] && [ "$SKIP_WEB" = false ]; }; then
  echo "==> [CLI] Verifying create-modular-monolith Tests (>= 90% Coverage)..."
  (
    cd "$REPO_ROOT/cli/create-modular-monolith"
    if [ "$FAST" = true ] && [ "$COVERAGE" = false ]; then
      npm test
    else
      npm run test:coverage
    fi
  )
fi

echo "All quality gates passed."
