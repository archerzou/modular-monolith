using System.Data.Common;
using Dapper;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Npgsql;
using ModularMonolith.Common;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.Web;

namespace ModularMonolith.Modules.Inventory.Features.Stock;

public sealed record GetStockItemsQuery(bool LowStockOnly = false, int Page = 1, int PageSize = Paging.DefaultPageSize);

public sealed record StockItemResponse(
    Guid Id,
    Guid ProductId,
    string Sku,
    string ProductName,
    int QuantityOnHand,
    int QuantityReserved,
    int AvailableQuantity,
    int ReorderThreshold,
    bool IsLowStock,
    bool IsDiscontinued,
    DateTime UpdatedAtUtc);

internal sealed class GetStockItemsQueryHandler(NpgsqlDataSource dataSource)
{
    public async Task<Result<PagedList<StockItemResponse>>> Handle(
        GetStockItemsQuery query,
        CancellationToken cancellationToken = default)
    {
        (int page, int pageSize, long offset) = Paging.Normalize(query.Page, query.PageSize);
        await using DbConnection connection = await dataSource.OpenConnectionAsync(cancellationToken);

        const string sql =
            """
            SELECT COUNT(*)::int
            FROM inventory.stock_items s
            WHERE (NOT @LowStockOnly OR ((s.quantity_on_hand - s.quantity_reserved) <= s.reorder_threshold AND NOT s.is_discontinued));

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
            WHERE (NOT @LowStockOnly OR ((s.quantity_on_hand - s.quantity_reserved) <= s.reorder_threshold AND NOT s.is_discontinued))
            ORDER BY s.sku ASC
            LIMIT @PageSize OFFSET @Offset
            """;

        await using SqlMapper.GridReader multi = await connection.QueryMultipleAsync(
            sql,
            new { query.LowStockOnly, PageSize = pageSize, Offset = offset });
        int totalCount = await multi.ReadSingleAsync<int>();
        StockItemResponse[] items = (await multi.ReadAsync<StockItemResponse>()).ToArray();
        return new PagedList<StockItemResponse>(items, page, pageSize, totalCount);
    }
}

internal static class GetStockItemsEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapGet("api/inventory/stock", async (
            bool? lowStockOnly,
            int? page,
            int? pageSize,
            GetStockItemsQueryHandler handler,
            CancellationToken cancellationToken) =>
        {
            Result<PagedList<StockItemResponse>> result = await handler.Handle(
                new GetStockItemsQuery(lowStockOnly ?? false, page ?? 1, pageSize ?? Paging.DefaultPageSize),
                cancellationToken);

            return result.Match(Results.Ok, ApiResults.Problem);
        })
        .AllowAnonymous()
        .WithTags(Tags.Inventory);
    }
}
