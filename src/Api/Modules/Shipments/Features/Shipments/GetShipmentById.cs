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
using ModularMonolith.Modules.Shipments.Domain.Shipments;

namespace ModularMonolith.Modules.Shipments.Features.Shipments;

public sealed record GetShipmentByIdQuery(Guid ShipmentId, Guid? CustomerId = null);

internal sealed class GetShipmentByIdQueryHandler(NpgsqlDataSource dataSource)
{
    public async Task<Result<ShipmentResponse>> Handle(
        GetShipmentByIdQuery query,
        CancellationToken cancellationToken = default)
    {
        string where = SqlFilters.Where(
            "s.id = @ShipmentId",
            query.CustomerId is null ? null : "s.customer_id = @CustomerId");

        await using DbConnection connection = await dataSource.OpenConnectionAsync(cancellationToken);

        await using SqlMapper.GridReader multi = await connection.QueryMultipleAsync(Sql(where), query);
        ShipmentHeadRow? head = await multi.ReadSingleOrDefaultAsync<ShipmentHeadRow>();

        if (head is null)
        {
            return Result.Failure<ShipmentResponse>(ShipmentErrors.NotFound(query.ShipmentId));
        }

        ShipmentItemResponse[] items = (await multi.ReadAsync<ShipmentItemResponse>()).ToArray();
        return head.ToResponse(items);
    }

    private static string Sql(string where) =>
        $"""
        SELECT
            s.id AS Id,
            s.shipment_number AS ShipmentNumber,
            s.order_id AS OrderId,
            s.order_number AS OrderNumber,
            s.recipient_name AS RecipientName,
            s.shipping_street AS ShippingStreet,
            s.shipping_city AS ShippingCity,
            s.shipping_country AS ShippingCountry,
            s.shipping_postal_code AS ShippingPostalCode,
            s.status AS Status,
            s.carrier AS Carrier,
            s.tracking_code AS TrackingCode,
            s.created_at_utc AS CreatedAtUtc,
            s.dispatched_at_utc AS DispatchedAtUtc,
            s.delivered_at_utc AS DeliveredAtUtc
        FROM shipments.shipments s
        {where};

        SELECT
            si.id AS Id,
            si.product_id AS ProductId,
            si.sku AS Sku,
            si.product_name AS ProductName,
            si.quantity AS Quantity
        FROM shipments.shipment_items si
        WHERE si.shipment_id = @ShipmentId
        ORDER BY si.sku ASC;
        """;
}

internal static class GetShipmentByIdEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapGet("api/shipments/{id:guid}", async (
            ClaimsPrincipal claims,
            Guid id,
            GetShipmentByIdQueryHandler handler,
            CancellationToken cancellationToken) =>
        {
            if (!claims.TryGetCustomerScope(Permissions.ManageShipments, out Guid? customerId))
            {
                return Results.Unauthorized();
            }

            Result<ShipmentResponse> result = await handler.Handle(new GetShipmentByIdQuery(id, customerId), cancellationToken);
            return result.Match(Results.Ok, ApiResults.Problem);
        })
        .RequirePermission(Permissions.ReadShipments)
        .WithTags(Tags.Shipments);
    }
}
