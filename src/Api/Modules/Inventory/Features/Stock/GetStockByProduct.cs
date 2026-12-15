using System.Data.Common;
using Dapper;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Npgsql;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.Web;
using ModularMonolith.Modules.Inventory.Domain.Stock;

namespace ModularMonolith.Modules.Inventory.Features.Stock;

public sealed record GetStockByProductQuery(Guid ProductId);

internal sealed class GetStockByProductQueryHandler(NpgsqlDataSource dataSource)
{
    public async Task<Result<StockItemResponse>> Handle(
        GetStockByProductQuery query,
        CancellationToken cancellationToken = default)
    {
        await using DbConnection connection = await dataSource.OpenConnectionAsync(cancellationToken);

        const string sql =
            """
            SELECT
                s.id AS Id,
                s.product_id AS ProductId,
                s.sku AS Sku,
                s.product_name AS ProductName,
                s.quantity_on_hand AS QuantityOnHand,
                s.quantity_reserved AS QuantityReserved,
                (s.quantity_on_hand - s.quantity_reserved) AS AvailableQuantity,
                s.reorder_threshold AS ReorderThreshold,
                ((s.quantity_on_hand - s.quantity_reserved) <= s.reorder_threshold AND NOT s.is_discontinued) AS IsLowStock,
                s.is_discontinued AS IsDiscontinued,
                s.updated_at_utc AS UpdatedAtUtc
            FROM inventory.stock_items s
            WHERE s.product_id = @ProductId
            """;

        StockItemResponse? item = await connection.QuerySingleOrDefaultAsync<StockItemResponse>(sql, query);
        return item is null
            ? Result.Failure<StockItemResponse>(InventoryErrors.StockItemNotFound(query.ProductId))
            : item;
    }
}

internal static class GetStockByProductEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapGet("api/inventory/stock/{productId:guid}", async (
            Guid productId,
            GetStockByProductQueryHandler handler,
            CancellationToken cancellationToken) =>
        {
            Result<StockItemResponse> result =
                await handler.Handle(new GetStockByProductQuery(productId), cancellationToken);

            return result.Match(Results.Ok, ApiResults.Problem);
        })
        .AllowAnonymous()
        .WithTags(Tags.Inventory);
    }
}
