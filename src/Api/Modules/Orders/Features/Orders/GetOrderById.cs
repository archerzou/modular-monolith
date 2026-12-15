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
using ModularMonolith.Modules.Orders.Domain.Orders;

namespace ModularMonolith.Modules.Orders.Features.Orders;

public sealed record GetOrderByIdQuery(Guid OrderId, Guid? CustomerId = null);

internal sealed class OrderHeadRow
{
    public Guid Id { get; init; }
    public string OrderNumber { get; init; } = string.Empty;
    public Guid CustomerId { get; init; }
    public string CustomerName { get; init; } = string.Empty;
    public string CustomerEmail { get; init; } = string.Empty;
    public string ShippingStreet { get; init; } = string.Empty;
    public string ShippingCity { get; init; } = string.Empty;
    public string ShippingCountry { get; init; } = string.Empty;
    public string ShippingPostalCode { get; init; } = string.Empty;
    public string Currency { get; init; } = "USD";
    public decimal TotalAmount { get; init; }
    public string Status { get; init; } = string.Empty;
    public string? Carrier { get; init; }
    public string? TrackingCode { get; init; }
    public string? RejectionReason { get; init; }
    public string? CancellationReason { get; init; }
    public DateTime CreatedAtUtc { get; init; }
    public DateTime UpdatedAtUtc { get; init; }

    public OrderResponse ToResponse(IReadOnlyCollection<OrderItemResponse> items) =>
        new(
            Id,
            OrderNumber,
            CustomerId,
            CustomerName,
            CustomerEmail,
            ShippingStreet,
            ShippingCity,
            ShippingCountry,
            ShippingPostalCode,
            Currency,
            TotalAmount,
            Status,
            Carrier,
            TrackingCode,
            RejectionReason,
            CancellationReason,
            CreatedAtUtc,
            UpdatedAtUtc,
            items);
}

public sealed record OrderItemResponse(
    Guid Id,
    Guid ProductId,
    string Sku,
    string ProductName,
    int Quantity,
    decimal UnitPrice,
    decimal LineTotal);

public sealed record OrderResponse(
    Guid Id,
    string OrderNumber,
    Guid CustomerId,
    string CustomerName,
    string CustomerEmail,
    string ShippingStreet,
    string ShippingCity,
    string ShippingCountry,
    string ShippingPostalCode,
    string Currency,
    decimal TotalAmount,
    string Status,
    string? Carrier,
    string? TrackingCode,
    string? RejectionReason,
    string? CancellationReason,
    DateTime CreatedAtUtc,
    DateTime UpdatedAtUtc,
    IReadOnlyCollection<OrderItemResponse> Items);

internal sealed class GetOrderByIdQueryHandler(NpgsqlDataSource dataSource)
{
    public async Task<Result<OrderResponse>> Handle(
        GetOrderByIdQuery query,
        CancellationToken cancellationToken = default)
    {
        string where = SqlFilters.Where(
            "o.id = @OrderId",
            query.CustomerId is null ? null : "o.customer_id = @CustomerId");

        await using DbConnection connection = await dataSource.OpenConnectionAsync(cancellationToken);

        await using SqlMapper.GridReader multi = await connection.QueryMultipleAsync(Sql(where), query);
        OrderHeadRow? head = await multi.ReadSingleOrDefaultAsync<OrderHeadRow>();
        if (head is null)
        {
            return Result.Failure<OrderResponse>(OrderErrors.NotFound(query.OrderId));
        }

        OrderItemResponse[] items = (await multi.ReadAsync<OrderItemResponse>()).ToArray();
        return head.ToResponse(items);
    }

    private static string Sql(string where) =>
        $"""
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
        {where};

        SELECT
            oi.id AS Id,
            oi.product_id AS ProductId,
            oi.sku AS Sku,
            oi.product_name AS ProductName,
            oi.quantity AS Quantity,
            oi.unit_price AS UnitPrice,
            oi.line_total AS LineTotal
        FROM orders.order_items oi
        WHERE oi.order_id = @OrderId
        ORDER BY oi.sku ASC;
        """;
}

internal static class GetOrderByIdEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapGet("api/orders/{id:guid}", async (
            ClaimsPrincipal claims,
            Guid id,
            GetOrderByIdQueryHandler handler,
            CancellationToken cancellationToken) =>
        {
            if (!claims.TryGetCustomerScope(Permissions.ManageOrders, out Guid? customerId))
            {
                return Results.Unauthorized();
            }

            Result<OrderResponse> result = await handler.Handle(new GetOrderByIdQuery(id, customerId), cancellationToken);
            return result.Match(Results.Ok, ApiResults.Problem);
        })
        .RequirePermission(Permissions.ReadOrders)
        .WithTags(Tags.Orders);
    }
}
