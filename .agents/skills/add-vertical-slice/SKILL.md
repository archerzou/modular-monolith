---
name: add-vertical-slice
description: >-
  Implements a complete feature vertical slice (DDD aggregate behavior, a raw SQL command
  handler with FluentValidation, a Dapper query scoped to the module schema, and a Minimal API
  endpoint) in one Features file. Use this skill when adding or modifying business features,
  commands, queries, or HTTP endpoints inside an existing module.
---

# Implement a Feature Vertical Slice

Read [slice-templates.md](./references/slice-templates.md) for C# templates that satisfy `SonarAnalyzer.CSharp` and `ModularMonolith.ArchitectureTests`, and read [polyglot-adapters.md](../polyglot-adapters.md) when implementing the slice in `runtimes/{rust,go,typescript,python,java}/`.

All modules live in the `ModularMonolith.Api` project under `src/Api/Modules/`; a module is the folder `src/Api/Modules/<Module>/` with `Contracts/`, `Domain/`, `Features/`, `Database/`, and `<Module>Module.cs`.

## Steps

1. **Domain (`src/Api/Modules/<Module>/Domain/<Aggregate>/`)**:
   - Keep entities `public sealed class <Aggregate> : Entity` with a `private` parameterless constructor.
   - Add behavior methods returning `Result` or `Result<T>` with typed static errors on `<Aggregate>Errors` (`Error.Problem`, `Error.NotFound`, `Error.Conflict`).
   - Record facts for downstream workflows via `Raise(new <Fact>DomainEvent(...))` (`public sealed record *DomainEvent : DomainEvent`).

2. **Use case file (`src/Api/Modules/<Module>/Features/<Area>/<UseCase>.cs`)**: one file per use case, in this order:
   - `public sealed record <UseCase>Command(...)` or `Get<Resource>Query(...)` plus any response records. Plain records, no marker interfaces.
   - `internal sealed class <UseCase>CommandHandler(...)` / `Get<Resource>QueryHandler(...)` with `public async Task<Result>` / `Task<Result<T>> Handle(...)`. Commands take the module's `<Module>Db` class (hand-written SQL on the scoped `DbSession`), run inside `db.Session.InTransactionAsync(...)`, load aggregates with `SELECT ... FOR UPDATE`, and write explicit `INSERT`/`UPDATE` statements; `<Module>Db` hands raised domain events to `ModuleOutbox<TDbContext>`. EF Core is never used at runtime. Queries take `NpgsqlDataSource` and run Dapper SQL prefixed with `<module_schema>.<table>`; **never** omit the schema prefix, reference `public.`, or another module's schema. Use `TimeProvider` for the current time.
   - `internal sealed class <UseCase>CommandValidator : AbstractValidator<<UseCase>Command>` when input needs validation. Inject `IValidator<<UseCase>Command>` into the handler and call `ValidateToErrorAsync` first (see template).
   - `internal static class <UseCase>Endpoint` with `public static void MapEndpoint(IEndpointRouteBuilder app)`. Inject the handler class itself into the route delegate, apply `.RequirePermission(Permissions.<Code>)` (or `.AllowAnonymous()`) and `.WithTags(Tags.<Module>)`, and map results with `result.Match(Results.Ok, ApiResults.Problem)` or `Results.NoContent`.
   - Any `<Fact>DomainEventHandler : DomainEventHandler<T>` or inbound `<Fact>IntegrationEventHandler : IntegrationEventHandler<T>` that belongs to this use case.

3. **Register it in `<Module>Module.cs`** (everything is explicit, no assembly scanning):
   - `services.AddScoped<<UseCase>CommandHandler>();`
   - `services.AddSingleton<IValidator<<UseCase>Command>, <UseCase>CommandValidator>();`
   - `services.AddScoped<IDomainEventHandler<<Fact>DomainEvent>, <Fact>DomainEventHandler>();`
   - `<UseCase>Endpoint.MapEndpoint(app);` inside `Map<Module>Endpoints`.

4. **Database (`src/Api/Modules/<Module>/Database/`)**: if entities or properties changed, update `IEntityTypeConfiguration<T>` (`snake_case` is automatic; configure string `HasMaxLength`, `decimal` `HasPrecision(18, 2)`, enums `.HasConversion<string>()`, ), add a `DbSet` on the `DbContext` if needed (it only describes the schema), and run `../database-migrations/SKILL.md`. Put the load/insert/update SQL and reusable lock SQL (`FOR UPDATE`, advisory locks) on the module's `<Module>Db` class. Dapper maps `snake_case` columns onto private setters and non-public constructors, so aggregates need no persistence-only members beyond an `internal` method to restore child collections.

## Validation

1. Run `dotnet build ModularMonolith.slnx --no-restore` (must finish with **0 warnings**).
2. Run `dotnet test tests/ModularMonolith.ArchitectureTests/ModularMonolith.ArchitectureTests.csproj --no-build` to confirm module boundaries, handler/endpoint visibility, naming, and SQL schema rules.
3. Add a unit test in `tests/ModularMonolith.UnitTests` (domain rules) or an HTTP integration test in `tests/ModularMonolith.IntegrationTests`.
