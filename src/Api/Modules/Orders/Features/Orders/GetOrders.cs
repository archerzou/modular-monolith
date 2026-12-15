using System.Data.Common;
using System.Security.Claims;
using Dapper;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Npgsql;
using ModularMonolith.Common;
using ModularMonolith.Common.Database;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.Web;

namespace ModularMonolith.Modules.Orders.Features.Orders;

public sealed record GetOrdersQuery(
    Guid? CustomerId,
    string? Status,
    int Page = 1,
    int PageSize = 25);

internal sealed class GetOrdersQueryHandler(NpgsqlDataSource dataSource)
{
    public async Task<Result<PagedList<OrderResponse>>> Handle(
        GetOrdersQuery query,
        CancellationToken cancellationToken = default)
    {
        (int page, int pageSize, long offset) = Paging.Normalize(query.Page, query.PageSize);

        string? status = string.IsNullOrWhiteSpace(query.Status) ? null : query.Status.Trim();
        string where = SqlFilters.Where(
            query.CustomerId is null ? null : "o.customer_id = @CustomerId",
            status is null ? null : "o.status = @Status");

        await using DbConnection connection = await dataSource.OpenConnectionAsync(cancellationToken);

        await using SqlMapper.GridReader multi = await connection.QueryMultipleAsync(
            Sql(where),
            new
            {
                query.CustomerId,
                Status = status,
                PageSize = pageSize,
                Offset = offset
            });

        int totalCount = await multi.ReadSingleAsync<int>();
        OrderHeadRow[] heads = (await multi.ReadAsync<OrderHeadRow>()).ToArray();

        if (heads.Length == 0)
        {
            return new PagedList<OrderResponse>([], page, pageSize, totalCount);
        }

        Guid[] orderIds = heads.Select(h => h.Id).ToArray();
        const string itemsSql =
            """
            SELECT
                oi.order_id AS OrderId,
                oi.id AS Id,
                oi.product_id AS ProductId,
                oi.sku AS Sku,
                oi.product_name AS ProductName,
                oi.quantity AS Quantity,
                oi.unit_price AS UnitPrice,
                oi.line_total AS LineTotal
            FROM orders.order_items oi
            WHERE oi.order_id = ANY(@OrderIds)
            ORDER BY oi.sku ASC
            """;

        IEnumerable<OrderItemWithParentRow> itemRows =
            await connection.QueryAsync<OrderItemWithParentRow>(itemsSql, new { OrderIds = orderIds });

        ILookup<Guid, OrderItemResponse> itemsByOrder = itemRows.ToLookup(
            r => r.OrderId,
            r => new OrderItemResponse(r.Id, r.ProductId, r.Sku, r.ProductName, r.Quantity, r.UnitPrice, r.LineTotal));

        OrderResponse[] responses = heads
            .Select(h => h.ToResponse(itemsByOrder[h.Id].ToArray()))
            .ToArray();

        return new PagedList<OrderResponse>(responses, page, pageSize, totalCount);
    }

    private static string Sql(string where) =>
        $"""
        SELECT COUNT(*)::int
        FROM orders.orders o
        {where};

        SELECT
            o.id AS Id,
            o.order_number AS OrderNumber,
            o.customer_id AS CustomerId,
            o.customer_name AS CustomerName,
            o.customer_email AS CustomerEmail,
            o.shipping_street AS ShippingStreet,
            o.shipping_city AS ShippingCity,
            o.shipping_country AS ShippingCountry,
            o.shipping_postal_code AS ShippingPostalCode,
            o.currency AS Currency,
            o.total_amount AS TotalAmount,
            o.status AS Status,
            o.carrier AS Carrier,
            o.tracking_code AS TrackingCode,
            o.rejection_reason AS RejectionReason,
            o.cancellation_reason AS CancellationReason,
            o.created_at_utc AS CreatedAtUtc,
            o.updated_at_utc AS UpdatedAtUtc
        FROM orders.orders o
        {where}
        ORDER BY o.created_at_utc DESC, o.id DESC
        LIMIT @PageSize OFFSET @Offset;
        """;

    private sealed class OrderItemWithParentRow
    {
        public Guid OrderId { get; init; }
        public Guid Id { get; init; }
        public Guid ProductId { get; init; }
        public string Sku { get; init; } = string.Empty;
        public string ProductName { get; init; } = string.Empty;
        public int Quantity { get; init; }
        public decimal UnitPrice { get; init; }
        public decimal LineTotal { get; init; }
    }
}

internal static class GetOrdersEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapGet("api/orders", async (
            ClaimsPrincipal claims,
            bool? mineOnly,
            string? status,
            int? page,
            int? pageSize,
            GetOrdersQueryHandler handler,
            CancellationToken cancellationToken) =>
        {
            if (!claims.TryGetCustomerScope(Permissions.ManageOrders, out Guid? filterCustomerId, mineOnly == true))
            {
                return Results.Unauthorized();
            }

            Result<PagedList<OrderResponse>> result = await handler.Handle(
                new GetOrdersQuery(filterCustomerId, status, page ?? 1, pageSize ?? 25),
                cancellationToken);

            return result.Match(Results.Ok, ApiResults.Problem);
        })
        .RequirePermission(Permissions.ReadOrders)
        .WithTags(Tags.Orders);
    }
}
