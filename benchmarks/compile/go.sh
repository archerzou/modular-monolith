# Go: the static binary of runtimes/go/Dockerfile built with an empty build cache (so the standard library and
# every dependency compile too), then plain builds for the edit loop.
CLEAN_COMMAND="go build -trimpath -ldflags=\"-s -w\""
DEV_COMMAND="go build"
EDIT_FILE="internal/modules/orders/features/place_order.go"
export CGO_ENABLED=0 GOFLAGS=-buildvcs=false

copy_sources() { cp -R /repo/runtimes/go/. .; }

fetch_dependencies() { go mod download; }

clean_reset() { go clean -cache; rm -rf /tmp/out; }

clean_build() { GOPROXY=off go build -trimpath -ldflags="-s -w" -o /tmp/out/modular-monolith-api ./cmd/modular-monolith-api; }

dev_build() { GOPROXY=off go build -o /tmp/dev/modular-monolith-api ./cmd/modular-monolith-api; }

edit_snippet() { printf '\n// CompileBenchmarkEdit%s exists only to give the compiler a change.\nfunc CompileBenchmarkEdit%s() int { return %s }\n' "$1" "$1" "$1"; }
