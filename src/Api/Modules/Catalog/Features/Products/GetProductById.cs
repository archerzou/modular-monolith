using System.Data.Common;
using Dapper;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Npgsql;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.Web;
using ModularMonolith.Modules.Catalog.Domain.Products;

namespace ModularMonolith.Modules.Catalog.Features.Products;

public sealed record GetProductByIdQuery(Guid ProductId);

public sealed record ProductResponse(
    Guid Id,
    Guid CategoryId,
    string CategoryName,
    string Sku,
    string Name,
    string Description,
    decimal UnitPrice,
    string Currency,
    int WeightGrams,
    string Status,
    DateTime CreatedAtUtc,
    DateTime UpdatedAtUtc);

internal sealed class GetProductByIdQueryHandler(NpgsqlDataSource dataSource)
{
    public async Task<Result<ProductResponse>> Handle(
        GetProductByIdQuery query,
        CancellationToken cancellationToken = default)
    {
        await using DbConnection connection = await dataSource.OpenConnectionAsync(cancellationToken);

        const string sql =
            """
            SELECT
                p.id AS Id,
                p.category_id AS CategoryId,
                c.name AS CategoryName,
                p.sku AS Sku,
                p.name AS Name,
                p.description AS Description,
                p.unit_price AS UnitPrice,
                p.currency AS Currency,
                p.weight_grams AS WeightGrams,
                p.status AS Status,
                p.created_at_utc AS CreatedAtUtc,
                p.updated_at_utc AS UpdatedAtUtc
            FROM catalog.products p
            JOIN catalog.categories c ON c.id = p.category_id
            WHERE p.id = @ProductId
            """;

        ProductResponse? product = await connection.QuerySingleOrDefaultAsync<ProductResponse>(sql, query);
        return product is null
            ? Result.Failure<ProductResponse>(CatalogErrors.ProductNotFound(query.ProductId))
            : product;
    }
}

internal static class GetProductByIdEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapGet("api/catalog/products/{id:guid}", async (
            Guid id,
            GetProductByIdQueryHandler handler,
            CancellationToken cancellationToken) =>
        {
            Result<ProductResponse> result = await handler.Handle(new GetProductByIdQuery(id), cancellationToken);
            return result.Match(Results.Ok, ApiResults.Problem);
        })
        .AllowAnonymous()
        .WithTags(Tags.Catalog);
    }
}
