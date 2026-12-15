#!/usr/bin/env bash
set -euo pipefail

FAST=0
for arg in "$@"; do
    case "$arg" in
        --fast|-Fast)
            FAST=1
            ;;
        *)
            echo "Unknown argument: $arg" >&2
            exit 2
            ;;
    esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

PG_CONTAINER=""
DOCKER_NETWORK=""

cleanup() {
    if [ -n "$PG_CONTAINER" ]; then
        docker rm -f "$PG_CONTAINER" >/dev/null 2>&1 || true
    fi
    if [ -n "$DOCKER_NETWORK" ]; then
        docker network rm "$DOCKER_NETWORK" >/dev/null 2>&1 || true
    fi
    rm -f "$SCRIPT_DIR/.coverage" 2>/dev/null || true
    find "$SCRIPT_DIR" -type d -name "__pycache__" -exec rm -rf {} + 2>/dev/null || true
}
trap cleanup EXIT

export PYTHONDONTWRITEBYTECODE=1

find_python() {
    if [ -x ".venv/bin/python" ]; then
        echo "$SCRIPT_DIR/.venv/bin/python"
    elif command -v python3 >/dev/null 2>&1; then
        command -v python3
    elif command -v python >/dev/null 2>&1; then
        command -v python
    else
        echo ""
    fi
}

find_ruff() {
    if [ -x ".venv/bin/ruff" ]; then
        echo "$SCRIPT_DIR/.venv/bin/ruff"
    elif command -v ruff >/dev/null 2>&1; then
        command -v ruff
    else
        echo ""
    fi
}

wait_postgres_ready() {
    local container_name="$1"
    for _ in $(seq 1 150); do
        if docker exec "$container_name" pg_isready -U modular_monolith -d modular_monolith_test >/dev/null 2>&1; then
            return 0
        fi
        sleep 0.2
    done
    echo "PostgreSQL container '$container_name' did not become ready in time." >&2
    return 1
}

PYTHON_BIN="$(find_python)"
RUFF_BIN="$(find_ruff)"

if [ "$FAST" -eq 1 ]; then
    HAS_LOCAL_FAST_DEPS=0
    if [ -n "$PYTHON_BIN" ] && "$PYTHON_BIN" -c "import argon2, fastapi, jwt, psycopg, httpx" >/dev/null 2>&1; then
        HAS_LOCAL_FAST_DEPS=1
    fi

    if [ "$HAS_LOCAL_FAST_DEPS" -eq 1 ]; then
        echo "==> [1/3] Compiling Python modules & tests (fast mode)..."
        "$PYTHON_BIN" -m compileall -q modular_monolith tests

        if [ -n "$RUFF_BIN" ]; then
            echo "==> [2/3] Running ruff linter (zero-warning gate)..."
            "$RUFF_BIN" check modular_monolith tests
        else
            echo "==> [2/3] ruff not in host PATH (enforced in full mode & Dockerfile verify stage)."
        fi

        echo "==> [3/3] Running AST Architecture, SQL Schema & Unit Tests (fast mode)..."
        "$PYTHON_BIN" -B -m unittest discover -s tests -v
    else
        if ! command -v docker >/dev/null 2>&1; then
            echo "Local Python lacks runtime/test dependencies and Docker is not available." >&2
            exit 1
        fi

        echo "==> Local Python lacks full dependencies; running fast verification inside python:3.15-slim container..."
        read -r -d '' FAST_CONTAINER_SCRIPT <<'EOF' || true
set -euo pipefail
VENV="/opt/modular-monolith-venv"
STAMP="$VENV/.pyproject.sha256"
HASH="$(python -V 2>&1)-$(sha256sum /workspace/pyproject.toml | awk '{print $1}')"

if [ ! -x "$VENV/bin/python" ] || [ ! -f "$STAMP" ] || [ "$(cat "$STAMP")" != "$HASH" ] || ! "$VENV/bin/python" -m pip --version >/dev/null 2>&1 || ! "$VENV/bin/python" -c "import argon2, fastapi, jwt, psycopg, coverage, httpx" 2>/dev/null || [ ! -x "$VENV/bin/ruff" ]; then
    echo "==> Provisioning cached Python 3.15 test environment in volume modular-monolith-python-venv..."
    if ! "$VENV/bin/python" -m pip --version >/dev/null 2>&1; then
        find "$VENV" -mindepth 1 -delete
        python -m venv "$VENV"
    fi
    DEPS="$(python -c "import pathlib, tomllib; d = tomllib.loads(pathlib.Path('/workspace/pyproject.toml').read_text()); pkgs = list(d['project'].get('dependencies', [])) + list(d['project'].get('optional-dependencies', {}).get('dev', [])); print('\n'.join(pkgs))")"
    mapfile -t PKG_ARRAY <<< "$DEPS"
    "$VENV/bin/pip" install --quiet "${PKG_ARRAY[@]}"
    echo "$HASH" > "$STAMP"
fi

echo "==> [1/3] Compiling Python modules & tests (fast mode)..."
"$VENV/bin/python" -m compileall -q modular_monolith tests

echo "==> [2/3] Running ruff linter (zero-warning gate)..."
"$VENV/bin/ruff" check modular_monolith tests

echo "==> [3/3] Running AST Architecture, SQL Schema & Unit Tests (fast mode)..."
PYTHONPATH=/workspace "$VENV/bin/python" -B -m unittest discover -s tests -v
EOF

        docker run --rm \
            -v "${SCRIPT_DIR}:/workspace" \
            -v "modular-monolith-python-venv:/opt/modular-monolith-venv" \
            -v "modular-monolith-python-pip-cache:/root/.cache/pip" \
            -w /workspace \
            -e "PYTHONDONTWRITEBYTECODE=1" \
            -e "PYTHONUNBUFFERED=1" \
            -e "PIP_DISABLE_PIP_VERSION_CHECK=1" \
            python:3.15-slim \
            bash -c "$FAST_CONTAINER_SCRIPT"
    fi

    echo "Python runtime fast verification PASSED."
    exit 0
fi

HAS_LOCAL_DEPS=0
if [ -n "$PYTHON_BIN" ] && "$PYTHON_BIN" -c "import argon2, fastapi, jwt, psycopg, coverage, httpx" >/dev/null 2>&1; then
    HAS_LOCAL_DEPS=1
fi

RUN_ID="$(date +%s)-$$"

if [ "$HAS_LOCAL_DEPS" -eq 1 ]; then
    echo "==> Local Python environment has fastapi, psycopg, coverage, and httpx; running locally..."

    PG_START_PID=""
    if [ -z "${APP_TEST_DATABASE_URL:-}" ]; then
        if ! command -v docker >/dev/null 2>&1; then
            echo "Docker is required to start ephemeral PostgreSQL 18 when APP_TEST_DATABASE_URL is not set." >&2
            exit 1
        fi
        PG_CONTAINER="modular-monolith-py-verify-pg-${RUN_ID}"
        echo "==> Starting ephemeral postgres:18-alpine container '${PG_CONTAINER}' in background..."
        docker run -d --name "$PG_CONTAINER" \
            -p "127.0.0.1::5432" \
            -e "POSTGRES_USER=modular_monolith" \
            -e "POSTGRES_PASSWORD=modular_monolith_test_password" \
            -e "POSTGRES_DB=modular_monolith_test" \
            postgres:18-alpine \
            postgres -c fsync=off -c synchronous_commit=off -c full_page_writes=off >/dev/null &
        PG_START_PID=$!
    fi

    echo "==> [1/4] Compiling Python modules & tests..."
    "$PYTHON_BIN" -m compileall -q modular_monolith tests

    echo "==> [2/4] Running ruff linter (zero-warning gate)..."
    if [ -n "$RUFF_BIN" ]; then
        "$RUFF_BIN" check modular_monolith tests
    else
        "$PYTHON_BIN" -m ruff check modular_monolith tests
    fi

    if [ -n "$PG_START_PID" ]; then
        wait "$PG_START_PID"
        wait_postgres_ready "$PG_CONTAINER"
        HOST_PORT="$(docker port "$PG_CONTAINER" 5432/tcp | head -n 1 | awk -F: '{print $NF}')"
        export APP_TEST_DATABASE_URL="postgresql://modular_monolith:modular_monolith_test_password@127.0.0.1:${HOST_PORT}/modular_monolith_test"
    fi

    echo "==> [3/4] Running Architecture, Unit & PostgreSQL Integration Tests with coverage..."
    "$PYTHON_BIN" -B -m coverage run -m unittest discover -s tests -v

    echo "==> [4/4] Enforcing >= 95% line/statement coverage gate..."
    "$PYTHON_BIN" -m coverage report --fail-under=95
else
    if ! command -v docker >/dev/null 2>&1; then
        echo "Local Python lacks runtime/test dependencies and Docker is not available." >&2
        exit 1
    fi

    echo "==> Local Python lacks full dependencies; running verification inside python:3.15-slim container..."

    DOCKER_NET_ARGS=()
    if [ -z "${APP_TEST_DATABASE_URL:-}" ]; then
        DOCKER_NETWORK="modular-monolith-py-verify-net-${RUN_ID}"
        PG_CONTAINER="modular-monolith-py-verify-pg-${RUN_ID}"
        echo "==> Creating ephemeral Docker network '${DOCKER_NETWORK}' and postgres:18-alpine '${PG_CONTAINER}'..."
        docker network create "$DOCKER_NETWORK" >/dev/null
        docker run -d --name "$PG_CONTAINER" \
            --network "$DOCKER_NETWORK" \
            -e "POSTGRES_USER=modular_monolith" \
            -e "POSTGRES_PASSWORD=modular_monolith_test_password" \
            -e "POSTGRES_DB=modular_monolith_test" \
            postgres:18-alpine >/dev/null
        wait_postgres_ready "$PG_CONTAINER"
        CONTAINER_DB_URL="postgresql://modular_monolith:modular_monolith_test_password@${PG_CONTAINER}:5432/modular_monolith_test"
        DOCKER_NET_ARGS=(--network "$DOCKER_NETWORK")
    else
        CONTAINER_DB_URL="$(echo "$APP_TEST_DATABASE_URL" | sed -E 's/(127\.0\.0\.1|localhost)/host.docker.internal/g')"
        DOCKER_NET_ARGS=(--add-host=host.docker.internal:host-gateway)
    fi

    read -r -d '' CONTAINER_SCRIPT <<'EOF' || true
set -euo pipefail
VENV="/opt/modular-monolith-venv"
STAMP="$VENV/.pyproject.sha256"
HASH="$(python -V 2>&1)-$(sha256sum /workspace/pyproject.toml | awk '{print $1}')"

if [ ! -x "$VENV/bin/python" ] || [ ! -f "$STAMP" ] || [ "$(cat "$STAMP")" != "$HASH" ] || ! "$VENV/bin/python" -m pip --version >/dev/null 2>&1 || ! "$VENV/bin/python" -c "import argon2, fastapi, jwt, psycopg, coverage, httpx" 2>/dev/null || [ ! -x "$VENV/bin/ruff" ]; then
    echo "==> Provisioning cached Python 3.15 test environment in volume modular-monolith-python-venv..."
    if ! "$VENV/bin/python" -m pip --version >/dev/null 2>&1; then
        find "$VENV" -mindepth 1 -delete
        python -m venv "$VENV"
    fi
    DEPS="$(python -c "import pathlib, tomllib; d = tomllib.loads(pathlib.Path('/workspace/pyproject.toml').read_text()); pkgs = list(d['project'].get('dependencies', [])) + list(d['project'].get('optional-dependencies', {}).get('dev', [])); print('\n'.join(pkgs))")"
    mapfile -t PKG_ARRAY <<< "$DEPS"
    "$VENV/bin/pip" install --quiet "${PKG_ARRAY[@]}"
    echo "$HASH" > "$STAMP"
fi

echo "==> [1/4] Compiling Python modules & tests..."
"$VENV/bin/python" -m compileall -q modular_monolith tests

echo "==> [2/4] Running ruff linter (zero-warning gate)..."
"$VENV/bin/ruff" check modular_monolith tests

echo "==> [3/4] Running Architecture, Unit & PostgreSQL Integration Tests with coverage..."
PYTHONPATH=/workspace "$VENV/bin/coverage" run --data-file=/tmp/.coverage -m unittest discover -s tests -v

echo "==> [4/4] Enforcing >= 95% line/statement coverage gate..."
"$VENV/bin/coverage" report --data-file=/tmp/.coverage --fail-under=95
EOF

    docker run --rm \
        "${DOCKER_NET_ARGS[@]}" \
        -v "${SCRIPT_DIR}:/workspace" \
        -v "modular-monolith-python-venv:/opt/modular-monolith-venv" \
        -v "modular-monolith-python-pip-cache:/root/.cache/pip" \
        -w /workspace \
        -e "PYTHONDONTWRITEBYTECODE=1" \
        -e "PYTHONUNBUFFERED=1" \
        -e "PIP_DISABLE_PIP_VERSION_CHECK=1" \
        -e "APP_TEST_DATABASE_URL=${CONTAINER_DB_URL}" \
        python:3.15-slim \
        bash -c "$CONTAINER_SCRIPT"
fi

echo "Python runtime verification PASSED (>= 95% coverage)."
