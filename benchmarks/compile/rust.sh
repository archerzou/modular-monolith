# Rust: release build of the API binary and every dependency crate, as in runtimes/rust/Dockerfile
# (cargo chef cook + cargo build there), then dev-profile builds for the edit loop.
CLEAN_COMMAND="cargo build --release"
DEV_COMMAND="cargo build"
EDIT_FILE="crates/modules/src/orders/features/place_order.rs"

copy_sources() { cp -R /repo/runtimes/rust/Cargo.toml /repo/runtimes/rust/Cargo.lock /repo/runtimes/rust/crates .; }

fetch_dependencies() { cargo fetch --locked; }

clean_reset() { rm -rf target; }

clean_build() { cargo build --release --offline -p modular-monolith-api; }

dev_build() { cargo build --offline -p modular-monolith-api; }

edit_snippet() { printf '\npub fn compile_benchmark_edit_%s() -> u32 {\n    %s\n}\n' "$1" "$1"; }
