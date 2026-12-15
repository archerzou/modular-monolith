using System.Data.Common;
using System.Security.Claims;
using Dapper;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Npgsql;
using ModularMonolith.Common.Database;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.Web;

namespace ModularMonolith.Modules.Orders.Features.Orders;

public sealed record GetOrdersOverviewQuery(Guid? CustomerId = null);

public sealed record OrdersOverviewResponse(
    int TotalOrders,
    int PendingStockCount,
    int ConfirmedCount,
    int ShippedCount,
    int DeliveredCount,
    int RejectedOrCancelledCount,
    decimal ConfirmedRevenue);

internal sealed class GetOrdersOverviewQueryHandler(NpgsqlDataSource dataSource)
{
    public async Task<Result<OrdersOverviewResponse>> Handle(
        GetOrdersOverviewQuery query,
        CancellationToken cancellationToken = default)
    {
        string where = SqlFilters.Where(query.CustomerId is null ? null : "customer_id = @CustomerId");

        await using DbConnection connection = await dataSource.OpenConnectionAsync(cancellationToken);

        OrdersOverviewResponse summary = await connection.QuerySingleAsync<OrdersOverviewResponse>(Sql(where), query);
        return summary;
    }

    private static string Sql(string where) =>
        $"""
        SELECT
            COUNT(*)::int AS TotalOrders,
            COUNT(*) FILTER (WHERE status = 'PendingStock')::int AS PendingStockCount,
            COUNT(*) FILTER (WHERE status = 'Confirmed')::int AS ConfirmedCount,
            COUNT(*) FILTER (WHERE status = 'Shipped')::int AS ShippedCount,
            COUNT(*) FILTER (WHERE status = 'Delivered')::int AS DeliveredCount,
            COUNT(*) FILTER (WHERE status IN ('StockRejected', 'Cancelled'))::int AS RejectedOrCancelledCount,
            COALESCE(SUM(total_amount) FILTER (WHERE status IN ('Confirmed', 'Shipped', 'Delivered')), 0) AS ConfirmedRevenue
        FROM orders.orders
        {where}
        """;
}

internal static class GetOrdersOverviewEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapGet("api/orders/overview", async (
            ClaimsPrincipal claims,
            GetOrdersOverviewQueryHandler handler,
            CancellationToken cancellationToken) =>
        {
            if (!claims.TryGetCustomerScope(Permissions.ManageOrders, out Guid? customerId))
            {
                return Results.Unauthorized();
            }

            Result<OrdersOverviewResponse> result =
                await handler.Handle(new GetOrdersOverviewQuery(customerId), cancellationToken);

            return result.Match(Results.Ok, ApiResults.Problem);
        })
        .RequirePermission(Permissions.ReadOrders)
        .WithTags(Tags.Orders);
    }
}
