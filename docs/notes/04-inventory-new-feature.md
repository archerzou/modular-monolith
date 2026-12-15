# 04 — Adding a Feature to Inventory (the repo's method)

The repo gives you a method for features: the **vertical slice**, described in `.agents/skills/add-vertical-slice/SKILL.md`
with templates in `.agents/skills/add-vertical-slice/references/slice-templates.md`, plus the rules in
`src/Api/Modules/AGENTS.md`. These notes turn that method into a checklist and then walk through a real example.

## 1. Which skill to use

| Your feature needs... | Skill(s) to follow |
| --------------------- | ------------------ |
| A new command, query or endpoint inside Inventory | `add-vertical-slice` |
| New tables or columns in the `inventory` schema | `add-vertical-slice` + `database-migrations` |
| To react to another module's event, or publish a new event | `cross-module-messaging` |
| A screen or button in the UI | `frontend-feature` |
| A whole new bounded context (e.g. `Billing`, `Suppliers`) | `scaffold-module` (`./scripts/new-module.ps1 -ModuleName Billing`) |
| Final checks | `verify-architecture` |

## 2. The checklist (in this order)

```
[ ] 0. Work in a branch/worktree (AGENTS.md: git worktree add -b feat/<name> .worktrees/<name> origin/main)
[ ] 1. Domain      Modules/Inventory/Domain/<Aggregate>/   behaviour method returning Result/Result<T>, typed errors, Raise(...) events
[ ] 2. Database    Modules/Inventory/Database/             SQL on InventoryDb; EF configuration + migration only if the schema changes
[ ] 3. Use case    Modules/Inventory/Features/<Area>/<UseCase>.cs  (one file, in this order):
                     public sealed record <UseCase>Command / Get<X>Query  (+ response records)
                     internal sealed class <UseCase>CommandHandler        (Handle → Result)
                     internal sealed class <UseCase>CommandValidator      (FluentValidation)
                     internal static class <UseCase>Endpoint              (MapEndpoint, RequirePermission, WithTags)
                     any *DomainEventHandler / *IntegrationEventHandler that belong to it
[ ] 4. Register    InventoryModule.cs: AddScoped handler, AddSingleton validator, domain event handlers, subscriptions, MapEndpoint
[ ] 5. Tests       UnitTests/Domain/InventoryDomainTests.cs  +  IntegrationTests/<Feature>Tests.cs
[ ] 6. UI          src/Web/src/api.ts + Inventory.tsx, gated with can('inventory:modify')
[ ] 7. Verify      ./scripts/verify.ps1 -Fast -SkipWeb  →  ./scripts/verify.ps1   (0 warnings, all guardrails green)
```

### Rules that the build will enforce

- Handlers and validators are `internal sealed`. Endpoints are `internal static` with `MapEndpoint(IEndpointRouteBuilder app)`.
- Entities are `public sealed`, with a `private` parameterless constructor and `private set` properties.
- `Domain` must not reference EF Core, Dapper, Npgsql, FluentValidation or ASP.NET Core.
- **Every SQL table name is qualified with `inventory.`**. Never `public.`, never `orders.` etc. (`SchemaPerModuleTests`).
- Use another module only through its `Contracts` namespace.
- Use `TimeProvider` for "now", never `DateTime.UtcNow`.
- Zero compiler or Sonar warnings (`TreatWarningsAsErrors`).

---

## 3. Worked example: `SetReorderThreshold`

This is the example the repo itself suggests in `docs/software-factory-guide.md`:

> *"Add a `SetWarehouseReorderThreshold` command and `PUT /api/inventory/stock/{productId}/threshold` endpoint in the Inventory module,
> expose it in the Inventory tab of `src/Web`, and verify all quality gates."*

**Why it is worth adding:** today the threshold can only be changed through `AdjustStock` (`PUT .../adjust` with
`quantityDelta: 0`). That writes an `Adjustment` row with delta 0 into the stock ledger and requires a "reason". A dedicated command
expresses the intent and keeps the ledger clean. It needs **no schema change** (`reorder_threshold` already exists), so it is a
good first slice.

### Step 1 — Domain: `Domain/Stock/StockItem.cs` and `InventoryErrors.cs`

```csharp
// InventoryErrors.cs
public static readonly Error InvalidReorderThreshold =
    Error.Problem("Inventory.InvalidReorderThreshold", "Reorder threshold must be zero or positive.");

public static readonly Error DiscontinuedThresholdForbidden =
    Error.Problem("Inventory.DiscontinuedProduct", "Cannot change the reorder threshold of a discontinued product.");
```

```csharp
// StockItem.cs: next to Adjust(...)
public Result SetReorderThreshold(int reorderThreshold, DateTime utcNow)
{
    if (reorderThreshold < 0)
    {
        return InventoryErrors.InvalidReorderThreshold;
    }

    if (IsDiscontinued)
    {
        return InventoryErrors.DiscontinuedThresholdForbidden;
    }

    if (ReorderThreshold == reorderThreshold)
    {
        return Result.Success();          // idempotent: same value, nothing to do
    }

    ReorderThreshold = reorderThreshold;
    UpdatedAtUtc = utcNow;
    CheckLowStockThreshold();             // raising the threshold may make the item "low stock" now
    return Result.Success();
}
```

Notes:

- `Error` converts implicitly to a failed `Result`, so `return InventoryErrors.X;` works.
- `CheckLowStockThreshold()` raises `LowStockDetectedDomainEvent`. It is published for free through the outbox, because
  `InventoryDb.SaveStockAsync` calls `outbox.AddAsync(...)`. The existing `LowStockDetectedDomainEventHandler` turns it into
  `LowStockDetectedIntegrationEvent`.

### Step 2 — Database: nothing new

`InventoryDb.GetStockItemForUpdateAsync(productId)` (row lock) and `InventoryDb.SaveStockAsync(items, movements)` (writes
`reorder_threshold`, `updated_at_utc` and the outbox) already exist. Pass an empty movement list.

### Step 3 — Use case file: `Features/Stock/SetReorderThreshold.cs`

```csharp
using FluentValidation;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using ModularMonolith.Common;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.Web;
using ModularMonolith.Modules.Inventory.Database;
using ModularMonolith.Modules.Inventory.Domain.Stock;

namespace ModularMonolith.Modules.Inventory.Features.Stock;

public sealed record SetReorderThresholdCommand(Guid ProductId, int ReorderThreshold);

internal sealed class SetReorderThresholdCommandHandler(
    TimeProvider timeProvider,
    IValidator<SetReorderThresholdCommand> validator,
    InventoryDb db)
{
    public async Task<Result> Handle(SetReorderThresholdCommand command, CancellationToken cancellationToken = default)
    {
        if (await validator.ValidateToErrorAsync(command, cancellationToken) is Error validationError)
        {
            return validationError;
        }

        return await db.Session.InTransactionAsync(
            async () =>
            {
                StockItem? item = await db.GetStockItemForUpdateAsync(command.ProductId, cancellationToken);
                if (item is null)
                {
                    return InventoryErrors.StockItemNotFound(command.ProductId);
                }

                Result result = item.SetReorderThreshold(command.ReorderThreshold, timeProvider.GetUtcNow().UtcDateTime);
                if (result.IsSuccess)
                {
                    await db.SaveStockAsync([item], [], cancellationToken);
                }

                return result;
            },
            cancellationToken);
    }
}

internal sealed class SetReorderThresholdCommandValidator : AbstractValidator<SetReorderThresholdCommand>
{
    public SetReorderThresholdCommandValidator()
    {
        RuleFor(c => c.ProductId).NotEmpty();
        RuleFor(c => c.ReorderThreshold).InclusiveBetween(0, 1_000_000);
    }
}

internal static class SetReorderThresholdEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapPut("api/inventory/stock/{productId:guid}/threshold", async (
            Guid productId,
            Request request,
            SetReorderThresholdCommandHandler handler,
            CancellationToken cancellationToken) =>
        {
            Result result = await handler.Handle(
                new SetReorderThresholdCommand(productId, request.ReorderThreshold), cancellationToken);
            return result.Match(Results.NoContent, ApiResults.Problem);
        })
        .RequirePermission(Permissions.ModifyInventory)
        .WithTags(Tags.Inventory);
    }

    internal sealed record Request(int ReorderThreshold);
}
```

This mirrors `AdjustStock.cs` line for line: validate, then transaction, then lock, then domain call, then save.
`DbSession.InTransactionAsync(Func<Task<Result>>)` **commits only when the returned `Result` is a success** and rolls back
otherwise, so a domain failure never leaves half-written rows. The route lives
under `/api/inventory/`, so the existing Traefik `inventory-router` handles it with no gateway change.

### Step 4 — Register in `InventoryModule.cs`

```csharp
// AddInventoryModule (keep the alphabetical order)
services.AddScoped<SetReorderThresholdCommandHandler>();
services.AddSingleton<IValidator<SetReorderThresholdCommand>, SetReorderThresholdCommandValidator>();

// MapInventoryEndpoints
SetReorderThresholdEndpoint.MapEndpoint(app);
```

### Step 5 — Tests

Unit test (`tests/ModularMonolith.UnitTests/Domain/InventoryDomainTests.cs` style):

```csharp
[Fact]
public void SetReorderThreshold_RejectsNegative_AndRaisesLowStockWhenCrossed()
{
    (StockItem item, _) = StockItem.Provision(Guid.NewGuid(), "sku-t", "Threshold", 10, 2, Now);

    Assert.Equal(InventoryErrors.InvalidReorderThreshold, item.SetReorderThreshold(-1, Now).Error);

    item.ClearDomainEvents();
    Assert.True(item.SetReorderThreshold(10, Now).IsSuccess);   // available 10 <= threshold 10 → low stock
    Assert.Equal(10, item.ReorderThreshold);
    Assert.Single(item.DomainEvents.OfType<LowStockDetectedDomainEvent>());
}
```

Integration test (`tests/ModularMonolith.IntegrationTests/`, copy the setup from `PurchaseOrderTests.cs`):

```csharp
[Fact]
public async Task SetReorderThreshold_UpdatesStock_AndRequiresModifyPermission()
{
    await factory.WaitForAsyncProcessingAsync();
    using HttpClient warehouse = await factory.CreateAuthenticatedClientAsync("warehouse@example.com", "Demo!Warehouse123");
    using HttpClient buyer = await factory.CreateAuthenticatedClientAsync("buyer@example.com", "Demo!Buyer123");
    StockItemResponse stock = (await warehouse.GetFromJsonAsync<PagedList<StockItemResponse>>("/api/inventory/stock?pageSize=100"))!
        .Items.First(s => !s.IsDiscontinued);
    string url = $"/api/inventory/stock/{stock.ProductId}/threshold";

    Assert.Equal(HttpStatusCode.Forbidden, (await buyer.PutAsJsonAsync(url, new { reorderThreshold = 5 })).StatusCode);
    Assert.Equal(HttpStatusCode.BadRequest, (await warehouse.PutAsJsonAsync(url, new { reorderThreshold = -1 })).StatusCode);
    Assert.Equal(HttpStatusCode.NoContent, (await warehouse.PutAsJsonAsync(url, new { reorderThreshold = 7 })).StatusCode);

    StockItemResponse updated = (await warehouse.GetFromJsonAsync<StockItemResponse>($"/api/inventory/stock/{stock.ProductId}"))!;
    Assert.Equal(7, updated.ReorderThreshold);
    await factory.WaitForAsyncProcessingAsync();   // also asserts the outbox drained and no dead letters
}
```

### Step 6 — UI (`src/Web/src/`)

```ts
// api.ts, next to adjustStock
setReorderThreshold: (productId: string, reorderThreshold: number, token: string) =>
  request<void>(
    `/api/inventory/stock/${productId}/threshold`,
    { method: 'PUT', body: JSON.stringify({ reorderThreshold }) },
    token
  ),
```

In `Inventory.tsx`, add a small number input and a Save button on the stock detail, inside a `can('inventory:modify')` block (like
the existing adjust and restock forms). After a successful call, show a toast and refresh the stock item. Then run
`npm run build` (and `npm test`) in `src/Web`.

### Step 7 — Verify

```powershell
dotnet build ModularMonolith.slnx                     # must be 0 warnings
dotnet test tests/ModularMonolith.ArchitectureTests   # boundaries, naming, SQL schema scanner
./scripts/verify.ps1 -Fast -SkipWeb
./scripts/verify.ps1                                  # + Testcontainers integration tests + web build
docker compose up -d --build api web                  # try it in the UI
```

Try it by hand through the gateway. First get a token from `POST /api/users/login` (or copy it from the browser's dev tools):

```sh
curl -X POST http://localhost:5000/api/users/login -H "Content-Type: application/json" \
  -d '{"email":"warehouse@example.com","password":"Demo!Warehouse123"}'
```

```sh
curl -X PUT http://localhost:5000/api/inventory/stock/<productId>/threshold \
  -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"reorderThreshold": 7}'
```

---

## 4. When the feature needs a schema change

Follow `.agents/skills/database-migrations/SKILL.md`. The key differences from a normal EF project:

1. Change the entity and its `IEntityTypeConfiguration` (`snake_case` naming is automatic. Set `HasMaxLength`,
   `HasPrecision(18,2)`, store enums as strings with `.HasConversion<string>().HasMaxLength(30)`, add check constraints).
   Add a `DbSet` on `InventoryDbContext` for a new table.
2. **Delete** `src/Api/Modules/Inventory/Database/Migrations/*` and **regenerate the single `InitialCreate`**:
   ```sh
   dotnet ef migrations add InitialCreate \
     --project src/Api/ModularMonolith.Api.csproj --startup-project src/Api/ModularMonolith.Api.csproj \
     --context InventoryDbContext --output-dir Modules/Inventory/Database/Migrations \
     --namespace ModularMonolith.Modules.Inventory.Database.Migrations --no-build
   ```
3. Check that every `CreateTable` has `schema: "inventory"`.
4. Run `dotnet run scripts/SyncRuntimeSchemas.cs` so the Go, Rust, Python, Java and TypeScript schema files match.
5. Add the load/insert/update SQL to `InventoryDb`, with every table qualified as `inventory.<table>`. Write child rows with
   `INSERT ... SELECT unnest(@A), unnest(@B)`.
6. `docker compose down -v` and start again. The old volume is refused because its migration differs.

## 5. When the feature talks to other modules

Follow `.agents/skills/cross-module-messaging/SKILL.md`:

- **Publish**: aggregate `Raise(new XDomainEvent(...))` → `InventoryDb` writes it to the outbox → `XDomainEventHandler(IEventBus)` publishes
  `public sealed record XIntegrationEvent(...) : IntegrationEvent` from `Inventory/Contracts/`. Put enough snapshot data in it that
  consumers never need to call back.
- **Subscribe**: `internal sealed class YIntegrationEventHandler(<UseCase>CommandHandler handler) : IntegrationEventHandler<YIntegrationEvent>`
  that calls the handler and **throws `AppException` on failure** (so retries and dead letters work), then register
  `services.AddIdempotentIntegrationEventHandler<YIntegrationEvent, YIntegrationEventHandler, InventoryDbContext>("inventory.<kebab-topic>")`.
- **Assume events arrive out of order and more than once**: lock (advisory lock or `FOR UPDATE`), check state, and keep tombstones. Copy
  the pattern in `ReserveOrderStock.cs` and `ProvisionStockItem.cs` / `MarkStockDiscontinued.cs`.

## 6. Polyglot caveat

This repo keeps **six runtimes at feature parity**. A slice added only in `src/` exists only when `APP_RUNTIME=dotnet`. With another
runtime, the new UI button would get a 404. Options:

- **Learning / .NET only**: fine to add it only in .NET. The conformance suite only checks the shared contract, so it will not fail.
- **Contributing upstream**: implement the same slice in `runtimes/*` too (see `.agents/skills/polyglot-adapters.md`), and add a
  conformance test.
- **Your own product**: scaffold a single-language copy first (`npx create-modular-monolith@latest my-app --runtime dotnet`) and build there.
