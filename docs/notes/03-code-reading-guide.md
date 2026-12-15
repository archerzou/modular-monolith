# 03 — How to Read the Code (in order)

The website's **Architecture tour** (<https://modularmonolith.com/tour>) follows one contested order through the system. These notes
use the same idea for the .NET code in `src/`. Open `ModularMonolith.slnx` in Rider, then go through the stops below in order.
Each stop says what to look for.

> Note: the tour on the website mentions `InsertOutboxMessagesInterceptor` and `SELECT *, xmin ... FOR UPDATE`. The current code
> does not use an EF interceptor. Domain events are written by `ModuleOutbox<TDbContext>.AddAsync`, which `<Module>Db` calls, and
> the stock lock query selects explicit columns. Trust the code when it differs from the site.

---

## Stage 0 — Orientation (15 min)

| # | File | Look for |
| - | ---- | -------- |
| 0.1 | `AGENTS.md` (root) | The six golden rules, the module/topic table, which skill to read for which task |
| 0.2 | `src/Api/Modules/AGENTS.md` | Folder layout of a module, boundary rules, "one file per use case" order, the out-of-order event rule |
| 0.3 | `docker-compose.yml`, `.env.example` | Which services exist and how env vars become `Section__Key` config (`Jwt__SecretKey`, `EventBus__Transport`, ...) |

## Stage 1 — The host (composition root)

| # | File | Look for |
| - | ---- | -------- |
| 1.1 | `src/Api/Program.cs` | `AddCommonInfrastructure`, then `Add<Module>Module(...)` for each of the five modules, migrations and seeding, middleware order, then `Map<Module>Endpoints()`. Short and explicit, with no assembly scanning. |
| 1.2 | `src/Api/Extensions/SystemAndMigrationExtensions.cs` | `ApplyModuleMigrationsAsync`, demo seeding, `/health` `/ready` `/api/system/*` endpoints |
| 1.3 | `src/Common/ModularMonolith.Common/InfrastructureConfiguration.cs` | `AddCommonInfrastructure`, `AddModuleDatabase<TDbContext>(...)`, `AddIdempotentIntegrationEventHandler<...>(...)` |

## Stage 2 — The shared kernel (`src/Common/ModularMonolith.Common/`)

Read these before any module, because every module uses them.

| # | File | Look for |
| - | ---- | -------- |
| 2.1 | `Domain/Result.cs`, `Error.cs`, `ErrorType.cs`, `ValidationError.cs` | C# 15 `union Result(Ok, Error)`, implicit conversions, `Match` |
| 2.2 | `Domain/Entity.cs`, `DomainEvent.cs` | `Raise(...)`, `DomainEvents`, `ClearDomainEvents()` |
| 2.3 | `Database/DbSession.cs` | One connection and transaction per request, `InTransactionAsync`, `AfterCommit` |
| 2.4 | `Web/ApiResults.cs`, `Web/EndpointExtensions.cs`, `ValidatorExtensions.cs` | `Error` → `ProblemDetails`, `RequirePermission`, `ValidateToErrorAsync` |
| 2.5 | `Auth/*.cs` | LocalJwt vs OIDC, permission policy |

## Stage 3 — One module end to end: Inventory

Inventory is the richest module and the one you will extend. Read it top-down.

| # | File | Look for |
| - | ---- | -------- |
| 3.1 | `Modules/Inventory/InventoryModule.cs` | Every handler, validator, domain event handler and event subscription registered explicitly. This is the module's table of contents. |
| 3.2 | `Domain/Stock/StockItem.cs` | Rich aggregate: `Provision`, `Restock`, `Adjust`, `Reserve`, `ReleaseReservation`, `CommitDispatch`, `MarkDiscontinued`. Each returns `Result<StockMovement>` and `CheckLowStockThreshold()` raises `LowStockDetectedDomainEvent`. |
| 3.3 | `Domain/Stock/InventoryErrors.cs`, `StockMovement.cs`, `StockMovementType.cs` | Typed errors (`Error.NotFound/Problem/Conflict`), the movement ledger |
| 3.4 | `Domain/PurchaseOrders/PurchaseOrder.cs` (+ `PurchaseOrderErrors.cs`, `PurchaseOrderReceipt.cs`) | State machine `Open → PartiallyReceived → Received`, or `Cancelled`; over-receipt protection |
| 3.5 | `Database/InventoryDb.cs` | **The write side**: all hand-written SQL, `GetStockItemsForUpdateAsync` (sorted `FOR UPDATE`), advisory locks (`LockOrderAsync`, `LockProductAsync`), tombstones, `SaveStockAsync` (one `UPDATE ... FROM unnest(...)`), and `outbox.AddAsync(...)` |
| 3.6 | `Database/InventoryDbContext.cs`, `StockItemConfiguration.cs`, `Migrations/*_InitialCreate.cs` | EF model used **only** for the schema: `HasDefaultSchema("inventory")`, check constraints, unique SKU index |
| 3.7 | `Features/Stock/GetStockItems.cs` | **Simplest query slice**: query record → handler with `NpgsqlDataSource` + Dapper `QueryMultipleAsync` → endpoint `.AllowAnonymous()` |
| 3.8 | `Features/Stock/AdjustStock.cs` | **Simplest command slice**: command → validator → handler (`InTransactionAsync` → `GetStockItemForUpdateAsync` → `item.Adjust` → `SaveStockAsync`) → `PUT` endpoint with `.RequirePermission(ModifyInventory)`. It also contains `LowStockDetectedDomainEventHandler`, which publishes the integration event. |
| 3.9 | `Features/PurchaseOrders/CreatePurchaseOrder.cs`, `ReceivePurchaseOrder.cs`, `CancelPurchaseOrder.cs`, `GetPurchaseOrders.cs` | Idempotent receipt by `(purchase_order_id, receipt_reference)`. Two aggregates (PO and StockItem) change in one transaction. |
| 3.10 | `Features/Stock/ProvisionStockItem.cs`, `MarkStockDiscontinued.cs` | Inbound handlers for `product-published` / `product-discontinued`, using the per-product advisory lock and the tombstone |

## Stage 4 — Follow one order through the saga (the website's tour)

The website's **Trace an order** animation shows the same path in four frames. In each frame the highlighted (brown) boxes are the
parts doing work, and the thick arrows are the data moving. Read the frame first, then open the files listed under it.

### Frame 1 of 4: snapshot SKUs via the Catalog public API

![Trace an order, step 1: the buyer posts to /api/orders; Orders calls CatalogPublicApi synchronously](trace_an_order_01.png)

- The buyer sends `POST /api/orders` through the gateway into the **Orders** module.
- Before writing anything, Orders calls **Catalog** **in-process and synchronously** through `ICatalogPublicApi`, to check that each
  product is active and to **copy its current SKU, name and price** into the order lines. This is the *only* synchronous
  cross-module call in the system, and it is read-only.
- The order keeps the price it was placed at, even if Catalog changes the price later.
- **Code**: `Orders/Features/Orders/PlaceOrder.cs` → `Catalog/Contracts/ICatalogPublicApi.cs` → `Catalog/Features/Products/CatalogPublicApi.cs`.
- (The "Coding agent → 9 SKILL.md + AST & SQL gates" boxes at the top are the same in every frame. They show that agents write code
  through the skills, and that architecture tests guard every module.)

### Frame 2 of 4: commit the order and the outbox row with a W3C trace

![Trace an order, step 2: Orders writes orders.* and the outbox row in one transaction](trace_an_order_02.png)

- In **one PostgreSQL transaction** Orders inserts the order and its items into `orders.*` **and** an `OrderPlaced` row into
  `orders.outbox_messages`, including the current W3C `trace_parent`.
- Either both are saved or neither is, so an order can never exist without its event, and the event is never "lost" if the process crashes.
- After the commit, a wake-up signal tells the module's outbox workers there is new work. A 2-second poll is the fallback.
- **Code**: `Orders/Database/OrdersDb.cs` (`outbox.AddAsync(...)`) → `Common/Outbox/OutboxInfrastructure.cs` (`ModuleOutbox.AddAsync`, `OutboxWakeupSignal`).
- Try it: after placing an order, run `SELECT type, trace_parent, processed_on_utc FROM orders.outbox_messages ORDER BY occurred_on_utc DESC LIMIT 5;`

### Frame 3 of 4: route the topic to subscribed queues only

![Trace an order, step 3: the outbox worker publishes order-placed; the event bus routes it only to Inventory's queue](trace_an_order_03.png)

- An outbox worker claims the row with `FOR UPDATE SKIP LOCKED`, so several workers or replicas never send the same row twice.
  The `OrderPlaced` domain event handler then publishes `OrderPlacedIntegrationEvent` on topic **`order-placed`**.
- The **event bus** looks up the topic in a fixed routing table and writes it **only** to the queues of modules subscribed to it.
  Here that is Inventory's `inventory.order-placed` subscription. Nothing is broadcast to the other modules.
- In-memory this is one bounded `Channel` per subscription. With RabbitMQ it is a routing key on the `integration-events` exchange plus one durable queue per subscription.
- **Code**: `Common/Outbox/OutboxInfrastructure.cs` (`ModuleOutboxProcessor`) → `PlaceOrder.cs` (`OrderPlacedDomainEventHandler`) →
  `Common/EventBus/InMemoryEventBus.cs`, `EventBusSubscriptions.cs`, `SubscriptionDispatcher.cs` (or `RabbitMqEventBus.cs`).
- Try it: open `http://localhost:5000/api/system/architecture` to see per-topic and per-subscription delivery counters.

### Frame 4 of 4: lock the stock rows with `SELECT ... FOR UPDATE`

![Trace an order, step 4: Inventory claims the inbox row, locks inventory.stock_items FOR UPDATE and reserves or rejects](trace_an_order_04.png)

- Inventory first **claims the message in its inbox** (`INSERT INTO inventory.inbox_message_consumers ... ON CONFLICT DO NOTHING`).
  If the claim fails, the message was already handled, so a duplicate delivery does nothing.
- In the same transaction it locks the order (advisory lock), checks the "cancelled before reserved" tombstone, then locks **all**
  the order's stock rows in one sorted statement (`... WHERE product_id = ANY(@ids) ORDER BY product_id FOR UPDATE`). The sorted order
  prevents deadlocks when two orders want the same products.
- It checks every line first, then **reserves all of them or rejects the whole order**, writing `OrderStockReserved` or
  `OrderStockRejected` to `inventory.outbox_messages`. That event continues the saga: Orders confirms or rejects the order,
  and Shipments creates a `Pending` shipment (steps 4.9 and 4.10 below).
- This lock is why "5 buyers race for the last unit" ends with exactly 1 confirmed and 4 rejected orders.
- The frame says "FOR UPDATE + xmin". In the current code the lock is the `FOR UPDATE` row lock. The `xmin` row version is still
  mapped in `StockItemConfiguration.cs`, but writers are serialized by the lock, not by `xmin` checks.
- **Code**: `Common/Inbox/InboxInfrastructure.cs` → `Inventory/Features/Reservations/ReserveOrderStock.cs` → `Inventory/Database/InventoryDb.cs` (`GetStockItemsForUpdateAsync`).

### All the steps as a table

The four frames cover steps 4.1–4.8 below. The rest of the saga (4.9–4.12) is not animated on the website.

| Step | File | What happens |
| ---- | ---- | ------------ |
| 4.1 | `Modules/Orders/Features/Orders/PlaceOrder.cs` | Validate, check the `Idempotency-Key` replay, upsert the fallback customer, call **`ICatalogPublicApi.GetActiveProductsByIdsAsync`** (sync, read-only), create `Order` (`PendingStock`), raise `OrderPlaced` |
| 4.2 | `Modules/Catalog/Contracts/ICatalogPublicApi.cs` → `Catalog/Features/Products/CatalogPublicApi.cs` | The only synchronous cross-module seam: an interface in `Contracts`, an implementation in `Features` |
| 4.3 | `Modules/Orders/Database/OrdersDb.cs` | Insert the order, then `outbox.AddAsync(...)` in the same transaction |
| 4.4 | `Common/Outbox/OutboxInfrastructure.cs` | `ModuleOutbox.AddAsync` (writes the row with `trace_parent`, pulses after commit), `OutboxWakeupSignal`, `ModuleOutboxProcessor` (workers, `FOR UPDATE SKIP LOCKED`, retries) |
| 4.5 | `Modules/Orders/Contracts/OrderPlacedIntegrationEvent.cs` + the `OrderPlaced` domain event handler in `PlaceOrder.cs` | Domain event → integration event → `IEventBus.PublishAsync` |
| 4.6 | `Common/EventBus/InMemoryEventBus.cs`, `EventBusSubscriptions.cs`, `SubscriptionDispatcher.cs` (and `RabbitMqEventBus.cs`) | Frozen topic → per-subscription bounded `Channel`, consumer concurrency, retry, dead letters |
| 4.7 | `Common/Inbox/InboxInfrastructure.cs` | Claim-first `INSERT ... ON CONFLICT DO NOTHING` into `<schema>.inbox_message_consumers`, in the handler's transaction |
| 4.8 | `Modules/Inventory/Features/Reservations/ReserveOrderStock.cs` | `OrderPlacedIntegrationEventHandler` → `ReserveOrderStockCommandHandler`: **advisory lock per order → tombstone check → already reserved? → sorted `FOR UPDATE` on stock rows → check every line first → reserve all or reject all** → publish `order-stock-reserved` / `order-stock-rejected` |
| 4.9 | `Modules/Orders/Features/Orders/ConfirmOrderStock.cs`, `RejectOrderStock.cs` | Orders reacts: `Confirmed` or `StockRejected` (compensation) |
| 4.10 | `Modules/Shipments/Features/Shipments/CreateShipmentForOrder.cs` | Shipments reacts to the same event: creates a `Pending` shipment (with a cancelled-first guard) |
| 4.11 | `Shipments/.../StartShipmentPicking.cs` → `MarkShipmentPacked.cs` → `DispatchShipment.cs` | Fulfilment state machine and its events |
| 4.12 | `Inventory/Features/Reservations/CommitDispatchedStock.cs`, `ReleaseOrderStock.cs` | Dispatch lowers reserved and on-hand stock. Cancellation releases the reservation. |

Tip: in Grafana (<http://localhost:3001>, Explore → Tempo), open the trace of a `POST /api/orders` and compare its spans with this table.

## Stage 5 — The guardrails

| # | File | Look for |
| - | ---- | -------- |
| 5.1 | `tests/AGENTS.md` | What each suite proves |
| 5.2 | `tests/ModularMonolith.ArchitectureTests/*` | `ModuleIsolationTests`, `LayerDependencyTests`, `CodingConventionsAndDddTests`, `SchemaPerModuleTests` (the SQL literal scanner) |
| 5.3 | `tests/ModularMonolith.UnitTests/Domain/InventoryDomainTests.cs` | How domain rules are unit tested |
| 5.4 | `tests/ModularMonolith.IntegrationTests/PurchaseOrderTests.cs` | Real PostgreSQL via Testcontainers, `WebApplicationFactory<Program>`, `WaitForAsyncProcessingAsync()` |

## Stage 6 — The UI (`src/Web/src/`)

| # | File | Look for |
| - | ---- | -------- |
| 6.1 | `api.ts` | Every DTO and `api.*` call in one place, the `request<T>()` helper, role → permission map |
| 6.2 | `App.tsx`, `workspace.ts` | Navigation, sessions and accounts, permission-gated pages |
| 6.3 | `Inventory.tsx` | Stock list, stock detail, purchase orders, `can('inventory:modify')` gating |
| 6.4 | `Catalog.tsx`, `Fulfillment.tsx`, `System.tsx` | Other workspaces; `System.tsx` shows event bus diagnostics |

## Stage 7 — Optional: other runtimes and docs

- `runtimes/AGENTS.md`, `.agents/skills/polyglot-adapters.md`: how each concept maps to Rust, Go, TypeScript, Python and Java.
- `docs/runtime-conformance-spec.md`: the exact wire and behaviour contract (outbox batch size, retry formula, metrics names).
- `docs/pluggable-event-bus.md`, `docs/messaging-and-channels-bus.md`, `docs/service-extraction-gateway.md`, `docs/polyglot-architecture.md`.

## Reading habits that pay off

1. **Start each module from `<Module>Module.cs`.** Everything is registered explicitly, so it lists every use case.
2. **One feature = one file.** To understand an endpoint, open the single file in `Features/<Area>/` with the same name.
3. **Find the SQL in `<Module>Db.cs`** for writes, and inline in the query handler for reads.
4. **For every event handler, ask: "What if this event arrives twice, or before the event it depends on?"** Then find the lock,
   the state guard, or the tombstone that answers it.
