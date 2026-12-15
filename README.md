<p align="center">
  <img src="./docs/assets/banner.svg" alt="Modular Monolith — Polyglot Reference App and Agentic Software Factory" width="100%" />
</p>

<p align="center">
  <a href="https://github.com/m-jovanovic/modular-monolith/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/m-jovanovic/modular-monolith/ci.yml?branch=main&label=CI&logo=githubactions&logoColor=white" alt="CI Status" />
  </a>
  <a href="https://github.com/m-jovanovic/modular-monolith/actions/workflows/ci.yml">
    <img src="https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/m-jovanovic/modular-monolith/badges/coverage.json" alt="Code Coverage" />
  </a>
  <a href="https://www.npmjs.com/package/create-modular-monolith">
    <img src="https://img.shields.io/npm/v/create-modular-monolith?label=create-modular-monolith&logo=npm&logoColor=white" alt="npm version" />
  </a>
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT License" />
  </a>
</p>

# Modular Monolith — Polyglot Reference App & Agentic Software Factory

The **Modular Monolith reference app** is a production-grade **Modular Monolith** baseline and **AI Software Factory**—implemented identically across **six backend languages**:

- **`.NET 11` (C# 15)** — `src/` & `tests/` *(default runtime · native C# 15 `union Result`)*
- **`Rust`** — `runtimes/rust/` *(Cargo workspace with one `modular-monolith-modules` crate · Axum · SQLx · `tokio::sync::mpsc`)*
- **`Go 1.27`** — `runtimes/go/` *(`internal/modules/*` · `net/http` · `pgx/v5` · Buffered `chan`)*
- **`TypeScript`** — `runtimes/typescript/` *(Node 26 LTS · Hono · `pg` · `BoundedAsyncChannel`)*
- **`Python 3.15`** — `runtimes/python/` *(FastAPI · `psycopg` v3 Async Pool · `asyncio.Queue`)*
- **`Java 27`** — `runtimes/java/` *(Spring Boot 4.2 · Virtual Threads · `JdbcTemplate` · `ArchUnit`)*

---

## Scaffold a Clean Single-Language Solution (`create-modular-monolith`)

Want a clean repository containing **only your chosen language** promoted to the project root, pre-wired with PostgreSQL 18, Traefik v3, Grafana OpenTelemetry (`otel-lgtm`), and universal AI agent skills?

```sh
# Interactive CLI wizard
npx create-modular-monolith@latest

# Or scaffold directly in your preferred language (reference app or clean greenfield skeleton):
npx create-modular-monolith@latest my-app --runtime rust
npx create-modular-monolith@latest my-app --runtime dotnet --mode skeleton
npx create-modular-monolith@latest my-app --runtime go --auth oidc --no-ui
```

---

## Architectural Guarantees Across All 6 Languages

Every runtime shares **the exact same architecture, infrastructure, HTTP API surface, database schemas, observability pipeline, React 19 UI, and automated architectural guardrails**:
- **PostgreSQL 18 Schema-per-Module Isolation** (`users`, `catalog`, `inventory`, `orders`, `shipments` — zero tables in `public`, verified statically and at runtime, with cross-language compatible `Argon2id` password hashes and schemas)
- **Traefik v3 Strangler-Fig Edge Gateway** (`infra/gateway/traefik.yml` + `dynamic/routes.yml` — routes `/api/<module>/*` independently with W3C OTLP spans so any hot module can be extracted into a standalone service, even in another runtime, with zero client URL changes)
- **Topic-Routed Event Bus with two transports in every runtime**: `O(1)` in-memory bounded channels per subscriber by default, or RabbitMQ (`EVENTBUS_TRANSPORT=RabbitMq`, `docker compose --profile rabbitmq`), paired with per-module **Transactional Outbox (`FOR UPDATE SKIP LOCKED`) & claim-first Idempotent Inbox** ([details](./docs/pluggable-event-bus.md))
- **End-to-End OpenTelemetry + Grafana LGTM Stack (`grafana/otel-lgtm`)** (`Traces` propagated across Traefik → HTTP → Outbox `trace_parent` → event bus (in-memory or RabbitMQ) → Inbox → PostgreSQL into Tempo, Loki & Prometheus on `http://localhost:3001`, with pre-wired **Grafana MCP `.mcp.json`** + zero-auth HTTP query skill for AI agents)
- **Plug-and-Play External OIDC Auth + In-App RBAC** (`AUTH_MODE=LocalJwt` for zero-setup dev/tests, or `AUTH_MODE=Oidc` for Clerk, Auth0, Entra ID, Cognito, Supabase, WorkOS, or Keycloak)
- **Warehouse workspace** (`src/Web`, React 19 and TailwindCSS v4) for supplier purchasing, receiving, stock balances, sales orders and fulfillment. System diagnostics include EventBus delivery counts and the concurrent checkout test.
- **Unified C# Black-Box Conformance Suite** (`tests/ModularMonolith.ConformanceTests`) + **9 Universal Software Factory Skills** (`.agents/skills/*`) proving every language implementation satisfies identical architectural and concurrency guarantees

---

## Architecture at a Glance ("Invariant Core + Thin Language Harness")

```mermaid
flowchart TB
    Web["React 19 + TailwindCSS v4 Console (src/Web :3000)"] --> GW["Traefik v3 Edge Gateway (:5000)\nPer-Module Strangler-Fig Routers + OTLP"]
    GW --> Api["API Host (:8080)\nAPP_RUNTIME = dotnet | rust | go | typescript | python | java"]

    subgraph Monolith["Single Deployable Process (Identical Across All 6 Languages)"]
        Api --> Users["Users Module (users)"]
        Api --> Catalog["Catalog Module (catalog)"]
        Api --> Inventory["Inventory Module (inventory)"]
        Api --> Orders["Orders Module (orders)"]
        Api --> Shipments["Shipments Module (shipments)"]

        Orders -. "Sync Read: CatalogPublicApi" .-> Catalog

        Users -- "Outbox" --> Bus["Event Bus: in-memory bounded queues or RabbitMQ (one queue per subscription)"]
        Catalog -- "Outbox" --> Bus
        Inventory -- "Outbox" --> Bus
        Orders -- "Outbox" --> Bus
        Shipments -- "Outbox" --> Bus

        Bus -- "Topic Subscriptions (Inbox)" --> Inventory
        Bus -- "Topic Subscriptions (Inbox)" --> Orders
        Bus -- "Topic Subscriptions (Inbox)" --> Shipments
    end

    Users & Catalog & Inventory & Orders & Shipments --> PG[("PostgreSQL 18\n5 Isolated Schemas\n0 Public Tables")]
    GW & Monolith -- "W3C trace_parent + OTLP (:4317/:4318)" --> LGTM["Grafana OpenTelemetry LGTM (:3001)\nTempo · Loki · Prometheus · Grafana MCP"]
```

---

## Quickstart (Docker Compose — Pick Any Language!)

1. Copy `.env.example` to `.env`:
   ```sh
   cp .env.example .env
   ```
2. Launch the complete stack (`postgres`, `otel-lgtm`, `api`, `gateway`, and `web`) with `.NET 11` (default) **or any supported language**:
   ```sh
   # .NET 11 (default)
   docker compose up -d --build

   # Or swap the monolith runtime with zero infra, schema, or UI changes:
   APP_RUNTIME=rust docker compose up -d --build
   APP_RUNTIME=go docker compose up -d --build
   APP_RUNTIME=typescript docker compose up -d --build
   APP_RUNTIME=python docker compose up -d --build
   APP_RUNTIME=java docker compose up -d --build
   ```
   Without a `.env`, Compose runs with `ASPNETCORE_ENVIRONMENT=Production`, and every runtime then refuses to start with the built-in development JWT key: set `JWT_SECRET_KEY` to a random secret of at least 64 bytes, or use the `.env.example` defaults for local work.

   Each module's schema comes from one cumulative migration that every runtime applies. A database volume created by an older version of the template is refused at startup with a clear message; recreate it with `docker compose down -v`.
3. Open the endpoints:
   - **Operations Console (React + TailwindCSS)**: `http://localhost:3000`
   - **Traefik v3 Edge Gateway & OpenAPI Spec**: `http://localhost:5000/openapi/v1.json` (plus `/ping`, `/health`, `/ready`)
   - **Live Architecture & EventBus Telemetry**: `http://localhost:5000/api/system/architecture`
   - **Grafana OpenTelemetry UI (Tempo Traces, Loki Logs, Prometheus)**: `http://localhost:3001`

### Receive a supplier delivery

![Warehouse overview showing stock balances, the work queue and the stock ledger](docs/assets/warehouse-overview.webp)

For a disposable local demo, set `DATABASE_SEED_DEMO_DATA=true`, `ASPNETCORE_ENVIRONMENT=Development` and `AUTH_MODE=LocalJwt` before starting Compose. Then open the workspace at `http://localhost:3000`. To use the warehouse operator account, open your account at the bottom of the sidebar, expand **Sample accounts**, select **Warehouse Operator**, and choose **Switch account**.

1. From **Inventory**, open `GPU-MOD-H200` and choose **Order stock**. Enter `Northline Supply` as the supplier and order 10 units. The 10 units count as **On order** until a delivery arrives.
2. In **Purchase orders**, open the new order and record 4 units with delivery reference `Northline-104`. The order shows **Partially Received**. The stock record gains four units on hand and a **Restock** movement with that reference.
3. If the supplier cancels the backorder, select **Cancel outstanding balance** and confirm. The six undelivered units leave **On order**. The four units already received remain available for sales orders.

The receipt reference identifies one delivery on one purchase order. Submitting the same reference and quantity again leaves the stock balance unchanged. A second delivery needs its own reference.

### Development accounts

Demo seeding defaults to off. Existing installations should review seeded accounts and OIDC bindings using the [upgrade guide](docs/security-upgrade.md).

Use **Workspace account** in the sidebar to sign in with credentials or switch among seeded accounts. The available screens and actions follow the signed-in user's permissions.

| Persona | Role | Email | Password |
| :--- | :--- | :--- | :--- |
| **Platform Admin** | `Admin` | `admin@example.com` | `Demo!Admin123` |
| **Catalog Manager** | `CatalogManager` | `catalog@example.com` | `Demo!Catalog123` |
| **Warehouse Operator** | `WarehouseOperator` | `warehouse@example.com` | `Demo!Warehouse123` |
| **B2B Buyer** | `Customer` | `buyer@example.com` | `Demo!Buyer123` |

---

## Domain Modules & Event Choreography

| Module | PostgreSQL Schema | Core Aggregates | Cross-Module Interactions |
| :--- | :--- | :--- | :--- |
| **Users** | `users` | `User`, `Role`, `Permission` | Issues JWTs, resolves RBAC permissions, publishes `UserRegisteredIntegrationEvent` & `UserProfileUpdatedIntegrationEvent`. |
| **Catalog** | `catalog` | `Category`, `Product` | Exposes `CatalogPublicApi` for active SKU/price snapshotting; publishes `ProductPublishedIntegrationEvent`, `ProductPriceUpdatedIntegrationEvent`, `ProductDiscontinuedIntegrationEvent`. |
| **Inventory** | `inventory` | `PurchaseOrder`, `PurchaseOrderReceipt`, `StockItem`, `StockReservation`, `StockMovement` | Receives supplier deliveries into stock and records each receipt and movement in one transaction. Reserves stock for sales orders, releases it on cancellation and deducts shipped units on dispatch. Publishes stock reservation outcomes and low-stock alerts. |
| **Orders** | `orders` | `Customer`, `Order`, `OrderItem` | Maintains local `Customer` projection; validates SKUs via `CatalogPublicApi`; confirms orders on `OrderStockReserved` or compensates to `StockRejected` on `OrderStockRejected`. |
| **Shipments** | `shipments` | `Shipment`, `ShipmentItem` | Automatically creates warehouse pick-lists on `OrderStockReserved`; cancels pending shipments on `OrderCancelled`; publishes `ShipmentDispatchedIntegrationEvent` & `ShipmentDeliveredIntegrationEvent`. |

---

## Local Development, Guardrails & Polyglot Conformance Gates

```powershell
# Fast inner-loop gate (.NET 11 default, or -Runtime <rust|go|typescript|python|java|all>)
./scripts/verify.ps1 -Fast -SkipWeb
./scripts/verify.ps1 -Runtime all -Fast -SkipWeb

# Full .NET 11 verification gate (Testcontainers PostgreSQL 18 + React UI build)
./scripts/verify.ps1

# Unified Black-Box Conformance Suite across ALL 6 language containers against PostgreSQL 18
./scripts/verify.ps1 -Runtime all -Conformance

# Inspect all 6 runtimes or run the <200ms cross-language SQL schema auditor directly
dotnet run scripts/PolyglotCli.cs -- list
dotnet run scripts/PolyglotCli.cs -- audit-sql --runtime all
```

On Linux/macOS:

```sh
./scripts/verify.sh --fast --skip-web
./scripts/verify.sh --runtime all --fast --skip-web
./scripts/verify.sh --runtime all --conformance
```

### Runtime Benchmarks

`benchmarks/run.sh` boots every runtime against a fresh PostgreSQL 18 and drives the same realistic storefront workload with k6 (catalog browsing, signed-in buyers, idempotent order placement, warehouse fulfilment and Argon2id sign-ins). It reports throughput, latency percentiles, CPU, memory, database load per request and saga catch-up time. See [`benchmarks/README.md`](benchmarks/README.md); the published results are at [modularmonolith.com/benchmarks](https://modularmonolith.com/benchmarks/).

```sh
benchmarks/run.sh --publish
```

---

## Universal AI Agent Support (`AGENTS.md` + `CLAUDE.md` + `.mcp.json` + `.agents/skills/`)

The reference app works out of the box with **any AI coding agent** (Claude Code, Cursor, Codex, Antigravity, Copilot, Windsurf, Zed, OpenCode):

- **[AGENTS.md](AGENTS.md)** & **[CLAUDE.md](CLAUDE.md)** (+ scoped rules in `src/Api/Modules/AGENTS.md`, `runtimes/AGENTS.md`, `tests/AGENTS.md`, and `src/Web/AGENTS.md`) define non-negotiable architectural invariants.
- **[.mcp.json](.mcp.json)** connects MCP-capable agents directly to the local **Grafana MCP Server (`mcp/grafana`)** on `:3001`.
- **[.agents/skills/](.agents/skills/)**:
  - `domain-adaptation` — Turn this baseline into **any new SaaS/enterprise domain** or strangle an existing monolith.
  - `scaffold-module` — Scaffold a new module end-to-end across `.NET`, `Rust`, `Go`, `TypeScript`, `Python`, or `Java`.
  - `add-vertical-slice` — Implement DDD aggregates, commands, schema-scoped queries, and HTTP endpoints.
  - `cross-module-messaging` — Wire Outbox -> event bus topic pub/sub -> idempotent Inbox flows.
  - `configure-auth-idp` — Drop in Clerk, Auth0, Entra ID, Cognito, Supabase, or Keycloak via OIDC + JIT provisioning.
  - `database-migrations` — Manage per-module PostgreSQL 18 schemas (one cumulative migration per module, synced to every runtime by `scripts/SyncRuntimeSchemas.cs`), `xmin` tokens, and `FOR UPDATE` locks.
  - `verify-architecture` — Run static architecture/SQL guardrails and black-box conformance suites across all 6 languages.
  - `observe-telemetry` — Query live Tempo traces, Loki logs, and Prometheus metrics via `mcp/grafana` or zero-auth HTTP endpoints.
  - `frontend-feature` — Extend the shared React + TailwindCSS console.

## Deep-Dive Documentation

- [Field Guide & Interactive Docs (`modularmonolith.com`)](https://modularmonolith.com)
- [Polyglot Architecture: Invariant Core + Thin Language Harness](docs/polyglot-architecture.md)
- [Event Bus: In-Memory Bounded Channels or RabbitMQ](docs/pluggable-event-bus.md)
- [Zero-Downtime Module Extraction via Traefik v3 Gateway](docs/service-extraction-gateway.md)
- [Runtime Conformance & Wire Specification](docs/runtime-conformance-spec.md)
- [Architecture & Schema Ownership](docs/architecture-overview.md)
- [In-Memory Event Bus: Topic Pub/Sub over Bounded Channels](docs/messaging-and-channels-bus.md)
- [Software Factory & Domain Adaptation Guide](docs/software-factory-guide.md)
- [Contributing Guide](CONTRIBUTING.md)

---

## License

This project is licensed under the [MIT License](LICENSE).
