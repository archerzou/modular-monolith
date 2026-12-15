# TypeScript: tsc emitting dist/ as in runtimes/typescript/Dockerfile, then the type check a developer runs
# (the dev server itself, tsx, strips types without checking them).
CLEAN_COMMAND="tsc -p tsconfig.build.json"
DEV_COMMAND="tsc --noEmit"
EDIT_FILE="src/modules/orders/features/place-order.ts"

copy_sources() {
  cp /repo/runtimes/typescript/package.json /repo/runtimes/typescript/package-lock.json \
     /repo/runtimes/typescript/tsconfig.json /repo/runtimes/typescript/tsconfig.build.json .
  cp -R /repo/runtimes/typescript/src /repo/runtimes/typescript/tests .
}

fetch_dependencies() { npm ci; }

clean_reset() { rm -rf dist; }

clean_build() { npm run build; }

dev_build() { npm run typecheck; }

edit_snippet() { printf '\nexport const compileBenchmarkEdit%s = %s;\n' "$1" "$1"; }
