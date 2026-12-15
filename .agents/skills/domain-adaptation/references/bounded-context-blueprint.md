# Bounded Context & Schema Decomposition Blueprint

Fill out this blueprint before scaffolding modules for a new domain:

## 1. Module & PostgreSQL Schema Matrix

| Module Name (PascalCase) | PostgreSQL Schema (`snake_case`) | Core Aggregate Roots | Contended Concurrency Invariant (`FOR UPDATE` / `xmin`) |
| :--- | :--- | :--- | :--- |
| `Users` (reusable) | `users` | `User`, `Role`, `Permission` | Unique `email` |
| `<ModuleA>` | `<module_a>` | `<Aggregate1>`, `<Aggregate2>` | `<e.g., Seat / Quota / Balance lock>` |
| `<ModuleB>` | `<module_b>` | `<Aggregate3>` | `<e.g., Idempotent state transition>` |

## 2. Cross-Module Communication Rules

- **Prefer Asynchronous Integration Events (`*.IntegrationEvents`)**:
  - Whenever Module B reacts to a committed business fact in Module A, publish `<Fact>IntegrationEvent` from Module A's Outbox over `ModularMonolith.Common.EventBus`.
  - If Module B can reject/fail downstream business validation, publish a compensating `<Fact>RejectedIntegrationEvent` so Module A transitions its aggregate cleanly (Saga pattern).
- **Restrict Synchronous Contracts (`*.PublicApi`)**:
  - Only create `<Module>.PublicApi` when a command handler in another module *must* validate or snapshot read-only data synchronously before accepting an HTTP request.
  - Never mutate state across modules via `PublicApi`—each HTTP command commits to **one** module's `DbContext` transaction.

## 3. Anti-Patterns to Reject Immediately

- Putting shared business entities in `Common.Domain`.
- Sharing a `DbContext` or PostgreSQL schema across two modules.
- Writing Dapper `JOIN`s across two schemas (`FROM orders.orders JOIN users.users`). Instead, subscribe to `UserRegisteredIntegrationEvent` and store a local `orders.customers` projection.
