using System.Data.Common;
using Dapper;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Npgsql;
using ModularMonolith.Common;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.Web;

namespace ModularMonolith.Modules.Inventory.Features.PurchaseOrders;

public sealed record GetPurchaseOrdersQuery(int Page = 1, int PageSize = Paging.DefaultPageSize);

public sealed record PurchaseOrderResponse(
    Guid Id,
    Guid ProductId,
    string Sku,
    string ProductName,
    string Supplier,
    int OrderedQuantity,
    int ReceivedQuantity,
    string Status,
    DateTime CreatedAtUtc,
    DateTime UpdatedAtUtc);

internal sealed class GetPurchaseOrdersQueryHandler(NpgsqlDataSource db)
{
    public async Task<Result<PagedList<PurchaseOrderResponse>>> Handle(
        GetPurchaseOrdersQuery query,
        CancellationToken cancellationToken = default)
    {
        (int page, int pageSize, long offset) = Paging.Normalize(query.Page, query.PageSize);
        const string sql = """
            SELECT COUNT(*)::int FROM inventory.purchase_orders;

            SELECT p.id AS Id, p.product_id AS ProductId, s.sku AS Sku, s.product_name AS ProductName,
                   p.supplier AS Supplier, p.ordered_quantity AS OrderedQuantity, p.received_quantity AS ReceivedQuantity,
                   p.status AS Status, p.created_at_utc AS CreatedAtUtc, p.updated_at_utc AS UpdatedAtUtc
            FROM inventory.purchase_orders p
            JOIN inventory.stock_items s ON s.product_id = p.product_id
            ORDER BY p.created_at_utc DESC, p.id DESC
            LIMIT @PageSize OFFSET @Offset
            """;

        await using DbConnection connection = await db.OpenConnectionAsync(cancellationToken);
        await using SqlMapper.GridReader multi = await connection.QueryMultipleAsync(
            new CommandDefinition(sql, new { PageSize = pageSize, Offset = offset }, cancellationToken: cancellationToken));
        int totalCount = await multi.ReadSingleAsync<int>();
        PurchaseOrderResponse[] rows = (await multi.ReadAsync<PurchaseOrderResponse>()).ToArray();
        return new PagedList<PurchaseOrderResponse>(rows, page, pageSize, totalCount);
    }
}

internal static class GetPurchaseOrdersEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapGet("api/inventory/purchase-orders", async (
            int? page,
            int? pageSize,
            GetPurchaseOrdersQueryHandler handler,
            CancellationToken cancellationToken) =>
        {
            Result<PagedList<PurchaseOrderResponse>> result = await handler.Handle(
                new GetPurchaseOrdersQuery(page ?? 1, pageSize ?? Paging.DefaultPageSize), cancellationToken);
            return result.Match(Results.Ok, ApiResults.Problem);
        })
        .RequirePermission(Permissions.ModifyInventory)
        .WithTags(Tags.Inventory);
    }
}
