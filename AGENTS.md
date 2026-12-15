# Modular Monolith — Agentic Playbook (.NET 11 · Rust · Go · TypeScript · Python · Java)

This repository is a production-grade **Polyglot Modular Monolith** baseline and **Software Factory** engineered for autonomous AI coding agents and human teams. It implements an **"Invariant Core + Thin Language Harness"**: the architecture, module boundaries, PostgreSQL 18 schema-per-module isolation, topic pub/sub choreography (in-memory bounded channels or RabbitMQ), OpenTelemetry observability, 42-endpoint HTTP API surface, React 19 operations UI, and automated guardrails stay **100% identical**—only the implementation language changes (`dotnet` in `src/`, plus drop-in runtimes under `runtimes/{rust,go,typescript,python,java}/`).

## Parallel Development & Git Worktrees (Mandatory)

All code changes, feature branches, bug fixes, and agent sessions in this repository **MUST** run inside an isolated Git worktree under `.worktrees/` (untracked/gitignored) rather than editing the primary checkout directly. This keeps the root working tree clean and allows multiple agents and developers to work in parallel without colliding on files, builds, or branches.

Every agent owns the full lifecycle from worktree creation through PR merge and cleanup:

```sh
# 1. Fetch latest main and create an isolated worktree under .worktrees/<task-name>
git fetch origin
git worktree add -b feat/<task-name> .worktrees/<task-name> origin/main

# 2. Do ALL edits, builds, verification gates, and small commits inside .worktrees/<task-name>
cd .worktrees/<task-name>
git config user.name "Milan Jovanović"
git config user.email "milannis.995@gmail.com"

# 3. Push the branch, open a PR to main, and follow CI checks until green
git push -u origin feat/<task-name>
gh pr create --fill
gh pr checks --watch

# 4. After the PR is merged into main, clean up the worktree and branch (from repo root)
git worktree remove .worktrees/<task-name>
git branch -d feat/<task-name>
git worktree prune
```

- **Commit authorship & zero AI attribution (Mandatory)**: Every commit MUST be authored and committed as `Milan Jovanović <milannis.995@gmail.com>` (`git config user.name "Milan Jovanović"` and `git config user.email "milannis.995@gmail.com"`). **Never** commit under an AI agent identity (`Claude`, `noreply@anthropic.com`, `Codex`, `Copilot`, etc.), and **never** add `Co-Authored-By`, `Claude-Session`, `Generated with`, or other AI attribution trailers/footers to commit messages or pull requests.
- **Never** edit, commit, or run destructive git operations directly in the primary repo root unless explicitly instructed by the user.
- **Never** track or commit anything under `.worktrees/` (kept ignored in `.gitignore` and `.dockerignore`).
- Give every concurrent task a unique branch name and `.worktrees/<task-name>` folder.
- **Follow PR & CI to completion**: After opening a PR, monitor CI checks (`gh pr checks --watch`) and address any failing checks or review feedback on the branch.
- **Clean up after merge**: Once the PR is merged into `main`, remove the `.worktrees/<task-name>` worktree and delete the merged local branch so stale worktrees never accumulate.

## 1. Golden Architectural Rules (Non-Negotiable Across All 6 Languages)

1. **Strict Module Isolation**: Each module (`Users`, `Catalog`, `Inventory`, `Orders`, `Shipments`) is an independent Bounded Context with four parts: `Contracts` (integration events + read-only public API), `Domain`, `Features` (one file per use case), and `Database`. Other modules may only use a module's `Contracts`. In .NET the solution is two projects, `ModularMonolith.Api` and `ModularMonolith.Common`: every module is a folder under `src/Api/Modules/` with its own namespace, and these boundaries (plus "host code only uses a module's root and `Contracts`") are enforced by `ModularMonolith.ArchitectureTests`; other runtimes mirror the same four parts per module. Keep it simple: no handler/repository/unit-of-work interfaces and no interface for a service with a single implementation; use cases are plain classes injected directly.
2. **Schema-per-Module in PostgreSQL 18**: Every module owns an exclusive PostgreSQL schema (`users`, `catalog`, `inventory`, `orders`, `shipments`), created by exactly **one cumulative migration** (the .NET EF Core `InitialCreate`, scripted for every other runtime by `dotnet run scripts/SyncRuntimeSchemas.cs`; fold schema changes into it, never add a second migration). **Zero tables are permitted in `public`.** Every SQL statement MUST qualify tables with the owning module's schema (`FROM orders.orders`) and NEVER read or join another module's schema.
3. **CQRS & Deterministic Concurrency**:
   - **Commands (Writes)**: Rich DDD aggregates persisted with hand-written SQL inside explicit schema transactions (`snake_case`, aggregates loaded with `SELECT ... FOR UPDATE`, and sorted `SELECT ... ORDER BY product_id FOR UPDATE` row locks on contended inventory). In .NET, EF Core only defines the schema and migration; runtime SQL goes through Dapper on Npgsql (`DbSession` + `<Module>Db`).
   - **Queries (Reads)**: Fast read-only SQL projections strictly against the module's own schema.
4. **In-Process Topic Pub/Sub + Outbox/Inbox**:
   - Modules communicate asynchronously by raising `DomainEvent`s on aggregates -> persisted atomically to `<schema>.outbox_messages` (carrying W3C `trace_parent`) -> pulsed via per-module wakeup signal and claimed with `FOR UPDATE SKIP LOCKED` (retried with backoff, parked after `Outbox__MaxAttempts`) -> routed in `O(1)` to per-subscriber bounded queues (`System.Threading.Channels`, `tokio::sync::mpsc`, Go `chan`, TS `BoundedAsyncChannel`, Python `asyncio.Queue`, Java `LinkedBlockingQueue` — **never broadcast fan-out**), or to one durable RabbitMQ queue per subscription when `EventBus__Transport=RabbitMq` -> consumed exactly once per subscription by a claim-first `INSERT ... ON CONFLICT DO NOTHING` into `<schema>.inbox_message_consumers` inside the handler transaction. See `docs/pluggable-event-bus.md`.
   - The saga runs in parallel: each module's outbox has `Outbox__Workers` competing workers (default `4`, capped at half the connection pool divided by the number of modules) and each subscription handles up to `EventBus__ConsumerConcurrency` deliveries at once (default `4`). Events are therefore **not** handled in the order they were raised, not even inside one process, exactly as with several replicas: every handler must take the aggregate's lock, guard on its state and stay correct when a later event arrives first.
   - Synchronous cross-module calls (a `Contracts` public API interface) are reserved strictly for immediate read-only validation/snapshotting (`CatalogPublicApi` during order placement).
5. **Result Pattern Over Exceptions**: Expected domain and validation failures return typed `Result` / `Result<T>` mapped to RFC 7231/9457 `ProblemDetails` (`400`/`404`/`409` + `errors[]` array). Reserve exceptions/panics for unexpected infrastructure faults.
6. **Zero-Warning Build, Native Guardrails & Conformance Harness**: Every language enforces a zero-warning build (`TreatWarningsAsErrors` + `SonarAnalyzer`, `cargo clippy -D warnings`, `go vet`, `tsc --strict`, `ruff`, `javac -Werror`), native module/layer/SQL architecture tests, and passes `tests/ModularMonolith.ConformanceTests` against PostgreSQL 18. Never weaken guardrail tests to make a failing change pass.

## 2. Module Ownership & Schema Map

| Module | Schema | Responsibility | Published Seams | Subscribed Topics |
| :--- | :--- | :--- | :--- | :--- |
| **Users** | `users` | Accounts, `Argon2id` credentials, `HS512` JWT / OIDC JWKS JIT, RBAC permissions. | `Users.Contracts` | — |
| **Catalog** | `catalog` | Categories, SKUs, pricing, lifecycle (`Draft` -> `Active` -> `Discontinued`). | `Catalog.Contracts` (events + `ICatalogPublicApi`) | — |
| **Inventory** | `inventory` | Supplier purchase orders and idempotent partial receipts, warehouse stock, `FOR UPDATE` sales order reservations, movements and low-stock alerts. | `Inventory.Contracts` | `product-published`, `product-discontinued`, `order-placed`, `order-cancelled`, `shipment-dispatched` |
| **Orders** | `orders` | Local customer projection, purchase orders (idempotent placement via `Idempotency-Key`), stock confirmation / `StockRejected` saga compensation, no cancellation once picking starts. | `Orders.Contracts` | `user-registered`, `user-profile-updated`, `order-stock-reserved`, `order-stock-rejected`, `shipment-fulfilment-started`, `shipment-dispatched`, `shipment-delivered` |
| **Shipments** | `shipments` | Warehouse fulfillment (`Pending` -> `Picking` -> `Packed` -> `Dispatched` -> `Delivered`). | `Shipments.Contracts` | `order-stock-reserved`, `order-cancelled` |

## 3. Polyglot Runtime Implementations

| Runtime ID | Location | Stack & Bounded-Channel Primitive | Architecture & SQL Guardrails |
| :--- | :--- | :--- | :--- |
| **`dotnet`** *(Default)* | `src/` + `tests/` | `.NET 11`, ASP.NET Core, Dapper + Npgsql (EF Core 11 for migrations only), `System.Threading.Channels` | `ModularMonolith.ArchitectureTests` (`NetArchTest` + SQL scanner) |
| **`rust`** | `runtimes/rust/` | Cargo workspace (common crates + one `modular-monolith-modules` crate, a folder per module), `Axum`, `SQLx`, `tokio::sync::mpsc::channel` | `crates/architecture-tests` + `cargo clippy -D warnings` |
| **`go`** | `runtimes/go/` | Go 1.27 (module minimum `go 1.26`) `internal/modules/*`, `net/http`, `pgx/v5`, buffered `chan` | `tests/architecture` (`go/ast` + SQL scanner) + `go vet` |
| **`typescript`** | `runtimes/typescript/` | Node 26 LTS, TypeScript 7 (`strict`), `Hono`, `pg`, `BoundedAsyncChannel` | `tests/architecture.test.ts` (`ts.createSourceFile`) |
| **`python`** | `runtimes/python/` | Python 3.15, `FastAPI`, `psycopg` v3 async pool, `asyncio.Queue` | `tests/test_architecture.py` (Python `ast` + `ruff`) |
| **`java`** | `runtimes/java/` | Java 27 runtime (compiled with `--release 25`) Virtual Threads, Spring Boot 4.2, `JdbcTemplate`, `LinkedBlockingQueue` | `ArchitectureAndSchemaTests` (`ArchUnit` + `-Werror`) |

## 4. Software Factory Skills Routing

Activate the matching skill in `.agents/skills/` (plus `.agents/skills/polyglot-adapters.md` when targeting `runtimes/*`):

| Task / Goal | Skill to Read First |
| :--- | :--- |
| Adapt or re-target this repo to a **new business domain** or modularize an **existing codebase** | `.agents/skills/domain-adaptation/SKILL.md` |
| Scaffold a **new module** end-to-end in `.NET`, `Rust`, `Go`, `TypeScript`, `Python`, or `Java` | `.agents/skills/scaffold-module/SKILL.md` |
| Implement a **Command, Query, Domain behavior, or HTTP Endpoint** | `.agents/skills/add-vertical-slice/SKILL.md` |
| Wire **Integration Events** over the event bus (in-memory or RabbitMQ) or expose a `PublicApi` | `.agents/skills/cross-module-messaging/SKILL.md` |
| Configure **External OIDC Identity Providers** (Clerk, Auth0, Entra, Cognito, Keycloak) | `.agents/skills/configure-auth-idp/SKILL.md` |
| Add/modify **PostgreSQL schemas, migrations, `FOR UPDATE` locks, or SQL queries** | `.agents/skills/database-migrations/SKILL.md` |
| Run quality gates, **Black-Box Conformance Tests**, or diagnose boundary/SQL violations | `.agents/skills/verify-architecture/SKILL.md` |
| Query live **Grafana OpenTelemetry (`otel-lgtm`)** traces (Tempo), logs (Loki), or metrics (Prometheus) | `.agents/skills/observe-telemetry/SKILL.md` |
| Add or update views in the **React + TailwindCSS** operations UI (`src/Web`) | `.agents/skills/frontend-feature/SKILL.md` |

## 5. Verification & Stack Commands

```powershell
# Fast inner-loop gate (.NET 11 default, or -Runtime <rust|go|typescript|python|java|all>):
./scripts/verify.ps1 -Fast -SkipWeb
./scripts/verify.ps1 -Runtime all -Fast -SkipWeb

# Full gate + Unified Black-Box Conformance Suite against PostgreSQL 18 containers:
./scripts/verify.ps1
./scripts/verify.ps1 -Runtime all -Conformance
```

```sh
# Boot the complete stack with ANY runtime (dotnet | rust | go | typescript | python | java):
cp .env.example .env
APP_RUNTIME=rust docker compose up -d --build

# Same stack on the RabbitMQ event bus:
EVENTBUS_TRANSPORT=RabbitMq docker compose --profile rabbitmq up -d --build
```
