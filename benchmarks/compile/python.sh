# Python has no build step: the interpreter compiles a module to bytecode the first time it is imported.
# What is timed is that compilation done ahead of time for the whole package (python -m compileall), so the
# number is comparable in kind, and then the same command after a change, which recompiles the changed file.
CLEAN_COMMAND="python -m compileall (no build step)"
DEV_COMMAND="python -m compileall (changed files)"
EDIT_FILE="modular_monolith/modules/orders/features/place_order.py"

copy_sources() { cp -R /repo/runtimes/python/modular_monolith .; }

fetch_dependencies() { :; }

clean_reset() { find . -type d -name __pycache__ -prune -exec rm -rf {} +; }

clean_build() { python -m compileall -q modular_monolith; }

dev_build() { python -m compileall -q modular_monolith; }

edit_snippet() { printf '\nCOMPILE_BENCHMARK_EDIT_%s = %s\n' "$1" "$1"; }
