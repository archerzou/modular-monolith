#!/usr/bin/env bash
# Starts the three processes of the single app container and stops the container when any of them exits,
# so Docker's restart policy can bring the whole unit back.
set -uo pipefail

pids=()

stop_all() {
    kill -TERM "${pids[@]}" 2>/dev/null
    wait
}

trap 'stop_all; exit 0' TERM INT

echo "[start] ModularMonolith.Api on 127.0.0.1:8081"
(cd /app/api && exec su-exec app dotnet ModularMonolith.Api.dll) &
pids+=($!)

echo "[start] Traefik gateway on :8080"
su-exec app traefik --configFile=/etc/traefik/traefik.yml &
pids+=($!)

echo "[start] nginx (React UI) on :80"
nginx -g 'daemon off;' &
pids+=($!)

wait -n
code=$?
echo "[start] a process exited with code ${code}; stopping the container" >&2
stop_all
exit "${code}"
