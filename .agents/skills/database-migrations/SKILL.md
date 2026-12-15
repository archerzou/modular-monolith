---
name: database-migrations
description: >-
  Manages PostgreSQL schema-per-module persistence, EF Core entity configurations, snake_case
  naming, xmin concurrency tokens, FOR UPDATE row locks, and the single cumulative EF Core migration per module.
  Use this skill whenever adding or modifying database entities, columns, indexes, migrations,
  or Dapper SQL queries.
---

# PostgreSQL Schema-per-Module & Migrations

> **Polyglot Note**: Every runtime (`dotnet`, `rust`, `go`, `typescript`, `python`, `java`) shares the **exact same 5 PostgreSQL 18 schemas, `snake_case` tables, Outbox/Inbox DDL, and `SELECT *, xmin ... ORDER BY product_id FOR UPDATE` locking rules** (see [polyglot-adapters.md](../polyglot-adapters.md) and `docs/runtime-conformance-spec.md`).

## Mandatory Schema Rules

1. **Exclusive Schema Ownership**:
   - Every `<Module>DbContext` MUST call `modelBuilder.HasDefaultSchema(Schemas.<Module>);` and apply `OutboxMessageConfiguration`, `OutboxMessageConsumerConfiguration`, `InboxMessageConfiguration`, and `InboxMessageConsumerConfiguration`.
   - `AddModuleDatabase` automatically configures `__EFMigrationsHistory` inside `<module_schema>` and enables `.UseSnakeCaseNamingConvention()`.
   - **Zero tables are allowed in `public`** (verified statically by `SchemaPerModuleTests` and at runtime by `VerifyZeroPublicSchemaTablesAsync`).

2. **EF Core Mapping & Concurrency Conventions**:
   - Configure explicit lowercase `snake_case` table names (`builder.ToTable("stock_items")`), string max lengths, `decimal` `HasPrecision(18, 2)`, and enum `.HasConversion<string>().HasMaxLength(30)`.
   - Backing-field collections (`private readonly List<OrderItem> _items = [];`) require `builder.Navigation(o => o.Items).UsePropertyAccessMode(PropertyAccessMode.Field);`.
   - The EF model is the schema definition only: runtime reads and writes are hand-written SQL (Dapper on the shared `NpgsqlDataSource`, writes through the scoped `DbSession` and the module's `<Module>Db`).
   - Serialize writers with row locks inside the use case's transaction, not with `xmin` checks: `SELECT ... FROM <schema>.<table> WHERE id = @id FOR UPDATE`, and for several contended rows lock them in one sorted statement: `SELECT ... FROM inventory.stock_items WHERE product_id = ANY(@productIds) ORDER BY product_id FOR UPDATE`.
   - Write child rows in one statement with parallel arrays: `INSERT INTO <schema>.<table> (...) SELECT unnest(@Ids), unnest(@Names), ...` (multi-argument `FROM unnest(...)` would trip the SQL schema scanner).

3. **Dapper Read SQL Rules**:
   - Every `FROM`, `JOIN`, `INTO`, or `UPDATE` clause inside a module MUST explicitly prefix the owning schema (`FROM orders.orders o`).
   - Never query or join another module's schema.

## One Cumulative Migration per Module

This is a template, so every module ships exactly **one** EF Core migration, `InitialCreate`, that creates its whole schema. Develop the product by changing that migration, never by stacking new ones. `scripts/SyncRuntimeSchemas.cs` refuses a module with more than one migration, and the conformance suite requires each `<schema>."__EFMigrationsHistory"` to hold exactly that one row.

### Changing a module's schema

1. Change the entities and `IEntityTypeConfiguration`s, then build: `dotnet build ModularMonolith.slnx`.
2. Delete the module's migration files (`src/Api/Modules/<Module>/Database/Migrations/*`: the migration, its `.Designer.cs` and the model snapshot) and generate `InitialCreate` again:
   ```sh
   dotnet ef migrations add InitialCreate \
     --project src/Api/ModularMonolith.Api.csproj \
     --startup-project src/Api/ModularMonolith.Api.csproj \
     --context <Module>DbContext \
     --output-dir Modules/<Module>/Database/Migrations \
     --namespace ModularMonolith.Modules.<Module>.Database.Migrations \
     --no-build
   ```
3. Inspect the migration to confirm `schema: "<module_schema>"` is on every `CreateTable`, and that it only creates tables, indexes, extensions and seed rows (the sync script rejects anything else).
4. Regenerate the SQL every other runtime applies: `dotnet run scripts/SyncRuntimeSchemas.cs`. It writes
   `runtimes/go/internal/modules/<schema>/database/schema.sql`, `runtimes/rust/crates/modules/src/<schema>/database/schema.sql`,
   `runtimes/python/modular_monolith/modules/<schema>/database/schema.sql`, `runtimes/java/src/main/resources/db/<schema>.sql` and
   `runtimes/typescript/src/modules/<schema>/database/schema-sql.ts`. Never edit those files by hand; CI runs `dotnet run scripts/SyncRuntimeSchemas.cs -- --check`.
5. Recreate local databases (`docker compose down -v`). Each runtime applies its schema file in one transaction under the shared
   `pg_advisory_xact_lock(hashtextextended('modular-monolith:migrations', 0))` and refuses to start on a schema created by a different migration.

Once a product built from this template is in production, switch to ordinary additive migrations from then on.

## Validation

Run `dotnet test tests/ModularMonolith.ArchitectureTests/ModularMonolith.ArchitectureTests.csproj` and `dotnet test tests/ModularMonolith.IntegrationTests/ModularMonolith.IntegrationTests.csproj`.
