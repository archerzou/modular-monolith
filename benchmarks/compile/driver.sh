#!/bin/sh
# Runs inside a runtime's toolchain image (started by benchmarks/compile.sh) and prints one "TIME <kind> <seconds>"
# line per timed build. The repository is mounted read-only at /repo; everything is built in /work.
#
#   driver.sh <runtime> <runs>
#
# Each runtime has a recipe next to this file with the same five steps: copy_sources, fetch_dependencies,
# clean_reset + clean_build (the build its Dockerfile ships, from nothing but sources and downloaded dependencies),
# and dev_build (the build a developer repeats while working). Downloads are never timed.
set -eu

RUNTIME="$1"
RUNS="$2"
. "/repo/benchmarks/compile/$RUNTIME.sh"

# Seconds since boot with 10 ms resolution; unlike `date +%N` it works the same in every image.
now() { cut -d' ' -f1 /proc/uptime; }

# Runs a step quietly and shows its output only when it fails.
quiet() {
  "$@" > /tmp/step.log 2>&1 || { cat /tmp/step.log >&2; echo "$RUNTIME: step '$*' failed" >&2; exit 1; }
}

timed() {
  start="$(now)"
  quiet "$2"
  end="$(now)"
  awk -v kind="$1" -v s="$start" -v e="$end" 'BEGIN { printf "TIME %s %.2f\n", kind, e - s }'
}

mkdir -p /work
cd /work
quiet copy_sources
quiet fetch_dependencies

echo "COMMAND clean $CLEAN_COMMAND"
echo "COMMAND incremental $DEV_COMMAND"
echo "FILE $EDIT_FILE"

i=1
while [ "$i" -le "$RUNS" ]; do
  quiet clean_reset
  timed clean clean_build
  i=$((i + 1))
done

# The first development build is not timed: it is the state a developer is in before the change.
quiet dev_build
i=1
while [ "$i" -le "$RUNS" ]; do
  # A new declaration, not a comment, so the compiler has something to emit and nothing is served from a cache.
  edit_snippet "$i" >> "$EDIT_FILE"
  timed incremental dev_build
  i=$((i + 1))
done
