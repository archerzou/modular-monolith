# Polyglot Runtimes (`runtimes/*`) — Universal Architectural Rules

Every runtime under `runtimes/<language>/` implements the **exact same Modular Monolith** ("Invariant Core + Thin Language Harness"):

1. **Identical 5 Modules with the Same Four Folders**:
   - Modules: `users`, `catalog`, `inventory`, `orders`, `shipments` (+ `common` shared kernel + `api` composition root).
   - Inside every module: `contracts` (integration events, plus the read-only public API on `catalog`), `domain`, `features` (one file per use case holding its command/query, handler, validation, endpoint and event handlers), `database` (concrete repositories, the module database/transaction wrapper, migrations and SQL), plus a module root that wires the module (`mod.rs`, `module.go`, `index.ts`, `__init__.py`, `<M>Module`).
   - No interface per service: handlers, repositories and the module database are concrete classes/structs. Abstractions exist only for contracts, shared kernel seams and middleware.
   - **Never** import another module's `domain`, `features`, `database` or root. Cross-module dependencies go through the producer's `contracts` only, and the host (`api`) uses only a module's root and `contracts`.
2. **Identical PostgreSQL 18 Schema-per-Module Isolation**:
   - Schemas: `users`, `catalog`, `inventory`, `orders`, `shipments` — **zero tables in `public`** (verified statically and at startup).
   - Every SQL `FROM`, `JOIN`, `INTO`, and `UPDATE` statement in a module MUST explicitly qualify `<module_schema>.<table>` and NEVER reference another module's schema.
   - Contended stock reservations use `SELECT *, xmin FROM inventory.stock_items WHERE product_id = ANY(...) ORDER BY product_id FOR UPDATE`.
3. **Identical Topic-Routed Bounded-Channel Pub/Sub + Outbox/Inbox**:
   - Domain events commit atomically to `<schema>.outbox_messages` (carrying W3C `trace_parent`), pulse an instant per-module wakeup channel, are claimed by the module's outbox workers (`Outbox__Workers`, default `4`) with `FOR UPDATE SKIP LOCKED` (retry with backoff, parked after `Outbox__MaxAttempts`), route in `O(1)` to per-subscriber bounded queues (`tokio::sync::mpsc`, Go `chan`, Node `BoundedAsyncChannel`, Python `asyncio.Queue`, Java `LinkedBlockingQueue`) or, with `EventBus__Transport=RabbitMq`, to one durable RabbitMQ queue per subscription, and execute exactly once per subscription, up to `EventBus__ConsumerConcurrency` deliveries at a time (default `4`) and not in the order they were raised, through a claim-first `INSERT ... ON CONFLICT DO NOTHING` into `<schema>.inbox_message_consumers`.
4. **Identical Wire Contract, Auth, OpenTelemetry & Guardrail Suite**:
   - Exposes the exact 42 HTTP endpoints on `:8080` (routed behind Traefik v3 on host `:5000`), RFC 7231/9457 `ProblemDetails`, `Argon2id` passwords + `HS512` JWT / OIDC RBAC, rate-limited register and login, standard OTLP (`:4317`/`:4318`) telemetry for Grafana `otel-lgtm` (`:3001`), and ships automated module-isolation, layer-purity, and SQL schema-per-module architecture tests plus a zero-warning compiler/linter gate.
