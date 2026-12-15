# Vertical Slice C# Templates

## 1. Domain Aggregate & Domain Event (`<Module>/Domain/<Aggregate>/`)

```csharp
using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Catalog.Domain.Products;

public sealed record ProductActivatedDomainEvent(Guid ProductId, string Sku) : DomainEvent;

public sealed class Product : Entity
{
    private Product()
    {
        Sku = string.Empty;
    }

    public Guid Id { get; private set; }
    public string Sku { get; private set; }
    public bool IsActive { get; private set; }

    public Result Activate()
    {
        if (IsActive)
        {
            return Result.Failure(Error.Conflict("Catalog.AlreadyActive", "Product is already active."));
        }

        IsActive = true;
        Raise(new ProductActivatedDomainEvent(Id, Sku));
        return Result.Success();
    }
}
```

## 2. Command Use Case: record, handler, validator, endpoint (`<Module>/Features/<Area>/<UseCase>.cs`)

```csharp
using FluentValidation;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using ModularMonolith.Common;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.Web;
using ModularMonolith.Modules.Catalog.Database;
using ModularMonolith.Modules.Catalog.Domain.Products;

namespace ModularMonolith.Modules.Catalog.Features.Products;

public sealed record ActivateProductCommand(Guid ProductId);

internal sealed class ActivateProductCommandHandler(
    CatalogDb db,
    IValidator<ActivateProductCommand> validator)
{
    public async Task<Result> Handle(ActivateProductCommand command, CancellationToken cancellationToken = default)
    {
        if (await validator.ValidateToErrorAsync(command, cancellationToken) is Error validationError)
        {
            return validationError;
        }

        // One transaction: load with FOR UPDATE, run the domain behavior, write back the row and its outbox events.
        return await db.Session.InTransactionAsync(
            async () =>
            {
                Product? product = await db.GetProductForUpdateAsync(command.ProductId, cancellationToken);
                if (product is null)
                {
                    return Result.Failure(Error.NotFound("Catalog.NotFound", $"Product '{command.ProductId}' not found."));
                }

                Result result = product.Activate();
                if (result.IsFailure)
                {
                    return result;
                }

                await db.UpdateProductAsync(product, cancellationToken);
                return Result.Success();
            },
            cancellationToken);
    }
}

internal sealed class ActivateProductCommandValidator : AbstractValidator<ActivateProductCommand>
{
    public ActivateProductCommandValidator()
    {
        RuleFor(x => x.ProductId).NotEmpty();
    }
}

internal static class ActivateProductEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapPost("api/catalog/products/{id:guid}/activate", async (
            Guid id,
            ActivateProductCommandHandler handler,
            CancellationToken cancellationToken) =>
        {
            Result result = await handler.Handle(new ActivateProductCommand(id), cancellationToken);
            return result.Match(Results.NoContent, ApiResults.Problem);
        })
        .RequirePermission(Permissions.ModifyCatalog)
        .WithTags(Tags.Catalog);
    }
}
```

## 3. Schema-Qualified Dapper Query (`<Module>/Features/<Area>/<QueryName>.cs`)

```csharp
using System.Data.Common;
using Dapper;
using Npgsql;
using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Catalog.Features.Products;

public sealed record ProductSummaryResponse(Guid Id, string Sku, bool IsActive);

public sealed record GetProductSummaryQuery(Guid ProductId);

internal sealed class GetProductSummaryQueryHandler(NpgsqlDataSource dataSource)
{
    public async Task<Result<ProductSummaryResponse>> Handle(
        GetProductSummaryQuery query,
        CancellationToken cancellationToken = default)
    {
        await using DbConnection connection = await dataSource.OpenConnectionAsync(cancellationToken);

        const string sql =
            """
            SELECT
                p.id AS Id,
                p.sku AS Sku,
                p.is_active AS IsActive
            FROM catalog.products p
            WHERE p.id = @ProductId
            """;

        ProductSummaryResponse? row = await connection.QuerySingleOrDefaultAsync<ProductSummaryResponse>(sql, query);
        return row is null
            ? Result.Failure<ProductSummaryResponse>(Error.NotFound("Catalog.NotFound", "Not found."))
            : row;
    }
}
```

## 4. Registration (`<Module>/<Module>Module.cs`)

```csharp
services.AddScoped<ActivateProductCommandHandler>();
services.AddScoped<GetProductSummaryQueryHandler>();
services.AddSingleton<IValidator<ActivateProductCommand>, ActivateProductCommandValidator>();

// inside MapCatalogEndpoints(this IEndpointRouteBuilder app)
ActivateProductEndpoint.MapEndpoint(app);
```
