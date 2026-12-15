# Architecture & PostgreSQL Schema Ownership

## 1. Solution Structure

```text
ModularMonolith.slnx
├── src/
│   ├── Api/ModularMonolith.Api.csproj              # Composition root + all modules (Program.cs, Extensions/, Modules/, Dockerfile)
│   │   └── Modules/                      #   One folder + root namespace (ModularMonolith.Modules.<M>) per module:
│   │       ├── Users/                    #     Contracts/, Domain/, Features/, Database/, UsersModule.cs
│   │       ├── Catalog/                  #     Contracts/ also holds ICatalogPublicApi + ProductSnapshot
│   │       ├── Inventory/
│   │       ├── Orders/
│   │       └── Shipments/
│   ├── Common/ModularMonolith.Common/              # One project:
│   │   ├── Domain/                       #   Entity, IDomainEvent, Result<T>, Error, ValidationError
│   │   ├── EventBus/                     #   System.Threading.Channels topic pub/sub broker + IEventBus
│   │   ├── Outbox/ Inbox/                #   EF outbox/inbox, IDomainEventHandler<T>, idempotent consumers
│   │   ├── Auth/                         #   JWT (LocalJwt/OIDC), permission authorization
│   │   └── Web/                          #   ApiResults (RFC 9457 ProblemDetails), endpoint helpers
│   └── Web/                              # React 19 + TypeScript + Vite + TailwindCSS v4 Console
└── tests/
    ├── ModularMonolith.ArchitectureTests           # Namespace boundaries, DDD conventions, DbContext & SQL schema checks
    ├── ModularMonolith.UnitTests                   # Domain state machines & Channels Topic Pub/Sub isolation tests
    └── ModularMonolith.IntegrationTests            # Testcontainers PostgreSQL 18 sagas, readiness & race proofs
```

## 2. Dependency Direction Inside Every Module

```mermaid
flowchart LR
    Api["Program.cs + Extensions/ (host)"] --> Module["&lt;Module&gt;Module.cs"]
    Module --> Features["Features/"]
    Module --> Database["Database/"]
    Features --> Database
    Features --> Domain["Domain/"]
    Database --> Domain
    Features --> Contracts["Contracts/ (own + other modules)"]
```

- **`Domain`** has zero framework dependencies (only `ModularMonolith.Common.Domain`).
- **`Features`** holds one file per use case: the command/query record, its handler class, validator, Minimal API endpoint, and event handlers. Handlers use the module's `<Module>Db` (hand-written write SQL on the scoped `DbSession`) or `NpgsqlDataSource` + Dapper (reads) directly; there are no handler, repository, or unit-of-work interfaces.
- **`Database`** holds the `DbContext` (schema and migration only), EF configurations, migrations, and the `<Module>Db` write SQL with its lock helpers; it never depends on `Features`.
- **`Contracts`** is the only namespace another module may use. All of this is enforced by `ModularMonolith.ArchitectureTests` over namespaces, since every module compiles into the same assembly.

## 3. Four-Layer Schema-per-Module Enforcement

1. **EF Core Configuration**: Every `<Module>DbContext` calls `modelBuilder.HasDefaultSchema(Schemas.<Module>)` and places its `__EFMigrationsHistory`, `outbox_messages`, and `inbox_messages` tables inside `<module_schema>`.
2. **Offline Model Inspection (`SchemaPerModuleTests`)**: Instantiates every `DbContext` in `ModularMonolith.ArchitectureTests` and verifies every entity and column uses lowercase `snake_case` inside the module's exclusive schema (never `public`).
3. **Static SQL Literal Scanner (`SchemaPerModuleTests`)**: Parses every SQL string literal inside `src/Api/Modules/<Module>` and fails the build if any `FROM`, `JOIN`, or `INTO` clause omits the schema prefix or references a foreign schema.
4. **Runtime PostgreSQL Verification (`VerifyZeroPublicSchemaTablesAsync` + `ModularMonolith.IntegrationTests`)**: Queries `information_schema.tables` on startup and in Testcontainers tests to assert `public` contains zero base tables.
