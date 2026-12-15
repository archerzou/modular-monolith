#!/usr/bin/env bash
# Runtime benchmark: boots each runtime against a fresh PostgreSQL 18, seeds the same data set,
# and measures it with the k6 workload in k6/workload.js.
#
# Needs: Docker (with Compose v2), curl and jq. Works on Linux and macOS (bash 3.2).
#
#   benchmarks/run.sh                                  # all six runtimes, default profile
#   benchmarks/run.sh --runtimes rust,go --duration 30s
#   benchmarks/run.sh --api-cpuset 0-1 --db-cpuset 2-3 --k6-cpuset 4-7   # pin cores on a quiet Linux box
#   benchmarks/run.sh --k6-host me@mac-mini.local --api-address 192.168.1.20  # load from a second machine
#
# Results go to benchmarks/results/runs/<timestamp>-<label>/ (one folder per runtime plus results.json),
# and --publish also copies results.json to benchmarks/results/latest.json, which modularmonolith.com reads.
set -euo pipefail

BENCH_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$BENCH_DIR/.." && pwd)"

RUNTIMES="dotnet,rust,go,java,typescript,python"
RATE=400
VUS=64
DURATION=60s
WARMUP=30s
LABEL="$(hostname -s 2>/dev/null || hostname)"
SKIP_BUILD=0
PUBLISH=0
COOLDOWN=10
WEIGHTS=""
SUSTAINED=0
COMPILE=1
COMPILE_RUNS=3
SUSTAINED_DURATION=120s
SUSTAINED_PROBE=30s
SUSTAINED_PROBES=6
SUSTAINED_ATTEMPTS=4
SUSTAINED_P99_MS=100
SUSTAINED_DROPPED_PCT=0.1
SUSTAINED_DRAIN=5
REPEATS=3
SIGNIN_VUS=32
SIGNIN_DURATION=30s
K6_HOST=""
API_ADDRESS=""
export BENCH_API_CPUS="${BENCH_API_CPUS:-2}"
export BENCH_DB_CPUS="${BENCH_DB_CPUS:-2}"
export BENCH_API_MEMORY="${BENCH_API_MEMORY:-2g}"
export BENCH_DB_MEMORY="${BENCH_DB_MEMORY:-2g}"
export BENCH_API_CPUSET="${BENCH_API_CPUSET:-}"
export BENCH_DB_CPUSET="${BENCH_DB_CPUSET:-}"
export BENCH_K6_CPUSET="${BENCH_K6_CPUSET:-}"
export BENCH_WAL_GB="${BENCH_WAL_GB:-8}"
export BENCH_K6_VERSION="${BENCH_K6_VERSION:-2.4.0}"

usage() {
  sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
  cat <<EOF

Options:
  --runtimes LIST     comma-separated runtimes (default: $RUNTIMES)
  --rate N            steady phase arrival rate, requests/s (default: $RATE)
  --vus N             capacity phase virtual users (default: $VUS)
  --repeats N         measure every runtime N times, in rounds that rotate the order; the median is reported (default: $REPEATS)
  --signin-vus N      virtual users of the sign-in phase (default: $SIGNIN_VUS)
  --signin-duration D length of the sign-in phase (default: $SIGNIN_DURATION)
  --duration D        length of each measured phase (default: $DURATION)
  --warmup D          unmeasured warm-up before the phases (default: $WARMUP)
  --sustained-duration D  how long the sustained rate is held to confirm it (default: $SUSTAINED_DURATION)
  --sustained-probe D     length of each probe of the search for that rate (default: $SUSTAINED_PROBE)
  --sustained-p99 MS      p99 latency limit a sustained rate must stay under (default: $SUSTAINED_P99_MS)
  --sustained-dropped PCT share of requests k6 may fail to start on time, in percent (default: $SUSTAINED_DROPPED_PCT)
  --sustained-drain S     seconds the saga backlog may take to clear after the hold (default: $SUSTAINED_DRAIN)
  --sustained             also search for the rate the runtime holds (off by default; 9 minutes or more per runtime)
  --no-compile        skip the compile times (benchmarks/compile.sh; a few minutes per runtime, most for Rust)
  --compile-runs N    builds per compile time, the median is reported (default: $COMPILE_RUNS)
  --label NAME        machine label in the results (default: hostname)
  --api-cpus N        CPU quota of the runtime container (default: $BENCH_API_CPUS)
  --db-cpus N         CPU quota of PostgreSQL (default: $BENCH_DB_CPUS)
  --wal-gb N          WAL PostgreSQL keeps ready for reuse, written once per runtime before measuring (default: $BENCH_WAL_GB)
  --api-cpuset SET    pin the runtime to these cores (Linux), e.g. 0-1
  --db-cpuset SET     pin PostgreSQL to these cores
  --k6-cpuset SET     pin the load generator to these cores
  --k6-host SSH       run k6 on another machine over SSH (needs Docker there); the runtime's port 8080 is
                      published on this machine and requests cross the real network
  --api-address ADDR  address the k6 machine uses to reach this one (required with --k6-host)
  --skip-build        reuse existing mm-bench/<runtime>:local images
  --weights JSON      override action weights for an experiment, e.g. '{"login":0,"register":0}'
  --publish           copy the run's results.json to benchmarks/results/latest.json
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --runtimes) RUNTIMES="$2"; shift 2 ;;
    --rate) RATE="$2"; shift 2 ;;
    --vus) VUS="$2"; shift 2 ;;
    --repeats) REPEATS="$2"; shift 2 ;;
    --signin-vus) SIGNIN_VUS="$2"; shift 2 ;;
    --signin-duration) SIGNIN_DURATION="$2"; shift 2 ;;
    --duration) DURATION="$2"; shift 2 ;;
    --warmup) WARMUP="$2"; shift 2 ;;
    --sustained-duration) SUSTAINED_DURATION="$2"; shift 2 ;;
    --sustained-probe) SUSTAINED_PROBE="$2"; shift 2 ;;
    --sustained-p99) SUSTAINED_P99_MS="$2"; shift 2 ;;
    --sustained-dropped) SUSTAINED_DROPPED_PCT="$2"; shift 2 ;;
    --sustained-drain) SUSTAINED_DRAIN="$2"; shift 2 ;;
    --sustained) SUSTAINED=1; shift ;;
    --no-compile) COMPILE=0; shift ;;
    --compile-runs) COMPILE_RUNS="$2"; shift 2 ;;
    --label) LABEL="$2"; shift 2 ;;
    --api-cpus) BENCH_API_CPUS="$2"; shift 2 ;;
    --db-cpus) BENCH_DB_CPUS="$2"; shift 2 ;;
    --wal-gb) BENCH_WAL_GB="$2"; shift 2 ;;
    --api-cpuset) BENCH_API_CPUSET="$2"; shift 2 ;;
    --db-cpuset) BENCH_DB_CPUSET="$2"; shift 2 ;;
    --k6-cpuset) BENCH_K6_CPUSET="$2"; shift 2 ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --publish) PUBLISH=1; shift ;;
    --cooldown) COOLDOWN="$2"; shift 2 ;;
    --weights) WEIGHTS="$2"; shift 2 ;;
    --k6-host) K6_HOST="$2"; shift 2 ;;
    --api-address) API_ADDRESS="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage; exit 2 ;;
  esac
done

for tool in docker curl jq; do
  command -v "$tool" >/dev/null 2>&1 || { echo "missing required tool: $tool" >&2; exit 1; }
done

# Runtimes that run one process per core (TypeScript, Python) start one worker per API core, as they would in
# production. The others are multi-threaded and ignore it. The 64 database connections are split across workers.
API_WORKERS="${BENCH_API_CPUS%%.*}"
export BENCH_API_WORKERS="${BENCH_API_WORKERS:-$(( API_WORKERS > 0 ? API_WORKERS : 1 ))}"

if [ -n "$K6_HOST" ] && [ -z "$API_ADDRESS" ]; then
  echo "--k6-host needs --api-address (this machine's address as the k6 machine sees it)" >&2; exit 2
fi

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
RUN_DIR="$BENCH_DIR/results/runs/$STAMP-$LABEL"
SCRATCH="$BENCH_DIR/results/.scratch"
mkdir -p "$RUN_DIR" "$SCRATCH"
export BENCH_OUT_DIR="$SCRATCH"
export BENCH_UID="$(id -u)"

COMPOSE="docker compose --progress quiet -f $BENCH_DIR/compose.yaml"
export BENCH_WAL_MAX_GB=$(( BENCH_WAL_GB * 2 ))
# With a remote load generator the runtime is published on the host so the k6 machine can reach it.
[ -z "$K6_HOST" ] || COMPOSE="$COMPOSE -f $BENCH_DIR/compose.remote-load.yaml"
REMOTE_DIR=".mm-bench"
DOCKER_SOCK="$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null | sed 's#^unix://##')"
[ -S "$DOCKER_SOCK" ] || DOCKER_SOCK=/var/run/docker.sock

log() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }

now_ms() {
  # macOS date has no %N.
  if date +%s%N 2>/dev/null | grep -qv N; then echo $(( $(date +%s%N) / 1000000 )); else python3 -c 'import time; print(int(time.time()*1000))'; fi
}

psql_q() {
  $COMPOSE exec -T postgres psql -U modular_monolith -d modular_monolith -AtX -v ON_ERROR_STOP=1 -c "$1"
}

# Statements on the maintenance database, each one outside a transaction (DROP DATABASE and CHECKPOINT need that).
psql_admin() {
  local args=() sql
  for sql in "$@"; do args+=(-c "$sql"); done
  $COMPOSE exec -T postgres psql -U modular_monolith -d postgres -AtX -v ON_ERROR_STOP=1 "${args[@]}"
}

# HTTP calls from inside the network (busybox wget in the postgres image), so no host port is published.
api_get() {
  $COMPOSE exec -T postgres wget -qO- "http://api:8080$1"
}

api_post() {
  $COMPOSE exec -T postgres wget -qO- --header 'Content-Type: application/json' --post-data "$2" "http://api:8080$1"
}

container_id() { $COMPOSE ps -q "$1"; }

# One NDJSON line per second: cumulative CPU nanoseconds and working-set memory of the runtime and PostgreSQL.
start_sampler() {
  local out="$1" api_id db_id
  api_id="$(container_id api)"; db_id="$(container_id postgres)"
  (
    while :; do
      t="$(now_ms)"
      a="$(curl -s --unix-socket "$DOCKER_SOCK" "http://localhost/containers/$api_id/stats?stream=false&one-shot=true" || true)"
      d="$(curl -s --unix-socket "$DOCKER_SOCK" "http://localhost/containers/$db_id/stats?stream=false&one-shot=true" || true)"
      jq -nc --argjson t "$t" --argjson a "${a:-null}" --argjson d "${d:-null}" '
        def s: if . == null then null else {cpu: .cpu_stats.cpu_usage.total_usage,
          mem: ((.memory_stats.usage // 0) - (.memory_stats.stats.inactive_file // .memory_stats.stats.total_inactive_file // 0))} end;
        {t: $t, api: ($a | s), db: ($d | s)}' >> "$out" 2>/dev/null || true
      sleep 1
    done
  ) &
  SAMPLER_PID=$!
}

stop_sampler() {
  kill "$SAMPLER_PID" 2>/dev/null || true
  wait "$SAMPLER_PID" 2>/dev/null || true
}

# CPU (average and peak cores) and memory (average and peak MiB) for one container over a sample file.
summarize_samples() {
  jq -s --arg c "$2" '
    map(select(.[$c] != null and .[$c].cpu != null)) as $s
    | if ($s | length) < 2 then null else
      [range(1; $s | length) as $i | (($s[$i][$c].cpu - $s[$i-1][$c].cpu) / 1e6) / ($s[$i].t - $s[$i-1].t)] as $cores
      | {
          cpuCoresAvg: ((($s[-1][$c].cpu - $s[0][$c].cpu) / 1e6) / ($s[-1].t - $s[0].t)),
          cpuCoresPeak: ($cores | max),
          cpuSeconds: (($s[-1][$c].cpu - $s[0][$c].cpu) / 1e9),
          memoryMiBAvg: (($s | map(.[$c].mem) | add) / ($s | length) / 1048576),
          memoryMiBPeak: (($s | map(.[$c].mem) | max) / 1048576)
        } end' "$1"
}

DB_STATS_SQL="SELECT json_build_object(
  'xactCommit', xact_commit, 'xactRollback', xact_rollback,
  'tupReturned', tup_returned, 'tupFetched', tup_fetched, 'tupInserted', tup_inserted,
  'tupUpdated', tup_updated, 'tupDeleted', tup_deleted, 'blksRead', blks_read, 'blksHit', blks_hit,
  'statementCalls', (SELECT coalesce(sum(calls), 0) FROM bench.pg_stat_statements(true) WHERE dbid = d.datid),
  'statementMs', (SELECT coalesce(sum(total_exec_time), 0) FROM bench.pg_stat_statements(true) WHERE dbid = d.datid),
  'connections', (SELECT count(*) FROM pg_stat_activity WHERE datname = d.datname AND backend_type = 'client backend'))
  FROM pg_stat_database d WHERE datname = current_database()"

BACKLOG_SQL="SELECT (SELECT count(*) FROM orders.orders WHERE status = 'PendingStock')
  + (SELECT count(*) FROM users.outbox_messages WHERE processed_on_utc IS NULL AND attempt_count < 10)
  + (SELECT count(*) FROM catalog.outbox_messages WHERE processed_on_utc IS NULL AND attempt_count < 10)
  + (SELECT count(*) FROM inventory.outbox_messages WHERE processed_on_utc IS NULL AND attempt_count < 10)
  + (SELECT count(*) FROM orders.outbox_messages WHERE processed_on_utc IS NULL AND attempt_count < 10)
  + (SELECT count(*) FROM shipments.outbox_messages WHERE processed_on_utc IS NULL AND attempt_count < 10)"

# Seconds until every placed order has left PendingStock and every outbox is empty; null when that takes
# longer than the limit (first argument, 300 seconds by default). Callers capture stdout, so the log goes to stderr.
# The backlog it starts from (rows, null when the query failed) is left in $SCRATCH/backlog-rows.
wait_for_drain() {
  local limit="${1:-300}" start backlog first=1
  start="$(now_ms)"
  while :; do
    backlog="$(psql_q "$BACKLOG_SQL" 2>/dev/null || echo unknown)"
    if [ "$first" -eq 1 ]; then
      first=0
      case "$backlog" in ''|*[!0-9]*) echo null ;; *) echo "$backlog" ;; esac > "$SCRATCH/backlog-rows"
    fi
    if [ "$backlog" = "0" ]; then break; fi
    if [ $(( $(now_ms) - start )) -gt $(( limit * 1000 )) ]; then
      log "  backlog did not drain within ${limit}s ($backlog left)" >&2; echo "null"; return
    fi
    sleep 0.5
  done
  jq -n --argjson ms "$(( $(now_ms) - start ))" '$ms / 1000'
}

# Runs a k6 script. Arguments after the script are k6 options (-e NAME=value).
# With --k6-host the scripts are copied to the k6 machine, run there in Docker, and the outputs copied back.
run_k6() {
  local script="$1"; shift
  if [ -z "$K6_HOST" ]; then
    $COMPOSE --profile load run --rm --no-deps "$@" k6 run --quiet "k6/$script"
    return
  fi
  local args="" a out
  for a in "$@"; do args="$args $(printf '%q' "$a")"; done
  # Each k6 run gets a folder of its own. Reusing one and deleting the previous summaries breaks on
  # Docker Desktop (macOS): its file share keeps the deleted names cached and the container then
  # cannot create a file of the same name again, so the summary is lost.
  out="out-$STAMP-$(date +%s)-$RANDOM"
  # seed.json goes over so the workload can read it; k6 writes its summaries next to it.
  # find, not a glob: zsh (the macOS login shell) aborts on a pattern that matches nothing.
  ssh "$K6_HOST" "mkdir -p $REMOTE_DIR/k6 $REMOTE_DIR/$out && find $REMOTE_DIR -mindepth 1 -maxdepth 1 -name 'out*' ! -name $out -exec rm -rf {} +"
  scp -q "$BENCH_DIR"/k6/*.js "$K6_HOST:$REMOTE_DIR/k6/"
  [ ! -s "$SCRATCH/seed.json" ] || scp -q "$SCRATCH/seed.json" "$K6_HOST:$REMOTE_DIR/$out/seed.json"
  # shellcheck disable=SC2029  # expanded locally on purpose
  ssh "$K6_HOST" "cd $REMOTE_DIR && docker run --rm --user \$(id -u) -v \"\$PWD/k6:/bench/k6:ro\" -v \"\$PWD/$out:/bench/out\" -w /bench \
    -e BASE_URL=http://$API_ADDRESS:8080 -e K6_NO_USAGE_REPORT=true grafana/k6:$BENCH_K6_VERSION run --quiet$args k6/$script"
  scp -q "$K6_HOST:$REMOTE_DIR/$out/*.json" "$SCRATCH/" 2>/dev/null || true
}

# Measures one phase into $out/$phase.json. The arrival rate and the duration default to the run's profile.
measure_phase() {
  local runtime="$1" phase="$2" out="$3" rate="${4:-$RATE}" duration="${5:-$DURATION}" samples before after drain backlog_rows phase_started
  samples="$out/samples-$phase.ndjson"
  : > "$samples"
  psql_q "SELECT bench.pg_stat_statements_reset()" >/dev/null
  before="$(psql_q "$DB_STATS_SQL")"
  phase_started="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  # A summary left over from an earlier run must never be read as this one's.
  rm -f "$SCRATCH/k6-$phase.json"
  start_sampler "$samples"
  run_k6 workload.js -e PHASE="$phase" -e RATE="$rate" -e VUS="$VUS" -e SIGNIN_VUS="$SIGNIN_VUS" -e DURATION="$duration" -e WEIGHTS="$WEIGHTS"
  stop_sampler
  after="$(psql_q "$DB_STATS_SQL")"
  # Timed from the moment the load stops, before anything else is collected.
  drain="$(wait_for_drain)"
  backlog_rows="$(cat "$SCRATCH/backlog-rows")"
  [ -s "$SCRATCH/k6-$phase.json" ] || { log "$runtime: the $phase phase produced no summary"; return 1; }
  cp "$SCRATCH/k6-$phase.json" "$out/k6-$phase.json"
  # Keep the runtime's warnings and errors from this phase next to the results, for diagnosing failures.
  # Kept whole (stack traces included) only when it mentions a failure.
  $COMPOSE logs --no-color --no-log-prefix --since "$phase_started" api > "$out/api-$phase.log" 2>&1 || true
  if grep -qiE 'error|fail|exception|panic|timeout|refused' "$out/api-$phase.log"; then
    tail -n 5000 "$out/api-$phase.log" > "$out/api-$phase.log.tmp" && mv "$out/api-$phase.log.tmp" "$out/api-$phase.log"
  else
    rm -f "$out/api-$phase.log"
  fi
  log "  $phase: async backlog of $backlog_rows rows drained in ${drain}s"
  jq -n \
    --slurpfile k6 "$out/k6-$phase.json" \
    --argjson api "$(summarize_samples "$samples" api)" \
    --argjson db "$(summarize_samples "$samples" db)" \
    --argjson before "$before" --argjson after "$after" \
    --argjson drain "$drain" --argjson backlogRows "$backlog_rows" '
    ($k6[0]) as $k
    | ($after | with_entries(.value = (.value - ($before[.key] // 0)))) as $d
    | $k + {
        backlogDrainSeconds: $drain,
        # Requests per second counting the time the saga needs to finish the work they started: a runtime that
        # answers faster by leaving orders in PendingStock pays for it here. null when the backlog did not drain.
        settledRps: (if $drain == null then null else $k.requests / ($k.durationSeconds + $drain) end),
        backlogRowsAtEnd: $backlogRows,
        api: $api,
        db: ($db + {
          transactionsPerSecond: ($d.xactCommit / $k.durationSeconds),
          queriesPerSecond: ($after.statementCalls / $k.durationSeconds),
          queriesPerRequest: (if $k.requests > 0 then $after.statementCalls / $k.requests else null end),
          dbTimeMsPerRequest: (if $k.requests > 0 then $after.statementMs / $k.requests else null end),
          rowsReadPerRequest: (if $k.requests > 0 then ($d.tupFetched) / $k.requests else null end),
          rowsWrittenPerRequest: (if $k.requests > 0 then ($d.tupInserted + $d.tupUpdated + $d.tupDeleted) / $k.requests else null end),
          cacheHitRatio: (if ($d.blksHit + $d.blksRead) > 0 then $d.blksHit / ($d.blksHit + $d.blksRead) else null end),
          rollbacks: $d.xactRollback,
          connectionsAtEnd: $after.connections
        }),
        cpuMsPerRequest: (if $k.requests > 0 and $api != null then ($api.cpuSeconds * 1000 / $k.requests) else null end)
      }' > "$out/$phase.json"
}

# The limits a sustained run missed, as a JSON array (empty when it kept up). Arguments: a k6 summary, the
# seconds the backlog took to clear after it (or null) and the limit for that.
sustained_missed() {
  jq -c --argjson drain "$2" --argjson drainLimit "$3" --argjson p99 "$SUSTAINED_P99_MS" --argjson dropped "$SUSTAINED_DROPPED_PCT" '
    [ (if .failedRate > 0.001 or .checksFailed > 0 then "errors" else empty end),
      (if .latencyMs.p99 > $p99 then "latency" else empty end),
      (if .droppedIterations > (.iterations + .droppedIterations) * $dropped / 100 then "dropped" else empty end),
      (if $drain == null or $drain > $drainLimit then "backlog" else empty end) ]' "$1"
}

# One line of the search's record: what was asked for, what came out and which limits were missed.
sustained_record() {
  jq -c --argjson rate "$2" --argjson drain "$3" --argjson backlogRows "$4" --argjson missed "$5" '
    {targetRate: $rate, rps, p99: .latencyMs.p99, max: .latencyMs.max, failedRate, droppedIterations,
     backlogRowsAtEnd: $backlogRows, backlogDrainSeconds: $drain, keptUp: ($missed | length == 0), missed: $missed}' "$1"
}

# A new PostgreSQL has no finished WAL segments to reuse, so under load it creates one every second or so:
# 16 MB of zeros written and synced while every commit waits, and twice the WAL bytes on the disk. A server
# that has been running for a while renames old segments instead. So the segments are written once here,
# before anything is measured, and the same PostgreSQL then serves every data set of this runtime.
start_database() {
  local runtime="$1" segments=$(( BENCH_WAL_GB * 64 ))
  log "$runtime: starting a fresh PostgreSQL and writing ${BENCH_WAL_GB}GB of WAL segments for it to reuse"
  $COMPOSE down -v --remove-orphans >/dev/null 2>&1 || true
  $COMPOSE up -d --wait postgres >/dev/null
  psql_admin "DO \$\$ BEGIN FOR i IN 1..$segments LOOP
                PERFORM pg_logical_emit_message(false, 'bench', 'segment'); PERFORM pg_switch_wal();
              END LOOP; END \$\$" "CHECKPOINT" >/dev/null \
    || { log "$runtime: could not prepare PostgreSQL's WAL"; return 1; }
}

# An empty database in the running PostgreSQL and a new runtime process. READY_MS is the time to the first 200
# from /ready.
start_stack() {
  local runtime="$1" t0
  log "$runtime: creating an empty database"
  $COMPOSE rm -sf api >/dev/null 2>&1 || true
  psql_admin "DROP DATABASE IF EXISTS modular_monolith WITH (FORCE)" "CREATE DATABASE modular_monolith" >/dev/null \
    && psql_q "CREATE SCHEMA IF NOT EXISTS bench; CREATE EXTENSION IF NOT EXISTS pg_stat_statements SCHEMA bench;" >/dev/null \
    && psql_admin "CHECKPOINT" >/dev/null \
    || { log "$runtime: could not prepare the benchmark database in PostgreSQL"; return 1; }

  log "$runtime: starting the runtime"
  t0="$(now_ms)"
  $COMPOSE up -d --no-deps api >/dev/null
  until api_get /ready >/dev/null 2>&1; do
    if [ $(( $(now_ms) - t0 )) -gt 300000 ]; then
      log "$runtime: not ready after 300s"; $COMPOSE logs --tail 50 api; return 1
    fi
    sleep 0.2
  done
  READY_MS=$(( $(now_ms) - t0 ))
}

# Seeds the data set through the public API and warms the runtime up, unmeasured.
seed_and_warm_up() {
  local runtime="$1" user
  log "$runtime: seeding the data set"
  for user in admin warehouse; do
    api_post /api/users/register "{\"email\":\"$user@bench.local\",\"password\":\"Bench!Password123\",\"firstName\":\"Bench\",\"lastName\":\"$user\"}" >/dev/null
  done
  psql_q "UPDATE users.user_roles SET role_name = 'Admin' WHERE user_id = (SELECT id FROM users.users WHERE email = 'admin@bench.local');
          UPDATE users.user_roles SET role_name = 'WarehouseOperator' WHERE user_id = (SELECT id FROM users.users WHERE email = 'warehouse@bench.local');" >/dev/null
  rm -f "$SCRATCH/seed.json"
  run_k6 seed.js
  [ -s "$SCRATCH/seed.json" ] || { log "$runtime: seeding failed"; return 1; }

  log "$runtime: warm-up ($WARMUP)"
  run_k6 workload.js -e PHASE=warmup -e WARMUP_DURATION="$WARMUP" -e WEIGHTS="$WEIGHTS" >/dev/null
  wait_for_drain >/dev/null
}

# The search and every hold start from the seeded data set, so no rate is measured against the rows an
# earlier phase or a failed hold left behind.
fresh_data_set() {
  start_stack "$1" && seed_and_warm_up "$1"
}

# Finds the highest arrival rate the runtime keeps up with and measures it into $out/sustained.json.
# The capacity phase gives the ceiling: its closed loop runs the runtime flat out, where latency is whatever the
# queue makes it and the saga falls behind. Short probes bisect between zero and that ceiling to find where to
# start. That rate is then held for the full duration, because a saga that keeps up for 30 seconds can still fall
# behind over minutes. A hold that fails is repeated lower, four attempts at most: when the backlog was the problem
# the hold itself shows how much the saga got through (rate x duration / (duration + drain)), and the next attempt
# runs 5% under that; otherwise it runs 10% lower.
measure_sustained() {
  local runtime="$1" out="$2" summary="$SCRATCH/k6-sustained.json" probes="$out/probes.ndjson" holds="$out/holds.ndjson"
  local lo=0 hi rate drain missed probe_drain i attempt=0 kept_up=false
  hi="$(jq '.iterations / .durationSeconds | floor' "$out/capacity.json")"
  # A short probe builds less backlog than the hold does, so it gets less time to clear it.
  probe_drain="$(jq -n --argjson d "$SUSTAINED_DRAIN" '[$d, 1] | min')"
  : > "$probes"; : > "$holds"
  fresh_data_set "$runtime" || return 1
  for i in $(seq 1 "$SUSTAINED_PROBES"); do
    rate=$(( (lo + hi) / 2 ))
    [ "$rate" -gt "$lo" ] || break
    rm -f "$summary"
    run_k6 workload.js -e PHASE=sustained -e RATE="$rate" -e DURATION="$SUSTAINED_PROBE" -e WEIGHTS="$WEIGHTS" >/dev/null
    drain="$(wait_for_drain 600)"
    [ -s "$summary" ] || { log "$runtime: the sustained probe at $rate/s produced no summary"; return 1; }
    missed="$(sustained_missed "$summary" "$drain" "$probe_drain")"
    sustained_record "$summary" "$rate" "$drain" "$(cat "$SCRATCH/backlog-rows")" "$missed" >> "$probes"
    log "  probe at $rate/s: $(echo "$missed" | jq -r 'if length == 0 then "kept up" else "missed " + join(", ") end') (p99 $(jq '.latencyMs.p99 * 100 | floor / 100' "$summary") ms, backlog drained in ${drain}s)"
    if [ "$missed" = "[]" ]; then lo="$rate"; else hi="$rate"; fi
  done

  rate="$lo"
  while [ "$rate" -gt 0 ] && [ "$attempt" -lt "$SUSTAINED_ATTEMPTS" ]; do
    attempt=$(( attempt + 1 ))
    fresh_data_set "$runtime" || return 1
    log "$runtime: sustained phase ($rate/s for $SUSTAINED_DURATION, attempt $attempt)"
    measure_phase "$runtime" sustained "$out" "$rate" "$SUSTAINED_DURATION" || return 1
    drain="$(jq .backlogDrainSeconds "$out/sustained.json")"
    missed="$(sustained_missed "$out/sustained.json" "$drain" "$SUSTAINED_DRAIN")"
    sustained_record "$out/sustained.json" "$rate" "$drain" "$(jq .backlogRowsAtEnd "$out/sustained.json")" "$missed" >> "$holds"
    if [ "$missed" = "[]" ]; then kept_up=true; break; fi
    log "  did not keep up (missed $(echo "$missed" | jq -r 'join(", ")'))"
    [ "$attempt" -lt "$SUSTAINED_ATTEMPTS" ] || break
    rate="$(jq -n --argjson rate "$rate" --argjson drain "$drain" --argjson missed "$missed" --slurpfile hold "$out/sustained.json" '
      $hold[0].durationSeconds as $t
      | if ($missed | index("backlog")) == null then $rate * 0.9
        elif $drain == null then $rate * 0.5
        else [$rate * 0.95 * $t / ($t + $drain), $rate * 0.95] | min end | floor')"
  done
  # No probe passed: there is no measurement, only the probes that failed.
  [ -s "$out/sustained.json" ] || echo '{"phase": "sustained"}' > "$out/sustained.json"
  jq --argjson rate "$rate" --argjson keptUp "$kept_up" --slurpfile probes "$probes" --slurpfile holds "$holds" \
    '. + {targetRate: $rate, keptUp: $keptUp, missed: ($holds[-1].missed // null), holds: $holds, probes: $probes}' \
    "$out/sustained.json" > "$out/sustained.json.tmp" && mv "$out/sustained.json.tmp" "$out/sustained.json"
}

# One measurement of one runtime: round $2 of $REPEATS, into $RUN_DIR/<runtime>/round-<n>/result.json. The image is
# built and the compile times are measured in the first round only.
bench_runtime() {
  local runtime="$1" round="$2" out="$RUN_DIR/$1/round-$2" ready_ms idle_samples arch image_bytes
  mkdir -p "$out"
  export BENCH_RUNTIME="$runtime"

  if [ "$round" -eq 1 ] && [ "$SKIP_BUILD" -eq 0 ]; then
    log "$runtime: building image"
    docker build -q -f "$REPO_ROOT/runtimes/$runtime/Dockerfile" -t "mm-bench/$runtime:local" "$REPO_ROOT" >/dev/null
  fi
  image_bytes="$(docker image inspect -f '{{.Size}}' "mm-bench/$runtime:local")"

  # Compile times come first, while nothing else runs on the machine. A failure here costs only this number.
  echo null > "$out/compile.json"
  if [ "$round" -eq 1 ] && [ "$COMPILE" -eq 1 ]; then
    if "$BENCH_DIR/compile.sh" --runtimes "$runtime" --runs "$COMPILE_RUNS" --json "$out/compile-all.json" >/dev/null; then
      jq --arg id "$runtime" '.[$id]' "$out/compile-all.json" > "$out/compile.json"
    else
      log "$runtime: compile times could not be measured"
    fi
    rm -f "$out/compile-all.json"
  fi

  start_database "$runtime" || return 1
  start_stack "$runtime" || return 1
  ready_ms="$READY_MS"
  arch="$(api_get /api/system/architecture)"
  log "$runtime: round $round of $REPEATS, ready in ${ready_ms}ms ($(echo "$arch" | jq -r .runtime))"

  sleep 5
  idle_samples="$out/samples-idle.ndjson"; : > "$idle_samples"
  start_sampler "$idle_samples"; sleep 5; stop_sampler

  seed_and_warm_up "$runtime" || return 1

  log "$runtime: steady phase ($RATE req/s for $DURATION)"
  measure_phase "$runtime" steady "$out"
  log "$runtime: capacity phase ($VUS VUs for $DURATION, without sign-ins)"
  measure_phase "$runtime" capacity "$out"
  log "$runtime: sign-in phase ($SIGNIN_VUS VUs for $SIGNIN_DURATION)"
  measure_phase "$runtime" signin "$out" "$RATE" "$SIGNIN_DURATION"
  echo null > "$out/sustained.json"
  if [ "$SUSTAINED" -eq 1 ]; then
    log "$runtime: looking for the sustained rate ($SUSTAINED_PROBES probes of $SUSTAINED_PROBE)"
    rm -f "$out/sustained.json"
    measure_sustained "$runtime" "$out" || return 1
  fi

  jq -n \
    --arg id "$runtime" --argjson arch "$arch" --argjson readyMs "$ready_ms" --argjson imageBytes "$image_bytes" \
    --argjson idle "$(summarize_samples "$idle_samples" api)" \
    --slurpfile steady "$out/steady.json" --slurpfile capacity "$out/capacity.json" --slurpfile signin "$out/signin.json" \
    --slurpfile sustained "$out/sustained.json" --slurpfile compile "$out/compile.json" '
    { id: $id, runtime: $arch.runtime, startupMs: $readyMs, imageMiB: ($imageBytes / 1048576),
      idleMemoryMiB: ($idle.memoryMiBAvg // null), compile: $compile[0],
      steady: $steady[0], capacity: $capacity[0], signin: $signin[0], sustained: $sustained[0] }' > "$out/result.json"
  rm -f "$out"/samples-*.ndjson "$out"/k6-*.json "$out/steady.json" "$out/capacity.json" "$out/signin.json" \
    "$out/sustained.json" "$out/probes.ndjson" "$out/holds.ndjson" "$out/compile.json"
  $COMPOSE down -v --remove-orphans >/dev/null 2>&1 || true
}

# Combines the rounds of one runtime into $RUN_DIR/<runtime>/result.json. The round with the median settled capacity
# rate is reported whole, so its numbers stay consistent with each other, and repeats lists every round's headline
# numbers to show the spread. The compile times come from the first round.
combine_rounds() {
  local runtime="$1" files
  files="$(ls "$RUN_DIR/$runtime"/round-*/result.json 2>/dev/null || true)"
  [ -n "$files" ] || return 1
  # shellcheck disable=SC2086
  jq -s '
    def spread(f): (map(f) | map(select(. != null))) as $v
      | {values: $v, min: ($v | min), max: ($v | max)};
    (map(select(.compile != null)) | first | .compile // null) as $compile
    | (sort_by(.capacity.settledRps // -1)) as $sorted
    | $sorted[(($sorted | length) - 1) / 2 | floor]
    + { compile: $compile,
        repeats: { count: length,
                   capacitySettledRps: spread(.capacity.settledRps), capacityRps: spread(.capacity.rps),
                   signinRps: spread(.signin.rps), steadyP99Ms: spread(.steady.latencyMs.p99) } }' $files \
    > "$RUN_DIR/$runtime/result.json"
}

host_json() {
  local os cpu cores mem
  os="$(uname -sm)"
  if [ "$(uname -s)" = "Darwin" ]; then
    cpu="$(sysctl -n machdep.cpu.brand_string)"; cores="$(sysctl -n hw.ncpu)"; mem="$(( $(sysctl -n hw.memsize) / 1073741824 ))"
  else
    cpu="$(grep -m1 'model name' /proc/cpuinfo | cut -d: -f2- | sed 's/^ *//')"; cores="$(nproc)"
    mem="$(( $(grep MemTotal /proc/meminfo | awk '{print $2}') / 1048576 ))"
  fi
  jq -n --arg label "$LABEL" --arg os "$os" --arg cpu "$cpu" --argjson cores "$cores" --argjson mem "$mem" \
    --arg docker "$(docker version --format '{{.Server.Version}}')" --argjson load "$(load_host_json)" \
    '{label: $label, os: $os, cpu: $cpu, logicalCores: $cores, memoryGiB: $mem, docker: $docker, loadGenerator: $load}'
}

# Where k6 ran: this machine over the Docker network, or another machine over the real network.
load_host_json() {
  if [ -z "$K6_HOST" ]; then
    jq -n --arg cpuset "$BENCH_K6_CPUSET" '{machine: "same", network: "docker bridge", cpuset: (if $cpuset == "" then null else $cpuset end)}'
    return
  fi
  ssh "$K6_HOST" 'os="$(uname -sm)"; if [ "$(uname -s)" = Darwin ]; then cpu="$(sysctl -n machdep.cpu.brand_string)"; cores="$(sysctl -n hw.ncpu)";
    else cpu="$(grep -m1 "model name" /proc/cpuinfo | cut -d: -f2- | sed "s/^ *//")"; cores="$(nproc)"; fi
    printf "%s\n%s\n%s\n%s\n" "$(hostname -s 2>/dev/null || hostname)" "$os" "$cpu" "$cores"' | {
    read -r name; read -r os; read -r cpu; read -r cores
    jq -n --arg name "$name" --arg os "$os" --arg cpu "$cpu" --argjson cores "${cores:-0}" \
      '{machine: "separate", network: "LAN", label: $name, os: $os, cpu: $cpu, logicalCores: $cores}'
  }
}

trap 'stop_sampler 2>/dev/null || true; $COMPOSE down -v --remove-orphans >/dev/null 2>&1 || true' EXIT
SAMPLER_PID=""

log "run $STAMP on $LABEL: runtimes=$RUNTIMES rate=$RATE vus=$VUS duration=$DURATION sustained=$([ "$SUSTAINED" -eq 1 ] && echo "$SUSTAINED_DURATION" || echo off)"
# A failed pull (rate limit, offline) is fine when the image is already there.
pull() { docker pull -q "$1" >/dev/null 2>&1 || docker image inspect "$1" >/dev/null; }
pull postgres:18-alpine
if [ -z "$K6_HOST" ]; then
  pull "grafana/k6:$BENCH_K6_VERSION"
else
  ssh "$K6_HOST" "docker pull -q grafana/k6:$BENCH_K6_VERSION >/dev/null 2>&1 || docker image inspect grafana/k6:$BENCH_K6_VERSION >/dev/null"
  log "load generator: $K6_HOST -> http://$API_ADDRESS:8080"
fi

# Every runtime is measured once per round, and each round starts one runtime further down the list, so no
# runtime is always measured first or last.
LIST="$(echo "$RUNTIMES" | tr ',' ' ')"
COUNT="$(echo "$LIST" | wc -w | tr -d ' ')"
for round in $(seq 1 "$REPEATS"); do
  order=()
  i=0
  for runtime in $LIST; do
    order[$(( (i + (round - 1) * (COUNT - 1)) % COUNT ))]="$runtime"; i=$(( i + 1 ))
  done
  log "round $round of $REPEATS: ${order[*]}"
  for runtime in "${order[@]}"; do
    if ! bench_runtime "$runtime" "$round"; then
      log "$runtime: round $round FAILED, continuing with the next runtime"
      $COMPOSE down -v --remove-orphans >/dev/null 2>&1 || true
    fi
    sleep "$COOLDOWN"
  done
done
COMPLETED=""
for runtime in $LIST; do
  if combine_rounds "$runtime"; then COMPLETED="$COMPLETED $runtime"; else log "$runtime: no round completed"; fi
done
rm -f "$SCRATCH/seed.json"

result_files=""
for runtime in $COMPLETED; do result_files="$result_files $RUN_DIR/$runtime/result.json"; done
[ -n "$result_files" ] || { log "no runtime completed"; exit 1; }

# shellcheck disable=SC2086
jq -s \
  --arg stamp "$STAMP" --arg commit "$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || echo unknown)" \
  --argjson host "$(host_json)" \
  --arg rate "$RATE" --arg vus "$VUS" --arg duration "$DURATION" --arg warmup "$WARMUP" \
  --arg apiCpus "$BENCH_API_CPUS" --arg dbCpus "$BENCH_DB_CPUS" --arg apiMem "$BENCH_API_MEMORY" --arg dbMem "$BENCH_DB_MEMORY" \
  --arg k6 "$BENCH_K6_VERSION" --arg weights "$WEIGHTS" \
  --arg repeats "$REPEATS" --arg signinVus "$SIGNIN_VUS" --arg signinDuration "$SIGNIN_DURATION" \
  --argjson sustained "$SUSTAINED" --arg sustainedDuration "$SUSTAINED_DURATION" --arg sustainedProbe "$SUSTAINED_PROBE" \
  --argjson sustainedP99 "$SUSTAINED_P99_MS" --argjson sustainedDrain "$SUSTAINED_DRAIN" --argjson sustainedDropped "$SUSTAINED_DROPPED_PCT" '
  { schemaVersion: 2,
    runAt: ($stamp | strptime("%Y%m%dT%H%M%SZ") | todate),
    commit: $commit,
    host: $host,
    profile: { steadyRate: ($rate | tonumber), capacityVus: ($vus | tonumber), phaseDuration: $duration, warmup: $warmup,
               repeats: ($repeats | tonumber), signinVus: ($signinVus | tonumber), signinDuration: $signinDuration,
               capacityExcludes: ["login", "register"], rankedBy: "capacity.settledRps",
               apiCpus: ($apiCpus | tonumber), dbCpus: ($dbCpus | tonumber), apiMemory: $apiMem, dbMemory: $dbMem,
               k6: $k6, postgres: "18", weightOverrides: (if $weights == "" then null else ($weights | fromjson) end),
               sustained: (if $sustained == 1 then { duration: $sustainedDuration, probeDuration: $sustainedProbe,
                 p99LimitMs: $sustainedP99, droppedLimitPercent: $sustainedDropped, backlogDrainLimitSeconds: $sustainedDrain } else null end) },
    runtimes: (. | sort_by(-(.capacity.settledRps // 0))) }' $result_files > "$RUN_DIR/results.json"

log "results: $RUN_DIR/results.json"
if [ "$SUSTAINED" -eq 1 ]; then
  jq -r '.runtimes[] | [.id, (.capacity.rps|floor), (if .sustained != null and .sustained.keptUp then (.sustained.rps|floor) else "-" end),
      (.steady.latencyMs.p99*100|floor/100), (.steady.api.memoryMiBAvg|floor)] | @tsv' "$RUN_DIR/results.json" \
    | awk 'BEGIN{printf "%-12s %12s %16s %16s %12s\n","runtime","max req/s","sustained req/s","p99 @steady ms","memory MiB"} {printf "%-12s %12s %16s %16s %12s\n",$1,$2,$3,$4,$5}'
else
  jq -r '.runtimes[] | [.id, (.capacity.settledRps|floor),
      "\(.repeats.capacitySettledRps.min|floor)-\(.repeats.capacitySettledRps.max|floor)",
      (.capacity.rps|floor), (.signin.rps*10|floor/10), (.steady.latencyMs.p99*100|floor/100), (.steady.api.memoryMiBAvg|floor),
      (.compile.cleanSeconds // "-")] | @tsv' "$RUN_DIR/results.json" \
    | awk 'BEGIN{printf "%-12s %12s %15s %12s %12s %16s %12s %15s\n","runtime","settled r/s","range","max req/s","sign-ins/s","p99 @steady ms","memory MiB","clean build s"}
           {printf "%-12s %12s %15s %12s %12s %16s %12s %15s\n",$1,$2,$3,$4,$5,$6,$7,$8}'
fi

if [ "$PUBLISH" -eq 1 ]; then
  cp "$RUN_DIR/results.json" "$BENCH_DIR/results/latest.json"
  log "published to benchmarks/results/latest.json"
fi
