# Module Implementation Rules (`src/Api/Modules/`)

All modules compile into the `ModularMonolith.Api` project, next to the host code (`Program.cs`, `Extensions/`). Each module is a folder with its own root namespace (`ModularMonolith.Modules.<Module>`), and the boundaries between modules, and between the host and the modules, are namespaces verified by `ModularMonolith.ArchitectureTests`. The host may only use a module's root (`<Module>Module`, `Permissions`, `Tags`) and `Contracts`.

```
src/Api/Modules/
  Orders/
    OrdersModule.cs        AddOrdersModule() + MapOrdersEndpoints() + DI registrations, all explicit
    Permissions.cs, Tags.cs
    Contracts/             the ONLY namespace other modules may use: *IntegrationEvent records, public API interfaces + DTOs
    Domain/<Aggregate>/    aggregates, value objects, *Errors, *DomainEvent records
    Features/<Area>/       one file per use case (command/query, handler, validator, endpoint, event handlers)
    Database/              <Module>DbContext, EF configurations, Schemas, Migrations/
```

## Boundary Rules

- **Other modules**: a module may reference another module only through `ModularMonolith.Modules.<Other>.Contracts`. Using another module's `Domain`, `Features`, `Database`, or root types fails `Module_ShouldOnlyUseOtherModules_ThroughTheirContracts`.
- **`Contracts/`**: immutable `sealed record *IntegrationEvent : IntegrationEvent` types, minimal synchronous read-only interfaces (for example `ICatalogPublicApi`), and their DTOs. No dependency on any module internals, EF Core, Npgsql, Dapper, or ASP.NET Core. Implementations live in `Features/`.
- **`Domain/`**: depends only on `ModularMonolith.Common.Domain`. Entities are `public sealed`, have a `private` parameterless constructor, mutate state through intention-revealing methods returning `Result` / `Result<T>`, expose collections as `IReadOnlyCollection<T>`, and raise `sealed record *DomainEvent : DomainEvent`.
- **`Database/`**: the module's `DbContext` (`modelBuilder.HasDefaultSchema(Schemas.<Module>)` + outbox/inbox configurations), EF configurations and migrations (schema only), and the `<Module>Db` write-side SQL including `FOR UPDATE` lock queries. It must not depend on `Features/` or HTTP.

## Use Cases (`Features/<Area>/<UseCase>.cs`)

One file per use case, in this order:

1. `public sealed record <UseCase>Command` / `<UseCase>Query` (plain records, no marker interfaces) and any response records.
2. `internal sealed class <UseCase>CommandHandler` / `<UseCase>QueryHandler` with a `Handle(...)` method returning `Result` / `Result<T>`. There is no handler interface: register the class with `services.AddScoped<...>()` in `<Module>Module` and inject it directly.
3. `internal sealed class <UseCase>CommandValidator : AbstractValidator<...>` when input needs validation. The handler takes `IValidator<TCommand>` and calls it first:
   ```csharp
   if (await validator.ValidateToErrorAsync(command, cancellationToken) is Error validationError)
   {
       return validationError;
   }
   ```
4. `internal static class <UseCase>Endpoint` with `public static void MapEndpoint(IEndpointRouteBuilder app)`. It injects the handler class, applies `.RequirePermission(...)` or `.AllowAnonymous()`, and converts failures with `result.Match(..., ApiResults.Problem)`. Add it to `Map<Module>Endpoints`.
5. `*DomainEventHandler : DomainEventHandler<T>` (registered as `IDomainEventHandler<T>`) and `*IntegrationEventHandler : IntegrationEventHandler<T>` that belong to this use case.

Handlers write through the module's concrete `<Module>Db` class: hand-written SQL on the scoped `DbSession` (one connection and transaction per request), `SELECT ... FOR UPDATE` loads, explicit `INSERT`/`UPDATE`, and domain events into the outbox via `ModuleOutbox<TDbContext>`. There are no repository or unit-of-work interfaces. Reads use `NpgsqlDataSource` + Dapper projections. The `DbContext` only owns the schema, the migration and the readiness check. Use .NET `TimeProvider` for time and `IMemoryCache` for caching.

## SQL & Messaging

- Every Dapper/raw SQL statement MUST qualify every table with the module's own schema (`SELECT ... FROM <module_schema>.<table>`). Cross-schema SQL or unqualified table names fail `SchemaPerModuleTests`.
- Subscribe inbound integration events exclusively via `services.AddIdempotentIntegrationEventHandler<TEvent, THandler, <Module>DbContext>("<consumer_schema>.<kebab-topic>")`.
- Each module's outbox runs `Outbox__Workers` workers (default `4`, capped at half the connection pool divided by the number of modules) and each subscription handles up to `EventBus__ConsumerConcurrency` deliveries at once (default `4`). So events are not handled in the order they were raised, not even inside one process: a handler must be correct when a later event of the same aggregate arrives first or at the same time. Take the aggregate's row lock (or the per-order advisory lock), guard on its state, and keep a tombstone for "cancelled before it existed", as `ReserveOrderStock` and `CreateShipmentForOrder` do.
- Two projections follow the same rule. Inventory: `MarkStockDiscontinued` (`product-discontinued`) and `ProvisionStockItem` (`product-published`) each run in one transaction that starts with the per-product advisory lock (`InventoryDb.LockProductAsync`); the first always records a tombstone in `inventory.discontinued_products`, and the second provisions the stock item already discontinued when the tombstone is there. Orders: `user-registered` and `user-profile-updated` both run `OrdersDb.UpsertCustomerProfileAsync`, one upsert that keeps the profile of the newest event by comparing the event's `OccurredOnUtc` with `orders.customers.profile_updated_at_utc`; `UserProfileUpdatedIntegrationEvent` carries the user's `Email` so it can create the row when it is handled first. The fallback row of an order placement has no timestamp, so any Users event replaces it.
