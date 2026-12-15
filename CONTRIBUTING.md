# Contributing to the Modular Monolith reference app

## Prerequisites

- **.NET 11 SDK** (`11.0.100`+, pinned via [global.json](global.json))
- **Node.js 22+** and **npm**
- **Docker** (for `docker-compose.yml` and `Testcontainers.PostgreSql` integration tests)

## Workflow

1. Read [AGENTS.md](AGENTS.md) and keep every change scoped to its owning module (`src/Api/Modules/<Module>/`).
2. Run the fast verification gate during inner-loop iteration:
   ```powershell
   ./scripts/verify.ps1 -Fast -SkipWeb
   # or: ./scripts/verify.sh --fast --skip-web
   ```
3. Before opening a pull request, run the full quality gate:
   ```powershell
   ./scripts/verify.ps1
   # or: ./scripts/verify.sh
   ```
4. Ensure:
   - `dotnet build ModularMonolith.slnx` finishes with **0 warnings and 0 errors**.
   - `ModularMonolith.ArchitectureTests` confirms strict module boundaries, acyclic project references, `snake_case` schema ownership, and zero `public` or cross-schema SQL queries.
   - Contended domain invariants include a PostgreSQL integration test in `ModularMonolith.IntegrationTests`.
