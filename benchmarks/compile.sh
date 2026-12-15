#!/usr/bin/env bash
# Compile-time benchmark: how long each runtime takes to build, measured inside its own toolchain image.
#
# Two times per runtime, each the median of several builds, with dependencies downloaded beforehand so the
# network is never part of a number:
#   clean        the build the runtime's Dockerfile ships (release configuration), from sources only
#   incremental  the build a developer repeats while working, after adding one declaration to the
#                place-order use case
#
# Needs: Docker and jq. Works on Linux and macOS (bash 3.2). The checkout is mounted read-only; nothing is
# built or changed in it.
#
#   benchmarks/compile.sh                          # all six runtimes
#   benchmarks/compile.sh --runtimes rust,go --runs 5
#   benchmarks/compile.sh --json out.json          # also write the results as JSON
set -euo pipefail

BENCH_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$BENCH_DIR/.." && pwd)"

RUNTIMES="dotnet,rust,go,java,typescript,python"
RUNS=3
JSON=""
# Extra `docker run` arguments, for example proxy settings on a machine that needs them to download dependencies.
DOCKER_ARGS="${BENCH_COMPILE_DOCKER_ARGS:-}"

usage() {
  sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'
  cat <<EOF

Options:
  --runtimes LIST   comma-separated runtimes (default: $RUNTIMES)
  --runs N          builds per measurement; the median is reported (default: $RUNS)
  --json FILE       write the results to FILE as a JSON object keyed by runtime
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --runtimes) RUNTIMES="$2"; shift 2 ;;
    --runs) RUNS="$2"; shift 2 ;;
    --json) JSON="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

log() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*" >&2; }

# The toolchain is the first stage of the runtime's Dockerfile, so it can never drift from what is shipped.
toolchain_image() { awk '/^FROM /{print $2; exit}' "$REPO_ROOT/runtimes/$1/Dockerfile"; }

# Prints the runtime's result as one JSON object.
compile_runtime() {
  local runtime="$1" image out
  image="$(toolchain_image "$runtime")"
  [ -f "$BENCH_DIR/compile/$runtime.sh" ] || { log "$runtime: no recipe in benchmarks/compile/"; return 1; }
  log "$runtime: $RUNS clean and $RUNS incremental builds in $image"
  # /work is an anonymous volume: native file system speed, and removed with the container.
  # shellcheck disable=SC2086
  out="$(docker run --rm $DOCKER_ARGS -v "$REPO_ROOT:/repo:ro" -v /work "$image" \
    sh /repo/benchmarks/compile/driver.sh "$runtime" "$RUNS")" || { log "$runtime: build failed"; return 1; }
  printf '%s\n' "$out" | jq -Rn --arg image "$image" --argjson runs "$RUNS" '
    def median: sort | if length == 0 then null elif length % 2 == 1 then .[length / 2 | floor]
      else ((.[length / 2 - 1] + .[length / 2]) / 2 * 100 | round / 100) end;
    [inputs] as $lines
    | ($lines | map(select(startswith("TIME clean ")) | ltrimstr("TIME clean ") | tonumber)) as $clean
    | ($lines | map(select(startswith("TIME incremental ")) | ltrimstr("TIME incremental ") | tonumber)) as $incremental
    | { cleanSeconds: ($clean | median), incrementalSeconds: ($incremental | median),
        cleanRuns: $clean, incrementalRuns: $incremental, runs: $runs,
        cleanCommand: ($lines | map(select(startswith("COMMAND clean ")) | ltrimstr("COMMAND clean ")) | first),
        incrementalCommand: ($lines | map(select(startswith("COMMAND incremental ")) | ltrimstr("COMMAND incremental ")) | first),
        changedFile: ($lines | map(select(startswith("FILE ")) | ltrimstr("FILE ")) | first),
        toolchainImage: $image }'
}

results='{}'
failed=0
IFS=',' read -r -a runtime_list <<< "$RUNTIMES"
for runtime in "${runtime_list[@]}"; do
  if result="$(compile_runtime "$runtime")"; then
    results="$(jq -n --argjson all "$results" --arg id "$runtime" --argjson r "$result" '$all + {($id): $r}')"
  else
    failed=1
  fi
done

if [ -n "$JSON" ]; then
  printf '%s\n' "$results" > "$JSON"
fi

printf '%s\n' "$results" | jq -r 'to_entries[] | [.key, .value.cleanSeconds, .value.incrementalSeconds, .value.cleanCommand] | @tsv' \
  | awk -F'\t' 'BEGIN{printf "%-12s %10s %15s   %s\n","runtime","clean s","incremental s","clean build"} {printf "%-12s %10.2f %15.2f   %s\n",$1,$2,$3,$4}'

exit "$failed"
