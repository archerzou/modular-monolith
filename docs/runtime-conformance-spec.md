# Polyglot Modular Monolith — Canonical Implementation Specification

Every language implementation (`rust`, `go`, `typescript`, `python`, `java`) MUST implement **100% behavioral, architectural, database-schema, security, telemetry, and HTTP wire parity** with the `.NET 11` baseline.

---

## 1. Non-Negotiable Architectural Rules (Enforced by Automated Architecture Tests in Every Language)

1. **5 Isolated Bounded Context Modules**:
   - `users` (schema: `users`), `catalog` (schema: `catalog`), `inventory` (schema: `inventory`), `orders` (schema: `orders`), `shipments` (schema: `shipments`), plus `common` shared kernel and `api` composition root.
   - Each module is split into four folders plus a module root:
     - `contracts`: Immutable cross-module `*IntegrationEvent` contracts, plus the read-only synchronous `CatalogPublicApi` (`GetActiveProductsByIds`) on `catalog`. **Zero dependencies on module internals, frameworks or drivers.**
     - `domain`: Pure aggregates, entities, value objects, typed `Result<T>` / `Error`, and `*DomainEvent` records. **Zero outward or framework/DB/HTTP dependencies.**
     - `features`: One file per use case holding its command/query, validation, handler, HTTP endpoint (mapping `Result<T>` to RFC 7231/9457 `ProblemDetails`, gated by RBAC permissions), `*DomainEventHandler`s (which publish `*IntegrationEvent`s to `EventBus`) and `*IntegrationEventHandler`s. Read queries may run SQL against the module's own schema. **Never depends on the module root or the host.**
     - `database`: Concrete schema-scoped repositories, the module database (transaction + Outbox writer with wakeup signal), migrations and read SQL. **Never depends on `features`, HTTP or the host.**
     - Module root: wires handlers, endpoints, the per-module Outbox processor, idempotent Inbox subscriptions and schema registration. **The host (`api`) may depend only on a module's root and `contracts`.**
     - No interface per service: handlers, repositories and the module database are concrete. Interfaces are kept for contracts, shared-kernel seams (clock, event bus, cache) and middleware.
2. **Strict Module Isolation**:
   - Module `A` MUST NEVER import or depend on Module `B`'s `domain`, `features`, `database` or root.
   - Cross-module imports are restricted strictly to `<producer>.contracts`.
   - Production module/package dependency graph MUST be strictly acyclic (verified via DFS cycle detection in each runtime's architecture test suite).
3. **PostgreSQL 18 Schema-per-Module & SQL Guardrails**:
   - **Zero base tables in `public`**: Verified at startup (`VerifyZeroPublicSchemaTables` throws/panics on startup if `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'` returns > 0 rows) AND verified in integration/conformance tests.
   - **Static SQL Guardrail Test**: Every runtime's architecture test suite MUST scan all source files inside each module (excluding migration DDL if separate, or verifying migration DDL targets only `<owned_schema>`) and assert that EVERY SQL `FROM`, `JOIN`, `INTO`, and `UPDATE` table reference explicitly prefixes `<owned_schema>.<table>` (e.g., `FROM orders.orders`) and NEVER references an unqualified table, `public.`, or another module's schema!
4. **In-Process Topic-Routed Bounded-Channel Pub/Sub Bus + Transactional Outbox & Idempotent Inbox**:
   - **Never** broadcast to all modules or share a single global queue (no head-of-line blocking).
   - Freeze an `O(1)` topic routing map (`topicName -> [subscription queue]`) at startup.
   - Each `(topicName, subscriptionName)` gets its **own isolated bounded queue/channel** (`capacity = max(16, EventBus__ChannelCapacity)`, default `1024`) and `EventBus__ConsumerConcurrency` (default `4`, below `1` means `1`) background consumer tasks/goroutines/virtual-threads, which is also the RabbitMQ prefetch.
   - Retry transient handler failures up to `EventBus__MaxDeliveryAttempts` (default `3`) with exponential backoff `InitialRetryDelayMs * (1 << (attempt - 1))` (`75ms`, `150ms`), recording `retriedCount` per retry and storing a `DeadLetterItem` (replayable via `POST /api/system/event-bus/dead-letters/{id}/replay`) after exhausting attempts without impacting sibling subscribers.
   - **Outbox**: Writing domain state and `<schema>.outbox_messages` (including W3C `trace_parent`) happens inside the **same PostgreSQL transaction**, pulsing a per-module bounded wakeup channel (`capacity = 1`) immediately after `COMMIT` (with a `2s` fallback poll, batch size `25`). Each module runs `min(Outbox__Workers, max(1, floor(poolMax / (2 × modules))))` workers per process (`Outbox__Workers` default `4`): a pulse wakes one idle worker, a worker that claims a full batch wakes one more, and only one worker per module does the timed poll and the retention pass. Rows are claimed with `SELECT ... FOR UPDATE SKIP LOCKED` (only `attempt_count < Outbox__MaxAttempts` (default `10`) and `next_attempt_on_utc` NULL or due), so several workers or replicas never publish the same row twice. A failure increments `attempt_count`, stores `error` and sets `next_attempt_on_utc = now() + Outbox__RetryDelaySeconds` (default `30`); a row at the limit stays unprocessed as a dead letter. Only `.v1` wire types are dispatched; an unknown or unversioned type is parked the same way. New messages use the simple domain-event name with a `.v1` suffix. Each `DomainEventHandler` records `(outbox_message_id, handler_name)` in `<schema>.outbox_message_consumers` and sets `processed_on_utc`. An hourly retention pass deletes processed outbox messages and inbox records older than `Outbox__RetentionDays` (default `7`; `0` or less disables it), with their consumer rows, in batches of 1,000.
   - **Inbox**: Every subscribed `IntegrationEventHandler` executes inside a consumer-schema DB transaction whose first statement is `INSERT INTO <consumer_schema>.inbox_message_consumers (inbox_message_id, name) VALUES (...) ON CONFLICT DO NOTHING`. If no row was inserted the message was already handled and the handler is skipped. Otherwise the handler runs and its writes commit with the claim. A concurrent duplicate blocks on the primary key until the first transaction ends, so there is no read-then-write race and no advisory lock. `<consumer_schema>.inbox_messages` is recorded in the same transaction.
5. **OpenTelemetry Distributed Tracing (`W3C traceparent`)**:
   - Extract incoming `traceparent` header on HTTP requests (or generate a new W3C trace ID `00-<32hex>-<16hex>-01`), attach to request context, persist `trace_parent` in `<schema>.outbox_messages`, restore parent trace context in Outbox processor -> EventBus publish span (`publish <topic>`) -> Inbox consume span (`inbox.consume <handler>`), and export spans asynchronously via OTLP HTTP (`OTEL_EXPORTER_OTLP_HTTP_ENDPOINT` or `OTEL_EXPORTER_OTLP_ENDPOINT`) when configured!
   - **Metrics and logs** go to the same OTLP/HTTP collector (`/v1/metrics`, `/v1/logs`, OTLP JSON). Every runtime emits the same instruments: `http.server.request.duration` (histogram, seconds, semantic-convention buckets, attributes `http.request.method`, `http.response.status_code` and `http.route` as the route *template*, never the raw path), `outbox.dispatched` / `outbox.failed` (`context`), `eventbus.published` (`topic`), and `eventbus.delivered` / `eventbus.retried` / `eventbus.dead_lettered` (`topic`, `subscription`), all cumulative, exported every `OTEL_METRIC_EXPORT_INTERVAL` ms (default `60000`). Application log records carry the active `traceId`/`spanId`.
6. **Zero-Warning Build**:
   - Every runtime must compile and lint with **zero warnings** (`cargo clippy --workspace --all-targets -- -D warnings`, `go vet ./...`, `tsc --noEmit` with `strict: true`, `ruff check`, `javac -Xlint:all -Werror`).

---

## 2. Environment Variables & Startup Configuration

Every runtime binary/server MUST read these environment variables (matching `docker-compose.yml` & `ModularMonolith.ConformanceTests`):

- **HTTP Port**: `PORT` or `ASPNETCORE_HTTP_PORTS` (default `"8080"`, bind `0.0.0.0:<port>`).
- **Database Connection**:
  - Check `DATABASE_URL` first; if unset, parse `ConnectionStrings__Database` (supports both `postgres://user:pass@host:port/db` URLs AND ADO.NET/Npgsql key-value strings `Host=postgres;Port=5432;Database=modular_monolith;Username=modular_monolith;Password=modular_monolith_dev_password;...`!).
- **Startup Flags**:
  - `Database__ApplyMigrationsOnStartup` (or `DATABASE_APPLY_MIGRATIONS`, default `"true"`): Run all 5 module schema migrations + verify 0 tables in `public`.
  - Demo data is opt-in via `Database__SeedDemoData` or `DATABASE_SEED_DEMO_DATA`. Password personas and their credentials require Development, LocalJwt and explicit seeding.
- **Auth & JWT**:
  - `Authentication__Mode` (or `AUTH_MODE`, default `"LocalJwt"`, or `"Oidc"` case-insensitive).
  - `Authentication__Oidc__Authority` (`AUTH_OIDC_AUTHORITY`), `Authentication__Oidc__Audience` (`AUTH_OIDC_AUDIENCE`), `Authentication__Oidc__AutoProvisionUsers` (default `"true"`).
  - `Jwt__Issuer` (`JWT_ISSUER`, default `"modular-monolith-api"`), `Jwt__Audience` (`JWT_AUDIENCE`, default `"modular-monolith-web"`), `Jwt__SecretKey` (`JWT_SECRET_KEY`, default `"modular-monolith-local-development-jwt-signing-key-change-in-production!"`, must be >= 32 chars in `LocalJwt` mode), `Jwt__ExpirationInMinutes` (`JWT_EXPIRATION_MINUTES`, default `480`).
- **EventBus**:
  - `EventBus__ChannelCapacity` (default `1024`), `EventBus__MaxDeliveryAttempts` (default `3`), `EventBus__InitialRetryDelayMs` (default `75`).
- **CORS**:
  - Allow origins from `Cors__AllowedOrigins__0`, `Cors__AllowedOrigins__1`, `Cors__AllowedOrigins__2` (defaulting to `http://localhost:3000`, `http://127.0.0.1:3000`, `http://localhost:5173`, `http://127.0.0.1:5173`), allowing any header and methods `GET, POST, PUT, DELETE, OPTIONS`.
- **OpenTelemetry**:
  - `OTEL_SERVICE_NAME` (default `"ModularMonolith.Api"`), `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HTTP_ENDPOINT`, `OTEL_EXPORTER_OTLP_PROTOCOL`, `OTEL_METRIC_EXPORT_INTERVAL` (ms, default `60000`).

---

## 3. PostgreSQL 18 Schema: One Cumulative Migration per Module

Each module owns exactly one migration, the .NET EF Core `InitialCreate` in `src/Api/Modules/<Module>/Database/Migrations/`. It is the single source of truth for the module's DDL. `dotnet run scripts/SyncRuntimeSchemas.cs` scripts it into the SQL file every other runtime embeds, and CI fails (`-- --check`) when a copy drifts:

| Runtime | Generated schema file |
| --- | --- |
| Go | `runtimes/go/internal/modules/<schema>/database/schema.sql` |
| Rust | `runtimes/rust/crates/modules/src/<schema>/database/schema.sql` |
| TypeScript | `runtimes/typescript/src/modules/<schema>/database/schema-sql.ts` |
| Python | `runtimes/python/modular_monolith/modules/<schema>/database/schema.sql` |
| Java | `runtimes/java/src/main/resources/db/<schema>.sql` |

Every file is re-runnable (`CREATE ... IF NOT EXISTS`, seed rows `ON CONFLICT DO NOTHING`) and records the same row in `<schema>."__EFMigrationsHistory"` that EF Core writes, so any runtime can start on a database another runtime created. A runtime applies each file in one transaction under `pg_advisory_xact_lock(hashtextextended('modular-monolith:migrations', 0))`. A guard at the top refuses a schema that holds a different migration id (or the old `schema_migrations` table): recreate the database (`docker compose down -v`) after the template's schema changes. Schema changes are folded into `InitialCreate`; a module never gets a second migration.

Tables per schema (each schema also has `outbox_messages`, `outbox_message_consumers`, `inbox_messages`, `inbox_message_consumers` and `"__EFMigrationsHistory"`):

- `users`: `permissions`, `roles`, `role_permissions`, `users`, `user_roles`.
- `catalog`: `categories`, `products` (description, price and lifecycle only; stock levels belong to Inventory).
- `inventory`: `stock_items`, `stock_movements`, `stock_reservations`, `stock_reservation_lines`, `cancelled_orders`, `discontinued_products` (a tombstone per discontinued product), `purchase_orders`, `purchase_order_receipts`.
- `orders`: `customers` (including the nullable `profile_updated_at_utc`: when the Users event its name came from occurred), `orders` (including `idempotency_key` with a unique `(customer_id, idempotency_key)` index and `fulfilment_started_at_utc`), `order_items`.
- `shipments`: `shipments`, `shipment_items`, `cancelled_orders`.

Primary keys are UUIDv7 (time-ordered) in every runtime; only the JWT `jti` stays random.

**Seeded Permissions (13) & Roles (4)** (seed rows of the `users` migration):
- Permissions: `users:read`, `users:modify`, `catalog:read`, `catalog:modify`, `inventory:read`, `inventory:modify`, `orders:read`, `orders:create`, `orders:manage`, `shipments:read`, `shipments:manage`, `system:read`, `system:manage`.
- Roles -> Permissions:
  - `Admin`: all 13 permissions
  - `CatalogManager`: `users:read`, `catalog:read`, `catalog:modify`, `inventory:read`, `orders:read`, `system:read`
  - `WarehouseOperator`: `users:read`, `catalog:read`, `inventory:read`, `inventory:modify`, `orders:read`, `shipments:read`, `shipments:manage`, `system:read`
  - `Customer`: `users:read`, `catalog:read`, `orders:read`, `orders:create`, `shipments:read` (stock levels are public; movements are warehouse data)

---

## 4. Cryptography, Auth, Seed Data & Wire Test Vectors

### 4.1 Cross-Runtime Argon2id PHC Vector (MUST Verify in Unit Tests!)
- Algorithm: `Argon2id` (`v=19`, `m=19456` KiB / 19 MiB, `t=2`, `p=1`, `salt = 16 random bytes`, `tagLength = 32 bytes`).
- Encoded String (standard PHC format): `"$argon2id$v=19$m=19456,t=2,p=1$<UNPADDED_STD_BASE64_SALT>$<UNPADDED_STD_BASE64_HASH>"`.
- **Mandatory Unit Test Vector (Argon2id)**:
  - Password: `"Demo!Admin123"`
  - Salt Hex: `"000102030405060708090A0B0C0D0E0F"` (Base64 unpadded: `"AAECAwQFBgcICQoLDA0ODw"`)
  - Expected PHC String: `"$argon2id$v=19$m=19456,t=2,p=1$AAECAwQFBgcICQoLDA0ODw$hFDIdEJ2XZhoZoy4PXLzYUEuMaEMBvk96XyNVwczjpY"`
- Argon2id is the only accepted format. There is no legacy fallback and no rehash on login.
- Constant-time comparison on `Verify`, and dummy Argon2id verification on unknown email during login.

### 4.2 JWT HS512 (LocalJwt) & Asymmetric JWKS (Oidc) Format + RBAC Claims Enrichment
- `LocalJwt` mode: `HS512` signed with UTF-8 bytes of `Jwt__SecretKey` (**minimum 64 bytes** per RFC 7518; fail-fast outside Development if unset or using a dev/placeholder value).
- `Oidc` mode: MUST verify JWT signatures against the external IdP's OIDC Discovery (`/.well-known/openid-configuration`) + JWKS public keys using a vetted JOSE/OIDC library with asymmetric algorithm allowlisting (`RS256/384/512`, `PS256/384/512`, `ES256/384/512`, `EdDSA`), enforcing `exp`, `nbf`, `iss`, `aud`, and `RequireHttpsMetadata` (`true` by default). Never accept unsigned tokens or fall back to symmetric `HS*` keys in OIDC mode.
- Claims in issued token:
  - `sub`: `user.id` (UUID lowercase string)
  - `email`: `user.email`
  - `jti`: random UUID string
  - `iss`: `Jwt__Issuer` (`"modular-monolith-api"`)
  - `aud`: `Jwt__Audience` (`"modular-monolith-web"`)
  - `iat`, `exp` (`now + ExpirationInMinutes * 60`)
- On incoming `Authorization: Bearer <token>`:
  - Missing/invalid/expired token on protected endpoint -> `401 Unauthorized`
  - Resolve permissions for `identity_id` (local subject in LocalJwt or a verified issuer-and-subject key in OIDC) from 5-min in-memory cache (`auth:permissions:{identityId}`) or SQL join on `users.users` + `users.user_roles` + `users.role_permissions WHERE u.identity_id = $1 AND u.is_active = TRUE`.
  - Missing required permission -> `403 Forbidden`.
  - Evict `auth:permissions:{identityId}` immediately on `PUT /api/users/{id}/role`!

### 4.3 Demo Personas & Catalog Seed (Idempotent)
1. **4 Demo Personas** (register if email does not exist, in this exact order — `personas[0]` MUST be `Admin`):
   - `("Platform Admin", "Admin", "admin@example.com", "Demo!Admin123", "Elena", "Vance", "Full access across Users, Catalog, Inventory, Orders, Shipments, and System telemetry.")`
   - `("Catalog Manager", "CatalogManager", "catalog@example.com", "Demo!Catalog123", "Marcus", "Chen", "Manages categories, SKUs, pricing, and product lifecycle transitions.")`
   - `("Warehouse Operator", "WarehouseOperator", "warehouse@example.com", "Demo!Warehouse123", "Sora", "Takahashi", "Manages warehouse stock, restocks, picking, packing, carrier dispatch, and delivery.")`
   - `("B2B Buyer", "Customer", "buyer@example.com", "Demo!Buyer123", "Liam", "O'Connor", "Browses active SKUs, submits purchase orders, and tracks or cancels orders.")`
   *(Ensure `orders.customers` is populated via Outbox -> EventBus -> Inbox `UserRegisteredIntegrationEvent`!)*
2. **3 Categories & 6 Products** (seed only if `SELECT COUNT(*) FROM catalog.categories` == 0):
   - `compute-nodes` ("Compute & Rack Nodes", "High-density rack servers and AI inference blade units."):
     - `SRV-BLADE-X2` | "Rackmount Blade Server X2 (64-Core)" | "Dual-socket 2U rackmount compute node with redundant NVMe bays." | `4250.00` | `"USD"` | `14800`g | `publishImmediately: true` (`Active`)
     - `GPU-MOD-H200` | "Tensor Accelerator Module 141GB" | "High-bandwidth PCIe Gen5 inference accelerator card — scarce allocation." | `8900.00` | `"USD"` | `3200`g | `publishImmediately: true` (`Active`, starts low-stock!)
   - `optical-networking` ("Optical Networking", "Top-of-rack switches, transceivers, and low-latency interconnects."):
     - `SW-TOR-400G` | "32-Port 400GbE Top-of-Rack Switch" | "Non-blocking L2/L3 spine-leaf optical switch with redundant PSUs." | `6100.00` | `"USD"` | `9400`g | `publishImmediately: true` (`Active`)
     - `OPT-QSFP-DD` | "400G QSFP-DD Optical Transceiver" | "Single-mode 2km optical transceiver module for data center fabrics." | `390.00` | `"USD"` | `180`g | `publishImmediately: true` (`Active`)
   - `industrial-edge` ("Industrial Edge Gateways", "Ruggedized telemetry gateways and DIN-rail sensor controllers."):
     - `EDG-GW-PRO` | "Rugged Industrial Telemetry Gateway" | "IP67 fanless edge controller with dual LTE/5G uplink and Modbus/OPC-UA." | `1150.00` | `"USD"` | `2100`g | `publishImmediately: true` (`Active`)
     - `EDG-NPU-MINI` | "Compact Vision Edge Unit (Draft)" | "Next-generation DIN-rail optical inspection unit awaiting final QA sign-off." | `780.00` | `"USD"` | `950`g | `publishImmediately: false` (`Draft` — NOT in `inventory.stock_items` until published!)
   - Opening stock is Inventory's, not Catalog's. When the host seeds demo data, Inventory provisions these SKUs with opening stock (`Opening stock` movement): `SRV-BLADE-X2` 18 / reorder 5, `GPU-MOD-H200` 2 / 3 (starts low-stock), `SW-TOR-400G` 12 / 4, `OPT-QSFP-DD` 60 / 15, `EDG-GW-PRO` 24 / 6, `EDG-NPU-MINI` 15 / 5. Every other product is provisioned with 0 / 0 and stocked through adjustments, restocks and purchase orders.

---

## 5. Complete HTTP Endpoints, Status Codes & JSON Contracts (42 Endpoints, `camelCase`)

### 5.1 Error Envelope (RFC 7231 / 9457 `ProblemDetails`)
- Validation (`400`):
  ```json
  {
    "type": "https://tools.ietf.org/html/rfc7231#section-6.5.1",
    "title": "General.Validation",
    "status": 400,
    "detail": "One or more validation errors occurred.",
    "errors": [{ "code": "Email.InvalidFormat", "description": "Human-readable validation message.", "type": 1 }]
  }
  ```
  - Every `errors[]` entry has `type: 1` and a `code` of the form `<Field>.<Rule>`. `<Field>` is the request field in PascalCase (`Email`, `ShippingStreet`, `RecipientName`); items in a list are indexed (`Items[0].Quantity`).
  - `<Rule>` is one of: `NotEmpty` (missing, blank, empty UUID or empty list), `MinLength`, `MaxLength`, `Length` (exact length), `InvalidFormat` (email, slug, SKU pattern), `GreaterThan`, `GreaterThanOrEqual`, `LessThanOrEqual`, `OutOfRange` (inclusive range).
  - Each field reports **at most one** error: the first failing rule, checked in the order `NotEmpty`, length rules, `InvalidFormat`, numeric rules. All fields are validated (no stopping at the first invalid field). `description` is free text and not part of the contract.
  - Strings are trimmed only where a rule says so (supplier name, receipt reference, recipient name). A missing JSON field or `null` string is treated as its default (`""`, `0`, empty UUID) and validated normally.
- Unreadable request body (`400`): malformed JSON, a missing body on an endpoint that takes one, or a JSON value of the wrong type (a number where a string is expected, `null` or a string for a number, UUID or boolean) returns `General.Validation` with exactly one error, `{ "code": "Request.InvalidJson", "type": 1 }`. It is never a `500`. A fractional number for an integer field is also unreadable. A field that is **missing** from the JSON object takes its type's default (`0`, `false`, the empty UUID, `""`, an empty list) and is then validated, so `{}` on restock returns `Quantity.GreaterThan`; a `null` string is read as `""` and validated the same way.
- Unknown route (`404`) and a path id that is not a UUID (`404`): `{ "title": "General.NotFound", "status": 404 }`. Known path with an unsupported method (`405`): `{ "title": "General.MethodNotAllowed", "status": 405 }`.
- Domain Problem (`400`), NotFound (`404`), Conflict (`409`):
  ```json
  {
    "type": "https://tools.ietf.org/html/rfc7231#section-6.5.1",
    "title": "Catalog.DuplicateSku",
    "status": 409,
    "detail": "A product with the specified SKU already exists."
  }
  ```
- `PagedList<T>`: `{ "items": [...], "page": 1, "pageSize": 25, "totalCount": 6, "hasNextPage": false, "hasPreviousPage": false }`. `page` below 1 becomes 1 and `pageSize` is clamped to 1–100.
- Money: prices are decimals rounded to 2 places with banker's rounding (half to even): `12.345` is stored as `12.34`, `12.355` as `12.36`. Runtimes MUST NOT do money arithmetic in binary floating point.
- Note on JSON numbers: `unitPrice`, `totalAmount`, `lineTotal`, `confirmedRevenue` MUST serialize as JSON **numbers** (e.g. `1200` or `1200.5`, NOT quoted strings `"1200.00"`!). Timestamps MUST serialize as ISO-8601 UTC strings (`"2026-12-03T12:00:00Z"`).

### 5.2 System (7 Endpoints)
1. `GET /health` (Anon) -> `200 OK` `{ "status": "Healthy", "totalDurationMs": 0.05, "checks": [] }`
2. `GET /ready` (Anon) -> Executes `SELECT 1` + verifies schema exists for each of `users`, `catalog`, `inventory`, `orders`, `shipments` -> `200 OK`:
   ```json
   {
     "status": "Healthy",
     "totalDurationMs": 2.5,
     "checks": [
       { "name": "schema:users", "status": "Healthy", "durationMs": 0.5, "error": null },
       { "name": "schema:catalog", "status": "Healthy", "durationMs": 0.5, "error": null },
       { "name": "schema:inventory", "status": "Healthy", "durationMs": 0.5, "error": null },
       { "name": "schema:orders", "status": "Healthy", "durationMs": 0.5, "error": null },
       { "name": "schema:shipments", "status": "Healthy", "durationMs": 0.5, "error": null }
     ]
   }
   ```
3. `GET /api/system/architecture` (Anon) -> `200 OK`:
   - `service`: `"Modular Monolith"`
   - `runtime`: e.g. `"Rust (Axum + SQLx)"` / `"Go 1.27 (net/http + pgx)"` / `"TypeScript (Node 26 + Hono)"` / `"Python 3.15 (FastAPI + psycopg3)"` / `"Java 27 (Spring Boot + Virtual Threads)"`
   - `databaseEngine`: `"PostgreSQL 18 (Schema-per-Module)"`
   - `messagingTransport`: the active event bus transport, `"in-memory"` or `"rabbitmq"` (from `EventBus__Transport` = `InMemory` | `RabbitMq`)
   - `authentication`: `{ "mode": authMode, "authorizationModel": "In-App RBAC", "oidcAuthority": ... }`
   - `openTelemetry`: `{ "otlpExporterEnabled": bool, "signals": ["Traces", "Metrics", "Logs"] }`
   - `modules`: sorted by `moduleName` ASC: `Catalog` (`catalog`), `Inventory` (`inventory`), `Orders` (`orders`), `Shipments` (`shipments`), `Users` (`users`) with `{ moduleName, schemaName, dbContext }`.
   - `eventBus`: `{ transport, totalPublished, totalDelivered, totalRetried, totalDeadLettered, activeInFlight, subscriptions: [...10 active subscriptions sorted by topicName ASC, subscriptionName ASC...] }`. The endpoint is anonymous, so it carries no dead-letter error text and no OTLP endpoint.
4. `GET /api/system/demo-personas` (Anon) -> `200 OK` array of 4 `DemoPersona` objects only for an explicitly seeded LocalJwt development instance, otherwise an empty array.
5. `GET /api/system/event-bus/dead-letters` (`system:read`) -> `200 OK` array of `{ id, eventId, topicName, subscriptionName, errorMessage, attempts, failedAtUtc }`, newest first.
6. `POST /api/system/event-bus/dead-letters/{id}/replay` (`system:manage`) -> `204 No Content`, or `404 Not Found` for an unknown or malformed id.
7. `GET /openapi/v1.json` (Anon) -> `200 OK` valid OpenAPI 3.0/3.1 JSON document listing all routes.

### 5.3 Users (6 Endpoints)
Register and login share a fixed-window limit per client IP. The client IP is the TCP peer unless the peer is a trusted proxy (loopback, plus the comma-separated IPs or CIDR ranges in `ForwardedHeaders__TrustedProxies`); then it is the rightmost `X-Forwarded-For` hop that is not itself trusted, so a client cannot pick its own bucket by sending the header (`RateLimiting__AuthPermitLimit`, default `20`, per `RateLimiting__AuthWindowSeconds`, default `60`). Over the limit they return `429 Too Many Requests` as `ProblemDetails` with a `Retry-After` header. The conformance suite raises the limit.

1. `POST /api/users/register` (Anon) -> `{ email, password, firstName, lastName }` -> `201 Created` `{ "userId": "..." }` (`409` duplicate email, `400` invalid input / len(password)<8 / OIDC mode). Always assigns the `"Customer"` role (the body has no role field), raises `UserRegisteredDomainEvent`.
2. `POST /api/users/login` (Anon) -> `{ email, password }` -> `200 OK` `{ accessToken, userId, email, firstName, lastName, roles, permissions }` (`400` invalid credentials or OIDC mode).
3. `GET /api/users/me` (`users:read`) -> `200 OK` `{ id, email, firstName, lastName, isActive, createdAtUtc, roles }`.
4. `GET /api/users` (`users:modify`) -> `?page=1&pageSize=25` -> `200 OK` `PagedList<UserResponse>` ordered by `created_at_utc DESC`.
5. `PUT /api/users/me/profile` (`users:read`) -> `{ firstName, lastName }` -> `204 No Content` (raises `UserProfileUpdatedDomainEvent` if changed; the user row is read `FOR UPDATE` first, so the event's timestamp is taken under the row lock). The integration event carries `userId`, `email`, `firstName`, `lastName`.
6. `PUT /api/users/{id}/role` (`users:modify`) -> `{ roleName }` -> `204 No Content` (`400` invalid role, `404` missing user; replaces user role and invalidates permission cache).

### 5.4 Catalog (9 Endpoints)
1. `GET /api/catalog/categories` (Anon) -> `200 OK` `CategoryResponse[]` (`{ id, slug, name, description, productCount, createdAtUtc }`, ordered by `name ASC`).
2. `POST /api/catalog/categories` (`catalog:modify`) -> `{ slug, name, description? }` -> `201 Created` `{ "categoryId": "..." }` (`409` duplicate slug, `400` invalid slug `^[a-zA-Z0-9-]+$`).
3. `GET /api/catalog/products` (Anon) -> `?search=&categoryId=&status=&page=1&pageSize=25` -> `200 OK` `PagedList<ProductResponse>` (`{ id, categoryId, categoryName, sku, name, description, unitPrice, currency, weightGrams, status, createdAtUtc, updatedAtUtc }`, ordered by `created_at_utc DESC`).
4. `GET /api/catalog/products/{id}` (Anon) -> `200 OK` `ProductResponse` or `404`.
5. `POST /api/catalog/products` (`catalog:modify`) -> `{ categoryId, sku, name, description="", unitPrice, currency="USD", weightGrams, publishImmediately=true }` -> `201 Created` `{ "productId": "..." }` (`404` category missing, `409` duplicate SKU, `400` validation). If `publishImmediately == true`, status is `"Active"` and raises `ProductPublishedDomainEvent`.
6. `POST /api/catalog/products/{id}/publish` (`catalog:modify`) -> `204 No Content` (`404`, `409` if already `Active`, `400` if `Discontinued`). Raises `ProductPublishedDomainEvent`.
7. `PUT /api/catalog/products/{id}` (`catalog:modify`) -> `{ name, description="", weightGrams }` -> `204 No Content` (`404`, `400` if `Discontinued`).
8. `PUT /api/catalog/products/{id}/price` (`catalog:modify`) -> `{ unitPrice }` -> `204 No Content` (`404`, `400` if `<= 0` or `Discontinued`). Raises `ProductPriceUpdatedDomainEvent` if `Active` and changed.
9. `POST /api/catalog/products/{id}/discontinue` (`catalog:modify`) -> `204 No Content` (`404`, `400` if already `Discontinued`). Raises `ProductDiscontinuedDomainEvent` if previously `Active`.

### 5.5 Inventory (9 Endpoints)
1. `GET /api/inventory/stock` (Anon) -> `?lowStockOnly=false&page=1&pageSize=25` -> `200 OK` `PagedList<StockItemResponse>` (`{ id, productId, sku, productName, quantityOnHand, quantityReserved, availableQuantity, reorderThreshold, isLowStock, isDiscontinued, updatedAtUtc }`, ordered by `sku ASC`).
2. `GET /api/inventory/stock/{productId}` (Anon) -> `200 OK` `StockItemResponse` or `404` *(lookup by `product_id`!)*.
3. `POST /api/inventory/stock/{productId}/restock` (`inventory:modify`) -> `{ quantity, reference? }` -> `204 No Content` (`400` if `quantity <= 0` or `isDiscontinued`, `404`). Default reference: `"Manual warehouse restock"`.
4. `PUT /api/inventory/stock/{productId}/adjust` (`inventory:modify`) -> `{ quantityDelta, reorderThreshold?, reason }` -> `204 No Content` (`400` if `quantityOnHand + quantityDelta < quantityReserved` or empty reason, `404`).
5. `GET /api/inventory/movements` (`inventory:read`) -> `?productId=&limit=50` -> `200 OK` `StockMovementResponse[]` (`{ id, productId, sku, movementType, quantityDelta, reference, occurredAtUtc }`, ordered by `occurred_at_utc DESC`, then `sku ASC`, then `movement_type ASC`).

#### Supplier purchase orders

All four operations require `inventory:modify`, including the list. Anonymous callers receive `401`. Authenticated callers missing this permission receive `403`.

| Method and path | Request | Success |
| --- | --- | --- |
| `GET /api/inventory/purchase-orders` | `?page=1&pageSize=25` | `200` `PagedList`, newest first. Each row contains `id`, `productId`, `sku`, `productName`, `supplier`, `orderedQuantity`, `receivedQuantity`, `status`, `createdAtUtc` and `updatedAtUtc`. |
| `POST /api/inventory/purchase-orders` | `{ productId, supplier, quantity }` | `201` with `{ purchaseOrderId }`. Orders one active inventory SKU. The order starts `Open` with zero units received. |
| `POST /api/inventory/purchase-orders/{id}/receive` | `{ quantity, receiptReference }` | `204`. A receipt changes the order to `PartiallyReceived` or, when the full quantity arrives, `Received`. |
| `POST /api/inventory/purchase-orders/{id}/cancel` | No body | `204`. Closes the outstanding balance of an `Open` or `PartiallyReceived` order. Earlier receipts and stock movements remain in place. Repeating the cancellation returns `204`. |

Order and receipt quantities must be whole numbers between 1 and 1,000,000. Supplier names and delivery references are trimmed and must have 1–120 and 1–100 characters respectively. Invalid input returns `400`. A missing stock item or purchase order returns `404`.

A receipt locks the purchase order before checking its delivery reference. A matching prior reference and quantity returns `204`, even after closure. Reusing that reference with a different quantity returns `409`. A new receipt locks the stock item and commits the receipt, purchase order update, on-hand increment and one positive `Restock` movement together. The movement carries the trimmed delivery reference.

The following conflicts return `409` with these titles: ordering or receiving a discontinued SKU (`Inventory.ProductDiscontinued`), receiving more than the outstanding balance (`Inventory.OverReceipt`), receiving on a closed order or cancelling a fully received order (`Inventory.PurchaseOrderClosed`), reusing a delivery reference with a different quantity (`Inventory.ReceiptConflict`), or exceeding stock capacity (`Inventory.StockCapacityExceeded`). A missing purchase order is `404` `Inventory.PurchaseOrderNotFound`. Only `Open` and `PartiallyReceived` orders contribute `orderedQuantity - receivedQuantity` to the on-order balance.

Phase 8 of `ModularMonolith.ConformanceTests` sends duplicate receipts concurrently, races two deliveries against the final units, and checks the resulting stock movements. It also verifies cancellation after partial delivery, missing identifiers, and buyer access restrictions.

### 5.6 Orders (5 Endpoints)
1. `POST /api/orders` (`orders:create`) -> `{ recipientName?, shippingStreet, shippingCity, shippingCountry, shippingPostalCode, items: [{ productId, quantity }] }` ->
   - Consolidates duplicate `productId` lines by summing quantities.
   - Calls `CatalogPublicApi.GetActiveProductsByIds(productIds)` synchronously (400 `Orders.ProductUnavailable` if any missing/not `Active`; 400 `Orders.MixedCurrencies` if >1 currency).
   - Resolves customer from `orders.customers` by `customerId` (or creates fallback customer from JWT `email` + `recipientName`). Note: if `orders.customers` exists, `order.customerName` is `customer.firstName + " " + customer.lastName` trimmed, while `recipientName` (fallback to `order.customerName`) is passed on `OrderPlacedDomainEvent` -> `Inventory` -> `Shipments.recipientName`!
   - Order number format: `ORD-YYYYMMDD-<LAST_12_HEX_UPPERCASE_OF_UUIDV7>` (the random tail, not the timestamp prefix).
   - Optional `Idempotency-Key` header (at most 100 characters, else `400` with `IdempotencyKey.MaxLength`): a retry with the same key by the same customer returns `201` with the first order's id and places nothing new, including when the retries race (unique `(customer_id, idempotency_key)` index).
   - Saves `Order` in `"PendingStock"` + `OrderPlacedDomainEvent` in `orders.outbox_messages`.
   - Returns `201 Created` `{ "orderId": "..." }`.
2. `GET /api/orders` (`orders:read`) -> `?mineOnly=&status=&page=1&pageSize=25` -> `200 OK` `PagedList<OrderResponse>`. If `mineOnly == true` OR caller lacks `orders:manage`, filter `WHERE customer_id = callerId`.
Detail, overview and cancellation use the same customer scope as the order list. Foreign order IDs return 404. Managers with `orders:manage` may access all orders.

3. `GET /api/orders/{id}` (`orders:read`) -> `200 OK` `OrderResponse` or `404`.
4. `GET /api/orders/overview` (`orders:read`) -> `200 OK` `{ totalOrders, pendingStockCount, confirmedCount, shippedCount, deliveredCount, rejectedOrCancelledCount, confirmedRevenue }` (`confirmedRevenue` sums `total_amount` where `status IN ('Confirmed', 'Shipped', 'Delivered')`).
5. `POST /api/orders/{id}/cancel` (`orders:create`) -> optional `{ reason? }` -> `204 No Content` (`404`, `409` if status not `PendingStock` or `Confirmed`, `409` `Orders.FulfilmentStarted` once the warehouse has started picking, packing or dispatching the shipment). Transitions to `"Cancelled"` and raises `OrderCancelledDomainEvent`.

### 5.7 Shipments (6 Endpoints)

Shipment detail and listing use the purchaser ID propagated from the order. Staff with `shipments:manage` can access all records, including historical shipments without a known purchaser. Other callers receive 404 for foreign shipment IDs.

1. `GET /api/shipments` (`shipments:read`) -> `?status=&page=1&pageSize=25` -> `200 OK` `PagedList<ShipmentResponse>` (ordered by `created_at_utc DESC`).
2. `GET /api/shipments/{id}` (`shipments:read`) -> `200 OK` `ShipmentResponse` or `404`.
3. `POST /api/shipments/{id}/start-picking` (`shipments:manage`) -> `Pending -> Picking` -> `204 No Content` (`404`, `409`).
4. `POST /api/shipments/{id}/pack` (`shipments:manage`) -> `Pending|Picking -> Packed` -> `204 No Content` (`404`, `409`).
5. `POST /api/shipments/{id}/dispatch` (`shipments:manage`) -> `{ carrier, trackingCode? }` -> `Pending|Picking|Packed -> Dispatched` -> `204 No Content` (`400` empty carrier, `404`, `409`). Auto-generates `"TRK-" + last12HexUpper(id)` if `trackingCode` null/blank, else `trackingCode.trim().toUpperCase()`. Raises `ShipmentDispatchedDomainEvent`.
6. `POST /api/shipments/{id}/deliver` (`shipments:manage`) -> `Dispatched -> Delivered` -> `204 No Content` (`404`, `409`). Raises `ShipmentDeliveredDomainEvent`.

---

## 6. Active EventBus Subscriptions & Contention Rules

1. `orders.user-registered` (`topic: user-registered`, `eventTypeName: UserRegisteredIntegrationEvent`) -> Upsert `orders.customers` with the event's `occurredOnUtc` as `profile_updated_at_utc`: `INSERT ... ON CONFLICT (id) DO UPDATE SET email, first_name, last_name, profile_updated_at_utc WHERE c.profile_updated_at_utc IS NULL OR c.profile_updated_at_utc <= EXCLUDED.profile_updated_at_utc`. The newest profile wins whichever Users event is handled first; the fallback row order placement inserts (`ON CONFLICT DO NOTHING`, `profile_updated_at_utc` NULL) is always replaced.
2. `orders.user-profile-updated` (`topic: user-profile-updated`, `eventTypeName: UserProfileUpdatedIntegrationEvent`) -> The same upsert with this event's `email`, names and `occurredOnUtc`, so it creates the customer when it is handled before `user-registered`.
3. `inventory.product-published` (`topic: product-published`, `eventTypeName: ProductPublishedIntegrationEvent`) -> In one transaction under the per-product advisory lock (`pg_advisory_xact_lock(hashtextextended(<productId>::text, 0))`): idempotently insert `inventory.stock_items` (empty, or the demo opening stock when seeding) + `InitialStock` movement when the opening quantity is positive. When `inventory.discontinued_products` holds the product (its discontinued event was handled first), the item is inserted with `is_discontinued = true`.
4. `inventory.product-discontinued` (`topic: product-discontinued`, `eventTypeName: ProductDiscontinuedIntegrationEvent`) -> In one transaction under the same per-product advisory lock: insert the tombstone into `inventory.discontinued_products` (`ON CONFLICT DO NOTHING`), then set `is_discontinued = true` on `inventory.stock_items` if the item exists.
5. `inventory.order-placed` (`topic: order-placed`, `eventTypeName: OrderPlacedIntegrationEvent`) ->
   - Sort distinct `productIds` ASC and lock rows inside transaction:
     `SELECT *, xmin FROM inventory.stock_items WHERE product_id = ANY($1) ORDER BY product_id FOR UPDATE`
   - All-or-nothing check: if ANY SKU missing or `quantity_on_hand - quantity_reserved < qty`, do NOT mutate `stock_items`; insert `stock_reservations` (`status = 'Rejected'`, `rejection_reason = ...`) and emit `OrderStockRejectedIntegrationEvent` via Outbox.
   - Otherwise increment `quantity_reserved += qty`, insert `Reserved` movement (`-qty`), insert `stock_reservations` (`status = 'Reserved'`) + lines, and emit `OrderStockReservedIntegrationEvent` (plus `LowStockDetectedIntegrationEvent` if `available <= reorder_threshold && !is_discontinued`) via Outbox!
6. `orders.order-stock-reserved` (`topic: order-stock-reserved`, `eventTypeName: OrderStockReservedIntegrationEvent`) -> Transition `Order` `PendingStock -> Confirmed`.
7. `shipments.order-stock-reserved` (`topic: order-stock-reserved`, `eventTypeName: OrderStockReservedIntegrationEvent`) -> Idempotently create `Pending` shipment (`SHP-YYYYMMDD-<LAST_12_HEX>`) + items.
8. `orders.order-stock-rejected` (`topic: order-stock-rejected`, `eventTypeName: OrderStockRejectedIntegrationEvent`) -> Compensate `Order` `PendingStock -> StockRejected` with `rejectionReason`.
9. `inventory.order-cancelled` (`topic: order-cancelled`, `eventTypeName: OrderCancelledIntegrationEvent`) -> Under the per-order advisory lock shared with reserve and dispatch: if reservation `Reserved`, lock `stock_items` `FOR UPDATE`, mark reservation `Released`, decrement `quantity_reserved`, insert `Released` movement (`+released`).
10. `shipments.order-cancelled` (`topic: order-cancelled`, `eventTypeName: OrderCancelledIntegrationEvent`) -> If shipment exists in `Pending|Picking|Packed`, mark `Cancelled` (if already `Dispatched|Delivered`, succeed as no-op without throwing!).
11. `inventory.shipment-dispatched` (`topic: shipment-dispatched`, `eventTypeName: ShipmentDispatchedIntegrationEvent`) -> Under the same per-order advisory lock: if reservation `Reserved`, lock `stock_items` `FOR UPDATE`, mark reservation `Committed`, decrement BOTH `quantity_reserved` AND `quantity_on_hand`, insert `Dispatched` movement (`-committed`). If the reservation was already `Released` (a cancellation raced the dispatch), the goods still left: mark it `Committed` and take the units from `quantity_on_hand` only, never from what other orders hold reserved.
12. `orders.shipment-dispatched` (`topic: shipment-dispatched`, `eventTypeName: ShipmentDispatchedIntegrationEvent`) -> Mark `Order` `Shipped` with `carrier` & `trackingCode`. A `Cancelled` or `StockRejected` order ignores it. An order that is already `Delivered` (the delivered event was handled first) stays `Delivered` and only takes `carrier` & `trackingCode` if it has none.
13. `orders.shipment-delivered` (`topic: shipment-delivered`, `eventTypeName: ShipmentDeliveredIntegrationEvent`) -> Mark `Order` `Delivered` from `PendingStock`, `Confirmed` or `Shipped` (a delivered shipment implies reserved stock, so the stock-reserved and dispatched events may still be on their way); any other status ignores it.
14. `orders.shipment-fulfilment-started` (`topic: shipment-fulfilment-started`, `eventTypeName: ShipmentFulfilmentStartedIntegrationEvent`) -> Lock the order row (`FOR UPDATE`) and set `fulfilment_started_at_utc` when it is unset and the order is `PendingStock` or `Confirmed` (picking can start before Orders has handled `order-stock-reserved`); from then on cancellation returns `409` `Orders.FulfilmentStarted`. Shipments raises it once, when a shipment first leaves `Pending` (start-picking, pack or dispatch).
*(Total: 14 active subscriptions across 10 subscribed topics, plus 2 unsubscribed topics `product-price-updated` & `low-stock-detected` = 12 total topics.)*
