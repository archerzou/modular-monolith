# Zero-Downtime Module Extraction via the Traefik v3 Strangler-Fig Edge Gateway

A Modular Monolith earns its keep when **95% of your domain runs with single-process velocity**, while the **5% with extreme contention or independent scaling** (for example, `Inventory` during flash-sale stock reservations) can be extracted into an independent service **without rewriting domain logic or breaking clients**.

The reference app places a cloud-native **Traefik v3 Strangler-Fig Reverse Proxy (`infra/gateway/traefik.yml` + `infra/gateway/dynamic/routes.yml`)** in front of the monolith from Day 1, complete with W3C OpenTelemetry trace propagation into `grafana/otel-lgtm`.

---

## 1. Day-1 Topology: One Monolith, Five Explicit Edge Routers

All external clients and the React 19 operations UI (`src/Web`) talk exclusively to `gateway:8080` (`http://localhost:5000`), never directly to `api:8080`:

| Traefik Router | Route Rule | Header Emitted | Upstream Env Var | Day-1 Target |
| :--- | :--- | :--- | :--- | :--- |
| `users-router` | `/api/users`, `/api/users/*` | `X-ModularMonolith-Module: Users` | `USERS_UPSTREAM` | `http://api:8080` |
| `catalog-router` | `/api/catalog`, `/api/catalog/*` | `X-ModularMonolith-Module: Catalog` | `CATALOG_UPSTREAM` | `http://api:8080` |
| `inventory-router` | `/api/inventory`, `/api/inventory/*` | `X-ModularMonolith-Module: Inventory` | `INVENTORY_UPSTREAM` | `http://api:8080` |
| `orders-router` | `/api/orders`, `/api/orders/*` | `X-ModularMonolith-Module: Orders` | `ORDERS_UPSTREAM` | `http://api:8080` |
| `shipments-router` | `/api/shipments`, `/api/shipments/*` | `X-ModularMonolith-Module: Shipments` | `SHIPMENTS_UPSTREAM` | `http://api:8080` |
| `system-router` | Everything else (`PathPrefix(/)`, priority 1): `/health`, `/ready`, `/openapi/*`, `/api/system/*` | `X-ModularMonolith-Module: System` | `SYSTEM_UPSTREAM` | `http://api:8080` |

Because Traefik watches `/etc/traefik/dynamic/routes.yml` (`watch: true`) and exports OTLP HTTP spans (`serviceName: ModularMonolith.Gateway` -> `http://otel-lgtm:4318/v1/traces`), every incoming HTTP request starts a unified distributed trace at the edge gateway before crossing into the monolith, outbox, event bus, inbox, and PostgreSQL 18.

---

## 2. Four-Step Module Extraction Playbook (Even Across Languages!)

Because the app already enforces:
1. **Zero cross-module internal project/package references**,
2. **Exclusive PostgreSQL schemas (`0` tables in `public`, zero cross-schema SQL joins)**,
3. **An event bus with an in-memory and a RabbitMQ transport, fed by a transactional outbox and consumed through an inbox**, and
4. **6 wire-compatible runtime implementations (`.NET 11`, `Rust`, `Go`, `TypeScript`, `Python`, `Java 27`)**,

extracting a hot module like `Inventory`—even from a `.NET 11` monolith into a standalone `Rust` service—requires **zero client URL changes**:

### Step 1 — Switch Async Topics to RabbitMQ
Start every process with `EVENTBUS_TRANSPORT=RabbitMq` (see [pluggable-event-bus.md](./pluggable-event-bus.md)) so `product-published`, `order-placed`, `order-cancelled`, `order-stock-reserved`, `order-stock-rejected`, and `shipment-dispatched` flow through durable queues between processes, while `<schema>.outbox_messages` and `<schema>.inbox_message_consumers` stay unchanged. The RabbitMQ topology is the same in all six runtimes. Kafka or NATS would need their own `IEventBus` implementation.

### Step 2 — Move the Module's PostgreSQL Schema
Because `inventory.*` has zero foreign keys or SQL joins to `users`, `catalog`, `orders`, or `shipments`, replicate or dump `inventory` cleanly into its own PostgreSQL instance:

```sh
pg_dump --schema=inventory "$MONOLITH_DB_URL" | psql "$INVENTORY_DB_URL"
```

### Step 3 — Boot the Extracted Service (Same Language or Polyglot!)
Spin up the extracted `inventory-service` container (for example, built from `runtimes/rust/Dockerfile` pointed at `$INVENTORY_DB_URL` and sharing the same `JWT_SECRET_KEY` or `AUTH_OIDC_AUTHORITY`).

### Step 4 — Flip One Environment Variable on `gateway`
Point `/api/inventory/*` to the new service at the Traefik edge proxy:

```sh
INVENTORY_UPSTREAM=http://inventory-service:8080 docker compose up -d gateway
```

If latency or error budgets regress, roll back in `<1 second` by restoring `INVENTORY_UPSTREAM=http://api:8080`.
