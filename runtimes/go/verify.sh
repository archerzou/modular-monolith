#!/usr/bin/env bash
set -euo pipefail

FAST=false
for arg in "$@"; do
    case "$arg" in
        --fast)
            FAST=true
            ;;
        *)
            echo "Unknown argument: $arg" >&2
            exit 1
            ;;
    esac
done

GO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MIN_COVERAGE="95.0"

if [[ "${FAST}" == "true" ]]; then
    if command -v go >/dev/null 2>&1; then
        cd "${GO_ROOT}"
        echo "==> Running local go vet ./... (fast mode)"
        go vet ./...
        echo "==> Running local go test -v ./... (fast mode)"
        go test -v ./...
    else
        echo "==> Local 'go' toolchain not found; running fast verification inside golang:1.27-alpine container..."
        docker run --rm \
            -v "${GO_ROOT}:/workspace/runtimes/go" \
            -v modular-monolith-go-cache:/go/pkg/mod \
            -w /workspace/runtimes/go \
            golang:1.27-alpine \
            sh -c "go vet ./... && go test -v ./..."
    fi
    echo "==> Go 1.27 fast verification gates passed!"
    exit 0
fi

RUN_ID="$(date +%s)-$$"
PG_CONTAINER=""
RMQ_CONTAINER=""
DOCKER_NET=""
COVERAGE_FILE="${GO_ROOT}/coverage.out"

cleanup() {
    rm -f "${COVERAGE_FILE}" || true
    if [[ -n "${PG_CONTAINER}" ]]; then
        docker rm -f "${PG_CONTAINER}" >/dev/null 2>&1 || true
    fi
    if [[ -n "${RMQ_CONTAINER}" ]]; then
        docker rm -f "${RMQ_CONTAINER}" >/dev/null 2>&1 || true
    fi
    if [[ -n "${DOCKER_NET}" ]]; then
        docker network rm "${DOCKER_NET}" >/dev/null 2>&1 || true
    fi
}
trap cleanup EXIT

wait_for_pg() {
    local container="$1"
    echo "==> Waiting for PostgreSQL container '${container}' to become ready..."
    for _ in $(seq 1 150); do
        if docker exec "${container}" pg_isready -U modular_monolith -d modular_monolith_test >/dev/null 2>&1; then
            return 0
        fi
        sleep 0.2
    done
    echo "ERROR: PostgreSQL container '${container}' did not become ready in time." >&2
    return 1
}

wait_for_rabbitmq() {
    local container="$1"
    echo "==> Waiting for RabbitMQ container '${container}' to become ready..."
    for _ in $(seq 1 300); do
        if docker exec "${container}" rabbitmq-diagnostics -q check_port_connectivity >/dev/null 2>&1; then
            return 0
        fi
        sleep 0.5
    done
    echo "ERROR: RabbitMQ container '${container}' did not become ready in time." >&2
    return 1
}

# The RabbitMQ transport tests run against an ephemeral broker unless APP_TEST_RABBITMQ_URL is set.
RMQ_IMAGE="rabbitmq:4.2-alpine"

if command -v go >/dev/null 2>&1; then
    PG_START_PID=""
    RMQ_START_PID=""
    if [[ -z "${APP_TEST_RABBITMQ_URL:-}" ]]; then
        RMQ_CONTAINER="modular-monolith-go-rmq-${RUN_ID}"
        echo "==> Starting ephemeral ${RMQ_IMAGE} container '${RMQ_CONTAINER}' in background..."
        docker run -d --name "${RMQ_CONTAINER}" -p 127.0.0.1::5672 "${RMQ_IMAGE}" >/dev/null &
        RMQ_START_PID=$!
    fi
    if [[ -z "${APP_TEST_DATABASE_URL:-}" ]]; then
        PG_CONTAINER="modular-monolith-go-pg-${RUN_ID}"
        echo "==> Starting ephemeral postgres:18-alpine container '${PG_CONTAINER}' in background..."
        docker run -d --name "${PG_CONTAINER}" \
            -e POSTGRES_USER=modular_monolith \
            -e POSTGRES_PASSWORD=modular_monolith_test_password \
            -e POSTGRES_DB=modular_monolith_test \
            -p 127.0.0.1::5432 \
            postgres:18-alpine \
            postgres -c fsync=off -c synchronous_commit=off -c full_page_writes=off >/dev/null &
        PG_START_PID=$!
    fi

    cd "${GO_ROOT}"
    echo "==> Running local go vet ./..."
    go vet ./...

    if [[ -n "${PG_START_PID}" ]]; then
        wait "${PG_START_PID}"
        wait_for_pg "${PG_CONTAINER}"
        HOST_PORT="$(docker port "${PG_CONTAINER}" 5432/tcp | head -n1 | awk -F: '{print $NF}')"
        export APP_TEST_DATABASE_URL="postgres://modular_monolith:modular_monolith_test_password@127.0.0.1:${HOST_PORT}/modular_monolith_test?sslmode=disable"
    fi
    if [[ -n "${RMQ_START_PID}" ]]; then
        wait "${RMQ_START_PID}"
        wait_for_rabbitmq "${RMQ_CONTAINER}"
        RMQ_PORT="$(docker port "${RMQ_CONTAINER}" 5672/tcp | head -n1 | awk -F: '{print $NF}')"
        export APP_TEST_RABBITMQ_URL="amqp://guest:guest@127.0.0.1:${RMQ_PORT}/"
    fi

    echo "==> Running local go test with coverage (unit + PostgreSQL + RabbitMQ integration)..."
    go test -race -count=1 -coverprofile="${COVERAGE_FILE}" -coverpkg=./internal/... ./...
    go tool cover -func="${COVERAGE_FILE}"

    TOTAL="$(go tool cover -func="${COVERAGE_FILE}" | awk '/^total:/ { gsub(/%/, "", $NF); print $NF }')"
    echo "==> Go total statement coverage: ${TOTAL}%"
    awk -v t="${TOTAL}" -v min="${MIN_COVERAGE}" 'BEGIN { exit (t + 0 < min + 0) ? 1 : 0 }' || {
        echo "ERROR: Go statement coverage ${TOTAL}% is below the required ${MIN_COVERAGE}% threshold!" >&2
        exit 1
    }
else
    echo "==> Local 'go' toolchain not found; running full verification with coverage inside golang:1.27-alpine..."
    CONTAINER_DB_URL="${APP_TEST_DATABASE_URL:-}"
    CONTAINER_RMQ_URL="${APP_TEST_RABBITMQ_URL:-}"
    DOCKER_NET_ARGS=()

    if [[ -z "${CONTAINER_DB_URL}" || -z "${CONTAINER_RMQ_URL}" ]]; then
        DOCKER_NET="modular-monolith-go-net-${RUN_ID}"
        docker network create "${DOCKER_NET}" >/dev/null
        DOCKER_NET_ARGS=(--network "${DOCKER_NET}")
    fi

    if [[ -z "${CONTAINER_RMQ_URL}" ]]; then
        RMQ_CONTAINER="modular-monolith-go-rmq-${RUN_ID}"
        echo "==> Starting ephemeral ${RMQ_IMAGE} '${RMQ_CONTAINER}'..."
        docker run -d --name "${RMQ_CONTAINER}" --network "${DOCKER_NET}" "${RMQ_IMAGE}" >/dev/null
        wait_for_rabbitmq "${RMQ_CONTAINER}"
        CONTAINER_RMQ_URL="amqp://guest:guest@${RMQ_CONTAINER}:5672/"
    fi

    if [[ -z "${CONTAINER_DB_URL}" ]]; then
        PG_CONTAINER="modular-monolith-go-pg-${RUN_ID}"
        echo "==> Starting ephemeral postgres:18-alpine '${PG_CONTAINER}'..."
        docker run -d --name "${PG_CONTAINER}" --network "${DOCKER_NET}" \
            -e POSTGRES_USER=modular_monolith \
            -e POSTGRES_PASSWORD=modular_monolith_test_password \
            -e POSTGRES_DB=modular_monolith_test \
            postgres:18-alpine >/dev/null

        wait_for_pg "${PG_CONTAINER}"

        CONTAINER_DB_URL="postgres://modular_monolith:modular_monolith_test_password@${PG_CONTAINER}:5432/modular_monolith_test?sslmode=disable"
    fi

    docker run --rm \
        "${DOCKER_NET_ARGS[@]}" \
        -e "APP_TEST_DATABASE_URL=${CONTAINER_DB_URL}" \
        -e "APP_TEST_RABBITMQ_URL=${CONTAINER_RMQ_URL}" \
        -v "${GO_ROOT}:/workspace/runtimes/go" \
        -v modular-monolith-go-cache:/go/pkg/mod \
        -w /workspace/runtimes/go \
        golang:1.27-alpine \
        sh -c '
set -eu
go vet ./...
go test -count=1 -coverprofile=/tmp/coverage.out -coverpkg=./internal/... ./...
go tool cover -func=/tmp/coverage.out
TOTAL=$(go tool cover -func=/tmp/coverage.out | awk "/^total:/ { gsub(/%/, \"\", \$NF); print \$NF }")
echo "==> Go total statement coverage: ${TOTAL}%"
awk -v t="$TOTAL" -v min="95.0" "BEGIN { exit (t + 0 < min + 0) ? 1 : 0 }" || {
  echo "ERROR: Go statement coverage ${TOTAL}% is below the required 95.0% threshold!" >&2
  exit 1
}
'
fi

echo "==> Go 1.27 verification gates passed!"
