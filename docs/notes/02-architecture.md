# 02 — Architecture

The repo calls its design **"Invariant Core + Thin Language Harness"**. The architecture, module boundaries, database schemas,
HTTP API, event topics, telemetry and UI are the same everywhere. Only the implementation language changes (`src/` for .NET,
`runtimes/{rust,go,typescript,python,java}/` for the others).

## 1. Runtime topology

![The whole system at a glance: Docker Compose with Traefik, the API's five modules, PostgreSQL schemas, RabbitMQ, the identity provider and Grafana LGTM](architecture.png)

*The whole system at a glance (from modularmonolith.com).* How to read it, left to right:

1. **Client**: the React 19 UI (or any HTTP client) only talks to the gateway on `:5000`. Sign-in goes to the **identity
   provider**: either the Users module itself (`AUTH_MODE=LocalJwt`) or an external OIDC provider such as Keycloak (`AUTH_MODE=Oidc`).
2. **Traefik (API gateway)**: one route and one upstream per module (`/api/users`, `/api/products`, `/api/inventory`, `/api/orders`,
   `/api/shipments`). Every upstream points at the same API container today, and any one of them can be repointed to extract a module.
3. **ModularMonolith.Api**: one process with five modules (.NET, or any of the five other runtimes). The **event bus** (bounded
   channels) and the **permission cache** are in-memory, inside the process.
4. **PostgreSQL 18**: each module writes only to its own schema (`users.*`, `catalog.*`, ...), and each schema also holds that
   module's `outbox` and `inbox` tables. There are no tables in `public`, and no SQL crosses schemas.
5. **RabbitMQ** (optional): with `EVENTBUS_TRANSPORT=RabbitMq`, events go from the outbox to a durable queue per subscription, then to the inbox.
   The default is in-memory, with no broker.
6. **Observability**: the gateway and the API send traces, logs and metrics over OTLP to Grafana LGTM (Tempo, Loki, Prometheus) on `:3001`.

The same picture as text:

```
Browser ──► web (nginx, :3000) ──► gateway (Traefik v3, :5000) ──► api (:8080, one process, 5 modules)
                                       │  one router per /api/<module>/*            │
                                       │  (USERS_/CATALOG_/.../_UPSTREAM)           ├──► PostgreSQL 18 (5 schemas, 0 public tables)
                                       └──────────── OTLP traces ──────────────────┴──► otel-lgtm (Grafana :3001)
```

- **Traefik as a strangler-fig gateway** (`infra/gateway/traefik.yml`, `infra/gateway/dynamic/routes.yml`): each module has its
  own router and upstream. To extract a busy module into a separate service, even one written in another language, point
  `INVENTORY_UPSTREAM` (for example) at the new service. Client URLs do not change. See `docs/service-extraction-gateway.md`.
- The website's case study adds a warning: keep modules in one host until independent release cadence, different scaling
  needs, or hard fault-isolation requirements justify the extra broker and operations cost.

## 2. The five modules

| Module | Schema | Owns | Publishes | Subscribes to |
| ------ | ------ | ---- | --------- | ------------- |
| **Users** | `users` | Accounts, Argon2id passwords, HS512 JWT or OIDC, roles and permissions (RBAC) | `user-registered`, `user-profile-updated` | — |
| **Catalog** | `catalog` | Categories, products (SKU, price), lifecycle `Draft → Active → Discontinued` | `product-published`, `product-price-updated`, `product-discontinued`, plus the sync `ICatalogPublicApi` | — |
| **Inventory** | `inventory` | Stock items, supplier purchase orders and receipts, sales order reservations, stock movements, low-stock alerts | `order-stock-reserved`, `order-stock-rejected`, `low-stock-detected` | `product-published`, `product-discontinued`, `order-placed`, `order-cancelled`, `shipment-dispatched` |
| **Orders** | `orders` | Local customer projection, sales orders, idempotent placement (`Idempotency-Key`), saga compensation | `order-placed`, `order-cancelled` | `user-registered`, `user-profile-updated`, `order-stock-reserved`, `order-stock-rejected`, `shipment-fulfilment-started`, `shipment-dispatched`, `shipment-delivered` |
| **Shipments** | `shipments` | Fulfilment `Pending → Picking → Packed → Dispatched → Delivered` | `shipment-fulfilment-started`, `shipment-dispatched`, `shipment-delivered` | `order-stock-reserved`, `order-cancelled` |

### Inventory in detail (the module you will extend)

Tables in the `inventory` schema (from `Database/Migrations/*_InitialCreate.cs`):

| Table | Purpose |
| ----- | ------- |
| `stock_items` | One row per product: `sku`, `product_name`, `quantity_on_hand`, `quantity_reserved`, `reorder_threshold`, `is_discontinued`. Check constraints keep the quantities at 0 or above. `sku` is unique. |
| `stock_movements` | Append-only ledger: `movement_type` (InitialStock, Restock, Adjustment, Reserved, Released, Dispatched), `quantity_delta`, `reference` |
| `purchase_orders` | Supplier orders: `supplier`, `ordered_quantity`, `received_quantity`, `status` (Open, PartiallyReceived, Received, Cancelled) |
| `purchase_order_receipts` | One row per delivery, keyed by `(purchase_order_id, receipt_reference)`. This makes receiving idempotent. |
| `stock_reservations` / `stock_reservation_lines` | Sales order reservation (Reserved / Rejected / Released / Committed) with its lines |
| `cancelled_orders`, `discontinued_products` | **Tombstones** for events that arrive out of order (for example "cancelled before it was reserved") |
| `outbox_messages`, `outbox_message_consumers`, `inbox_messages`, `inbox_message_consumers` | Messaging infrastructure; every module has these four tables |

Derived values: `available = on_hand − reserved`. **Low stock** means `available ≤ reorder_threshold AND NOT discontinued`.
**On order** = the outstanding quantity of open purchase orders.

Permissions: `inventory:read`, `inventory:modify` (`Inventory/Permissions.cs`). They are seeded for roles in the Users migration:
`Admin` gets both, `WarehouseOperator` gets both, `CatalogManager` gets read only.

## 3. Inside a module: four parts

```
src/Api/Modules/Inventory/
  InventoryModule.cs   AddInventoryModule() (DI, explicit) + MapInventoryEndpoints()
  Permissions.cs, Tags.cs
  Contracts/           integration events (the only namespace other modules may use)
  Domain/<Aggregate>/  StockItem, PurchaseOrder, StockReservation, *Errors, *DomainEvent
  Features/<Area>/     one file per use case: command/query + handler + validator + endpoint + event handlers
  Database/            InventoryDbContext (schema + migration only), EF configurations, InventoryDb (hand-written write SQL)
```

Dependency direction: `Host → <Module>Module → Features → Database → Domain`, and `Features → Contracts` (its own and other modules').
`Domain` depends on nothing except `ModularMonolith.Common.Domain`. `Database` never depends on `Features`.

**Deliberately simple**: no repository interfaces, no unit-of-work, no handler interfaces, no MediatR. A handler is a concrete
class registered with `AddScoped<T>()` and injected directly into the Minimal API delegate. Interfaces exist only where a seam is
needed: the public API in `Contracts`, `IEventBus`, `IDomainEventHandler<T>`.

The solution has just two production projects: `ModularMonolith.Api` (host plus all modules, each in its own namespace) and
`ModularMonolith.Common` (shared kernel). Module boundaries are **namespaces checked by architecture tests**, not separate assemblies.

## 4. CQRS split

| | Commands (writes) | Queries (reads) |
| - | ----------------- | --------------- |
| Access | `<Module>Db` class (e.g. `InventoryDb`) on the scoped `DbSession` (one connection and transaction per request) | `NpgsqlDataSource` + Dapper |
| Pattern | `db.Session.InTransactionAsync(...)` → load the aggregate with `SELECT ... FOR UPDATE` → call a domain method → explicit `INSERT`/`UPDATE` → domain events to the outbox in the same transaction | Plain SQL projection into response records, paging via `Paging.Normalize` and `PagedList<T>` |
| Contended rows | Lock several rows in one sorted statement: `WHERE product_id = ANY(@ids) ORDER BY product_id FOR UPDATE` (the fixed order prevents deadlocks). Per-order and per-product serialization uses `pg_advisory_xact_lock`. | — |
| Rule | Every table name is schema-qualified (`inventory.stock_items`) | Same rule; never join another module's schema |

EF Core is used **only** to describe the schema and generate the single `InitialCreate` migration per module. It is not used at runtime.

## 5. Result pattern

- `Result` / `Result<T>` (`Common/Domain/Result.cs`) are native **C# 15 union types**: `public union Result(Ok, Error)` and
  `public union Result<TValue>(TValue, Error)`. `Error` has an `ErrorType` (`Failure`, `Problem`, `NotFound`, `Conflict`, `Validation`, ...).
- An `Error` converts implicitly to a failed `Result`, so a handler can `return PurchaseOrderErrors.NotFound;`.
- C# pattern matching unwraps values: `if (result is not StockMovement movement) return result.Error;`.
- Endpoints map results with `result.Match(Results.NoContent /* or Results.Ok */, ApiResults.Problem)`, which produces RFC 9457
  `ProblemDetails` with status 400, 404 or 409 and an `errors[]` array for validation failures.
- Validation: FluentValidation validators, called first via `validator.ValidateToErrorAsync(command, ct)`.
- Exceptions are only for unexpected infrastructure failures (and for event handlers, where throwing triggers the retry policy).

## 6. Messaging: outbox → event bus → inbox

```
Aggregate.Raise(DomainEvent)
   │ (same transaction as the state change)
   ▼
<schema>.outbox_messages  (+ W3C trace_parent)      ◄── ModuleOutbox<TDbContext>.AddAsync, called by <Module>Db
   │ after COMMIT: OutboxWakeupSignal.Pulse()  (2 s fallback poll, batches of 25)
   ▼
ModuleOutboxProcessor (Outbox__Workers workers, claim with FOR UPDATE SKIP LOCKED, retry, park after MaxAttempts)
   │ dispatches to IDomainEventHandler<T>  (e.g. LowStockDetectedDomainEventHandler)
   ▼
IEventBus.PublishAsync(IntegrationEvent)  — topic = kebab-case of the type name (OrderPlacedIntegrationEvent → order-placed)
   │ InMemory: frozen topic → [bounded Channel per subscription]   |  RabbitMq: exchange "integration-events", durable queue per subscription
   ▼
Subscription "<consumer_schema>.<topic>"  (EventBus__ConsumerConcurrency consumers; 3 attempts with 75/150 ms backoff → dead letter)
   ▼
Idempotent inbox: INSERT INTO <consumer_schema>.inbox_message_consumers ... ON CONFLICT DO NOTHING
   │ (same transaction as the handler; already handled → skip)
   ▼
IntegrationEventHandler<T> → calls the consumer's own CommandHandler
```

Key points:

- **Topic routing, never broadcast**: only modules that subscribe to a topic get the event. A slow subscriber never blocks others.
- **At-least-once delivery plus an idempotent inbox gives effectively-once handling.**
- **Events are NOT handled in order.** Several outbox workers and concurrent consumers mean a later event can arrive first. Every
  handler must take the aggregate's lock, check its state, and use tombstones (`inventory.cancelled_orders`,
  `inventory.discontinued_products`) for "X happened before Y existed". `ReserveOrderStock` is the model to copy.
- **Event-carried state transfer**: integration events contain the snapshot data the consumer needs (SKU, name, quantity,
  shipping address...), so consumers never call back synchronously.
- **The single synchronous exception**: `ICatalogPublicApi.GetActiveProductsByIdsAsync`, used by Orders to validate SKUs and
  copy prices while placing an order. It is read-only.

## 7. The saga (order placement)

```
Buyer ─POST /api/orders─► Orders: validate via ICatalogPublicApi → insert order (PendingStock) + outbox
        ─order-placed─► Inventory: lock order + stock rows (sorted FOR UPDATE) → reserve all lines or reject
              ├─order-stock-reserved─► Orders: Confirmed        and  Shipments: create Pending shipment
              └─order-stock-rejected─► Orders: StockRejected (compensation)
Warehouse: Shipments Picking → Packed → Dispatched ─shipment-dispatched─► Inventory: commit (reserved and on hand go down)
                                                                       └► Orders: Shipped
Buyer cancels before picking ─order-cancelled─► Inventory: release reservation (or tombstone)   Shipments: cancel pending shipment
```

The website's headline demo: five buyers race for the last unit. The sorted `FOR UPDATE` lock in Inventory confirms exactly
one order and rejects four, and an integration test asserts this.

## 8. Cross-cutting concerns

- **Auth**: `AUTH_MODE=LocalJwt` (the Users module issues HS512 JWTs) or `Oidc` (external JWKS, JIT user provisioning). Endpoints
  use `.RequirePermission("inventory:modify")` or `.AllowAnonymous()`. Permissions come from roles stored in the `users` schema.
  The UI hides actions with `can('inventory:modify')`.
- **Observability**: OpenTelemetry traces, metrics and logs → `otel-lgtm`. The trace flows across
  Traefik → HTTP → outbox `trace_parent` → bus → inbox → SQL. Metrics include `http.server.request.duration`, `outbox.dispatched`,
  `eventbus.delivered`, `eventbus.dead_lettered`. `.mcp.json` lets AI agents query Grafana via MCP.
- **Rate limiting** on login, trusted proxy handling, CORS for `:3000` and `:5173`.

## 9. Guardrails (`tests/`)

| Suite | What it proves | Docker? |
| ----- | -------------- | ------- |
| `ModularMonolith.ArchitectureTests` | Module isolation (only `Contracts` across modules), host uses only module root plus `Contracts`, Domain purity, naming and visibility conventions (`internal sealed` handlers, `internal static` endpoints), every entity in its module's `snake_case` schema, **SQL literal scanner** (every `FROM`/`JOIN`/`INTO`/`UPDATE` is qualified with the module's own schema) | No |
| `ModularMonolith.UnitTests` | Domain state machines (`Domain/InventoryDomainTests.cs`), event bus routing, retries and concurrency | No |
| `ModularMonolith.IntegrationTests` | Testcontainers PostgreSQL 18: sagas, race tests, out-of-order projections, outbox parallelism (`PurchaseOrderTests.cs` for Inventory) | Yes |
| `ModularMonolith.ConformanceTests` | Black-box HTTP suite run against each of the six runtime containers | Yes |

Policy: **never weaken a guardrail test to make a change pass**. Fix the code.

## 10. Database migrations: one cumulative migration per module

This is a template, so each module has exactly **one** EF Core migration, `InitialCreate`. To change a schema, edit the entities and
configurations, delete the module's migration files, regenerate `InitialCreate`, then run
`dotnet run scripts/SyncRuntimeSchemas.cs` so the other five runtimes get the same SQL. Finally run `docker compose down -v` locally.
(Once your own product is in production, switch to normal additive migrations.)
