# 06 — Website Summary & Command Cheat Sheet

## Part A — modularmonolith.com, page by page

| Page | Takeaways |
| ---- | --------- |
| **Home** (`/`) — the "field guide" | 5 modules, 1 deployable, 1 schema per module, 6 runtimes. Four ways boundaries are enforced: (1) schema per module with no `public` tables, plus a SQL scanner test; (2) outbox and inbox with `FOR UPDATE SKIP LOCKED` workers and idempotent inbox claims; (3) one Traefik route per module so a module can be extracted without URL changes; (4) `AGENTS.md` + 9 skills + architecture tests. Headline demo: 5 buyers race for 1 unit, so 1 order is confirmed and 4 are rejected. |
| **Start** (`/start`) | Clone, `cp .env.example .env`, `docker compose up -d --build`, then `curl --fail http://localhost:5000/ready`. Ports: UI 3000, gateway 5000, Grafana 3001, PostgreSQL 5432, RabbitMQ UI 15672. Verify gates and `new-module` script. |
| **Tour** (`/tour`) | Six stops for one order: (1) Orders calls `ICatalogPublicApi` synchronously; (2) order + outbox row + `trace_parent` in one commit, then a wake-up pulse; (3) outbox worker claims with `SKIP LOCKED` and publishes `order-placed` to the subscribed queues only; (4) Inventory inbox claim, sorted `FOR UPDATE`, reserved or rejected; (5) `order-stock-reserved` fans out to Orders (confirm) and Shipments (pending shipment); (6) architecture tests plus one Grafana trace across everything. The code reading order in `03-code-reading-guide.md` follows this. |
| **CLI** (`/cli`) | `npx create-modular-monolith@latest [dir] [options]` (Node 20+). Options: `--runtime dotnet|rust|go|typescript|python|java`, `--mode reference|skeleton` (skeleton = Users + shared kernel + a `DOMAIN_BRIEF.md` for your own domain), `--auth local-jwt|oidc`, `--oidc-provider keycloak|clerk|auth0|entra|cognito|workos|supabase|zitadel`, `--event-bus in-memory|rabbitmq`, `--ui/--no-ui`, `--no-git`, `-y`. The output contains a single language promoted to the root, with compose, `AGENTS.md`, skills and `verify.sh`. |
| **Guides** (`/guides`) | 10 walkthroughs and labs: module boundaries, contended stock reservation, module communication (sync vs events), channels + outbox + idempotency, testing module boundaries, agentic software factory, pluggable event bus, strangler-fig gateway extraction, C# 15 union `Result`, polyglot bounded channels. Suggested reading order: boundaries → communication → outbox/idempotency → contended reservation → testing → event bus → extraction. |
| **Runtimes** (`/runtimes`) | .NET (ASP.NET Core, Dapper, `Channels`), Rust (Axum, SQLx, `tokio::mpsc`), Go (`net/http`, `pgx`, `chan`), TypeScript (Hono, `pg`, `BoundedAsyncChannel`), Python (FastAPI, psycopg 3, `asyncio.Queue`), Java (Spring Boot 4.2, virtual threads, `JdbcTemplate`, `LinkedBlockingQueue`). Each has its own native architecture tests and zero-warning lint. |
| **Benchmarks** (`/benchmarks`) | k6 storefront mix, 6-core / 2 GiB caps. Score ranking: Go 91, .NET 91, Rust 88, Java 57, TypeScript 47, Python 34. .NET: about 12k req/s max, p95 3.74 ms at 400 req/s, 129 MiB under load. Login and register are slowest because of Argon2id. Run it yourself: `benchmarks/run.sh`. |
| **Software Factory** (`/software-factory`) | The 9 skills: `domain-adaptation`, `scaffold-module`, `add-vertical-slice`, `cross-module-messaging`, `configure-auth-idp`, `database-migrations`, `verify-architecture`, `observe-telemetry`, `frontend-feature`, plus `polyglot-adapters.md`. `CLAUDE.md` = `@AGENTS.md`. `.mcp.json` wires Grafana MCP. |
| **Case study** (`/case-studies/module-extraction`) | A different app, extracted onto NATS JetStream. Extraction gave fault isolation (the API stayed up and queued work survived), but latency results varied between runs. Rule: stay in one host until release cadence, scaling or fault-isolation needs justify a broker. |

Where the site and the code disagree, trust the code: the site's tour mentions an EF `InsertOutboxMessagesInterceptor`, while the
current code writes the outbox explicitly through `ModuleOutbox<TDbContext>.AddAsync` from each `<Module>Db`.

## Part B — Repo docs map

| Doc | Read it when |
| --- | ------------ |
| `AGENTS.md` | Always first: golden rules, module table, skills routing, worktree and commit policy |
| `src/Api/Modules/AGENTS.md`, `tests/AGENTS.md`, `src/Web/AGENTS.md`, `runtimes/AGENTS.md` | Working in that folder |
| `docs/architecture-overview.md` | Solution structure and the four layers of schema enforcement |
| `docs/pluggable-event-bus.md`, `docs/messaging-and-channels-bus.md` | Event bus internals, InMemory vs RabbitMQ |
| `docs/service-extraction-gateway.md` | Extracting a module behind Traefik |
| `docs/runtime-conformance-spec.md` | The exact behaviour contract every runtime implements |
| `docs/polyglot-architecture.md` | How the six runtimes stay identical |
| `docs/security-upgrade.md` | Reviewing seeded accounts and OIDC bindings on existing installs |
| `docs/software-factory-guide.md` | Example AI-agent prompts (feature slice, new module, domain re-targeting) |
| `.agents/skills/*/SKILL.md` | Step-by-step runbooks; see the table in `04-inventory-new-feature.md` |

## Part C — Command cheat sheet

### Stack

```powershell
Copy-Item .env.example .env                       # then edit POSTGRES_PASSWORD, JWT_SECRET_KEY, DATABASE_SEED_DEMO_DATA
docker compose up -d --build                      # full stack (.NET)
docker compose ps
docker compose logs -f api
curl.exe --fail http://localhost:5000/ready
docker compose up -d --build api                  # rebuild only the API after code changes
docker compose up -d --build web                  # rebuild only the UI
docker compose down                               # stop
docker compose down -v                            # stop + wipe the DB (after schema or password changes)
docker compose --profile rabbitmq up -d --build   # with RabbitMQ (set EVENTBUS_TRANSPORT=RabbitMq)
docker compose --profile keycloak up -d           # local Keycloak for AUTH_MODE=Oidc
docker compose -f docker-compose.single.yml up -d --build --remove-orphans   # 3-container layout (API+gateway+UI in one "app")
$env:APP_RUNTIME="rust"; docker compose up -d --build   # another runtime (PowerShell)
```

### Inner loop on the host

```powershell
docker compose up -d postgres otel-lgtm
$env:ConnectionStrings__Database = "Host=localhost;Port=15432;Database=modular_monolith;Username=modular_monolith;Password=<pwd>;Include Error Detail=true"
dotnet run --project src/Api/ModularMonolith.Api.csproj           # http://localhost:5000 (do not run the gateway container)
cd src/Web; npm install; npm run dev                              # http://localhost:5173
```

### Build, test and verify

```powershell
dotnet build ModularMonolith.slnx
dotnet test tests/ModularMonolith.ArchitectureTests/ModularMonolith.ArchitectureTests.csproj
dotnet test tests/ModularMonolith.UnitTests/ModularMonolith.UnitTests.csproj
dotnet test tests/ModularMonolith.IntegrationTests/ModularMonolith.IntegrationTests.csproj   # needs Docker
./scripts/verify.ps1 -Fast -SkipWeb
./scripts/verify.ps1
./scripts/verify.ps1 -Runtime all -Conformance
cd src/Web; npm run build; npm test
```

### Schema and scaffolding

```powershell
dotnet ef migrations add InitialCreate --project src/Api/ModularMonolith.Api.csproj --startup-project src/Api/ModularMonolith.Api.csproj `
  --context InventoryDbContext --output-dir Modules/Inventory/Database/Migrations `
  --namespace ModularMonolith.Modules.Inventory.Database.Migrations --no-build
dotnet run scripts/SyncRuntimeSchemas.cs              # propagate schema SQL to the 5 other runtimes
dotnet run scripts/SyncRuntimeSchemas.cs -- --check   # what CI runs
./scripts/new-module.ps1 -ModuleName Billing          # scaffold a new module (.NET)
dotnet run scripts/PolyglotCli.cs -- list
dotnet run scripts/PolyglotCli.cs -- audit-sql --runtime all
```

### Look inside PostgreSQL

```powershell
docker exec -it modular-monolith-postgres psql -U modular_monolith -d modular_monolith
```

```sql
\dn                                                   -- schemas: users, catalog, inventory, orders, shipments
\dt inventory.*
SELECT sku, quantity_on_hand, quantity_reserved, reorder_threshold FROM inventory.stock_items ORDER BY sku;
SELECT * FROM inventory.stock_movements ORDER BY occurred_at_utc DESC LIMIT 20;
SELECT type, processed_on_utc, attempt_count, error FROM inventory.outbox_messages ORDER BY occurred_on_utc DESC LIMIT 20;
SELECT * FROM inventory.inbox_message_consumers LIMIT 20;
SELECT table_name FROM information_schema.tables WHERE table_schema = 'public';  -- should be empty
```

### Useful URLs

| URL | What |
| --- | ---- |
| <http://localhost:3000> | Warehouse / operations UI |
| <http://localhost:5000/openapi/v1.json> | OpenAPI |
| <http://localhost:5000/api/system/architecture> | Modules, topics, event bus counters, dead letters |
| <http://localhost:3001> | Grafana (Tempo / Loki / Prometheus) |
| <http://localhost:15672> | RabbitMQ management (profile `rabbitmq`) |
| <http://localhost:8081> | Keycloak (profile `keycloak`) |
