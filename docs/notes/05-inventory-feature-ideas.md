# 05 — Inventory Feature Ideas (ranked by difficulty)

Each idea below fits the repo's method (vertical slice + `InventoryDb` SQL + outbox and inbox) and practises a different part of the
architecture. They are grouped by how much they touch: **no schema change → schema change → new aggregate → cross-module**.

Current Inventory endpoints, for reference:

| Method | Route | Slice |
| ------ | ----- | ----- |
| GET | `/api/inventory/stock` (`lowStockOnly`, paging) | `GetStockItems` |
| GET | `/api/inventory/stock/{productId}` | `GetStockByProduct` |
| PUT | `/api/inventory/stock/{productId}/adjust` | `AdjustStock` |
| POST | `/api/inventory/stock/{productId}/restock` | `RestockItem` |
| GET | `/api/inventory/movements` (`productId`, `limit`) | `GetStockMovements` |
| GET / POST | `/api/inventory/purchase-orders` | `GetPurchaseOrders` / `CreatePurchaseOrder` |
| POST | `/api/inventory/purchase-orders/{id}/receive` | `ReceivePurchaseOrder` |
| POST | `/api/inventory/purchase-orders/{id}/cancel` | `CancelPurchaseOrder` |
| (events) | `product-published`, `product-discontinued`, `order-placed`, `order-cancelled`, `shipment-dispatched` | `ProvisionStockItem`, `MarkStockDiscontinued`, `ReserveOrderStock`, `ReleaseOrderStock`, `CommitDispatchedStock` |

---

## Level 1 — No schema change (start here)

### 1.1 Set reorder threshold ★ (fully worked in `04-inventory-new-feature.md`)
- `PUT /api/inventory/stock/{productId}/threshold`. Domain method on `StockItem`, reuses `SaveStockAsync`.
- **Practises**: the basic command slice, `Result` errors, row lock, domain event via the outbox (low stock).

### 1.2 Replenishment report (server-side "what should I order?")
- Today "On order" is computed **in the browser** (`workspace.ts` → `onOrder(...)`). Move it to a read model:
  `GET /api/inventory/replenishment` returns, per low-stock item, `available`, `reorderThreshold`, `onOrder` (the sum of
  `ordered_quantity − received_quantity` for `Open`/`PartiallyReceived` POs), and `suggestedQuantity = max(0, 2 × threshold − available − onOrder)`.
- One Dapper query over `inventory.stock_items LEFT JOIN inventory.purchase_orders` (same schema, so the join is allowed).
- **Practises**: the query slice, `PagedList<T>`, schema-qualified SQL, `.RequirePermission(Permissions.ReadInventory)`.
- UI: a "Replenishment" card with an "Order stock" button per row that pre-fills `CreatePurchaseOrder`.

### 1.3 Stock movement history with filters and paging
- Extend `GetStockMovements` (or add `SearchStockMovements`) with `movementType`, `from`/`to` dates and paging.
  `ix_stock_movements_product_id_occurred_at_utc` already supports it.
- **Practises**: query parameters, dynamic `WHERE` written safely (see `Common/Database/SqlFilters.cs`).

### 1.4 Inventory valuation / dashboard KPIs
- `GET /api/inventory/overview`: total SKUs, low-stock count, units on hand, reserved and on order, open purchase orders.
  Similar to `Orders/Features/Orders/GetOrdersOverview.cs`. Copy its shape.
- Note: price lives in **Catalog**, so a money valuation needs a projection (see 4.2). **Never** join `catalog.products`.

---

## Level 2 — Schema change in the `inventory` schema (practise `database-migrations`)

### 2.1 Write-off / damaged stock
- New `StockMovementType.WriteOff`. `StockItem.WriteOff(quantity, reason)` may only remove *available* stock
  (`on_hand − reserved ≥ quantity`), and it calls `CheckLowStockThreshold()`.
- `POST /api/inventory/stock/{productId}/write-off`, body `{ quantity, reason }`.
- **Schema**: the check constraint `ck_stock_movements_movement_type` (in `StockMovementConfiguration.cs`) lists the allowed
  movement types, so add `'WriteOff'` there, regenerate `InitialCreate`, and run `SyncRuntimeSchemas.cs`.
- **Why it is better than Adjust**: an explicit reason and type for shrinkage reporting, and the rule "never write off reserved units".

### 2.2 Expected delivery date and overdue purchase orders
- Add `expected_delivery_date` (nullable `date`) to `purchase_orders`. Validate it is not in the past at creation time.
- Add `GET /api/inventory/purchase-orders?overdue=true` (outstanding and `expected_delivery_date < today` via `TimeProvider`).
- **Practises**: an entity plus configuration change, regenerating the migration, reading with `TimeProvider`.

### 2.3 Reorder quantity (min/max replenishment)
- Add `reorder_quantity` to `stock_items` (the standard order size). The replenishment report (1.2) then suggests that quantity.
  Optional: a `POST /api/inventory/replenishment/draft` that opens one PO per low-stock item in **one transaction**, locking the stock
  rows with the sorted `GetStockItemsForUpdateAsync`.

### 2.4 Bin / shelf location
- Add `bin_location` (`varchar(40)`) to `stock_items`, a `PUT .../location` command, and show it on pick lists.
- Shipments cannot read Inventory's table, so if the pick list in Shipments needs it, **put it in the event**: add `BinLocation` to
  `ReservedOrderLineContract` (event-carried state transfer). This is a good exercise in changing a contract carefully.

---

## Level 3 — New aggregate inside Inventory

### 3.1 Cycle count (stock take) ★ recommended "real" feature
- New aggregate `StockCount` (`stock_counts` + `stock_count_lines`): status `Open → Submitted → Posted` (or `Cancelled`).
  1. `POST /api/inventory/stock-counts` with a list of product IDs takes a snapshot of the expected `quantity_on_hand`.
  2. `PUT /api/inventory/stock-counts/{id}/lines/{productId}` records the counted quantity.
  3. `POST /api/inventory/stock-counts/{id}/post` runs one transaction: lock **all** stock rows sorted (`ORDER BY product_id FOR UPDATE`),
     then for each variance call `StockItem.Adjust(counted − current, null, "Cycle count #N")`. If any line would drop below reserved,
     reject the whole post (all-or-nothing, like `ReserveOrderStock`).
- **Practises**: aggregate with child lines (`RestoreLines`-style loading, `INSERT ... SELECT unnest(...)`), state machine, multi-row
  locking without deadlocks, idempotent posting (posting a `Posted` count again is a no-op).
- **Edge case to handle**: stock moved between the snapshot and the post. Compare against the *current* value, or reject when it changed.

### 3.2 Supplier master data
- `Supplier` aggregate (`suppliers`: name, contact email, lead time in days, active flag). `purchase_orders.supplier` currently stores a
  free-text name. Add `supplier_id` and keep the name as a snapshot.
- CRUD slices plus validation that an inactive supplier cannot receive new POs. Lead time can then fill in 2.2's expected date.
- Alternative: make this its **own module** (`Purchasing` or `Suppliers`) with `scaffold-module`. Inventory would then consume
  `supplier-*` events. That is more work but good practice for module boundaries.

### 3.3 Multi-line purchase orders
- Today one PO = one product. Change it to `PurchaseOrder` + `PurchaseOrderLine`. Receipts then reference a line.
- Larger refactor: domain, SQL, receipts' idempotency key, UI and integration tests all change. Do this after 3.1.

---

## Level 4 — Cross-module (practise `cross-module-messaging`)

### 4.1 React to `low-stock-detected` (nobody subscribes today)
- `LowStockDetectedIntegrationEvent` is **published but has no subscriber** in the codebase. Options:
  - A new small `Notifications` module (scaffold it) that subscribes with
    `AddIdempotentIntegrationEventHandler<LowStockDetectedIntegrationEvent, ..., NotificationsDbContext>("notifications.low-stock-detected")`,
    stores alerts in its own schema and exposes `GET /api/notifications`.
  - Or, inside Inventory, a `LowStockDetectedDomainEvent` handler that drafts a purchase order automatically (combine with 2.3).
    Make it idempotent, so you do not create a second draft while one is still outstanding.
- **Practises**: subscriptions, inbox idempotency, out-of-order safety (an alert arriving after the stock was refilled).

### 4.2 Stock valuation with a price projection
- Inventory must not read `catalog.products`. Subscribe to `product-price-updated` (and use the price in `product-published`)
  to keep a local `unit_cost`/`unit_price` column. Handle ordering with the event's `OccurredOnUtc` (copy the
  "newest event wins" upsert in `OrdersDb.UpsertCustomerProfileAsync`).
- Then `GET /api/inventory/valuation` = Σ on_hand × price.

### 4.3 `stock-replenished` event → retry rejected orders
- When a receipt raises available stock, publish `StockReplenishedIntegrationEvent(productId, available)`. Orders could notify buyers
  whose orders ended in `StockRejected`. This is a design exercise: who owns "retry"? (Usually the buyer re-places the order.
  Avoid hidden automatic re-reservation.)

### 4.4 Multi-warehouse and transfers (advanced)
- `warehouses` + stock per `(warehouse_id, product_id)`, a `StockTransfer` aggregate (`Requested → InTransit → Received`), and reservations
  that choose a warehouse. This changes the core reservation algorithm and the contract with Shipments. Treat it as a design project,
  and read `docs/runtime-conformance-spec.md` first if you want to keep the other runtimes in parity.

---

## Suggested order

1. **1.1 Set reorder threshold**: learn the slice mechanics.
2. **1.2 Replenishment report**: learn the read side.
3. **2.1 Write-off**: learn the migration workflow.
4. **3.1 Cycle count**: a real aggregate with multi-row locking. This is the best single exercise in the list.
5. **4.1 Low-stock subscriber**: learn messaging end to end and watch the trace in Grafana.

For each one, an AI agent prompt in the repo's style works well, e.g.:

> *"Using the add-vertical-slice and database-migrations skills, add a `WriteOffStock` command and
> `POST /api/inventory/stock/{productId}/write-off` endpoint to the Inventory module with a new `WriteOff` movement type, expose it
> in the Inventory tab of `src/Web`, add unit and integration tests, and run `./scripts/verify.ps1`."*
