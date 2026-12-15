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

namespace ModularMonolith.Modules.Shipments.Features.Shipments;

public sealed record GetShipmentsQuery(
    string? Status = null,
    Guid? CustomerId = null,
    int Page = 1,
    int PageSize = Paging.DefaultPageSize);

internal sealed class ShipmentHeadRow
{
    public Guid Id { get; init; }
    public string ShipmentNumber { get; init; } = string.Empty;
    public Guid OrderId { get; init; }
    public string OrderNumber { get; init; } = string.Empty;
    public string RecipientName { get; init; } = string.Empty;
    public string ShippingStreet { get; init; } = string.Empty;
    public string ShippingCity { get; init; } = string.Empty;
    public string ShippingCountry { get; init; } = string.Empty;
    public string ShippingPostalCode { get; init; } = string.Empty;
    public string Status { get; init; } = string.Empty;
    public string? Carrier { get; init; }
    public string? TrackingCode { get; init; }
    public DateTime CreatedAtUtc { get; init; }
    public DateTime? DispatchedAtUtc { get; init; }
    public DateTime? DeliveredAtUtc { get; init; }

    public ShipmentResponse ToResponse(IReadOnlyCollection<ShipmentItemResponse> items) =>
        new(
            Id,
            ShipmentNumber,
            OrderId,
            OrderNumber,
            RecipientName,
            ShippingStreet,
            ShippingCity,
            ShippingCountry,
            ShippingPostalCode,
            Status,
            Carrier,
            TrackingCode,
            CreatedAtUtc,
            DispatchedAtUtc,
            DeliveredAtUtc,
            items);
}

public sealed record ShipmentItemResponse(
    Guid Id,
    Guid ProductId,
    string Sku,
    string ProductName,
    int Quantity);

public sealed record ShipmentResponse(
    Guid Id,
    string ShipmentNumber,
    Guid OrderId,
    string OrderNumber,
    string RecipientName,
    string ShippingStreet,
    string ShippingCity,
    string ShippingCountry,
    string ShippingPostalCode,
    string Status,
    string? Carrier,
    string? TrackingCode,
    DateTime CreatedAtUtc,
    DateTime? DispatchedAtUtc,
    DateTime? DeliveredAtUtc,
    IReadOnlyCollection<ShipmentItemResponse> Items);

internal sealed class GetShipmentsQueryHandler(NpgsqlDataSource dataSource)
{
    public async Task<Result<PagedList<ShipmentResponse>>> Handle(
        GetShipmentsQuery query,
        CancellationToken cancellationToken = default)
    {
        (int page, int pageSize, long offset) = Paging.Normalize(query.Page, query.PageSize);

        string? status = string.IsNullOrWhiteSpace(query.Status) ? null : query.Status.Trim();
        string where = SqlFilters.Where(
            status is null ? null : "s.status = @Status",
            query.CustomerId is null ? null : "s.customer_id = @CustomerId");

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
        ShipmentHeadRow[] heads = (await multi.ReadAsync<ShipmentHeadRow>()).ToArray();

        if (heads.Length == 0)
        {
            return new PagedList<ShipmentResponse>([], page, pageSize, totalCount);
        }

        Guid[] shipmentIds = heads.Select(h => h.Id).ToArray();
        const string itemsSql =
            """
            SELECT
                si.shipment_id AS ShipmentId,
                si.id AS Id,
                si.product_id AS ProductId,
                si.sku AS Sku,
                si.product_name AS ProductName,
                si.quantity AS Quantity
            FROM shipments.shipment_items si
            WHERE si.shipment_id = ANY(@ShipmentIds)
            ORDER BY si.sku ASC
            """;

        IEnumerable<ShipmentItemWithParentRow> itemRows =
            await connection.QueryAsync<ShipmentItemWithParentRow>(itemsSql, new { ShipmentIds = shipmentIds });

        ILookup<Guid, ShipmentItemResponse> itemsByShipment = itemRows.ToLookup(
            r => r.ShipmentId,
            r => new ShipmentItemResponse(r.Id, r.ProductId, r.Sku, r.ProductName, r.Quantity));

        ShipmentResponse[] result = heads
            .Select(h => h.ToResponse(itemsByShipment[h.Id].ToArray()))
            .ToArray();

        return new PagedList<ShipmentResponse>(result, page, pageSize, totalCount);
    }

    private static string Sql(string where) =>
        $"""
        SELECT COUNT(*)::int
        FROM shipments.shipments s
        {where};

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
        {where}
        ORDER BY s.created_at_utc DESC, s.id DESC
        LIMIT @PageSize OFFSET @Offset
        """;

    private sealed class ShipmentItemWithParentRow
    {
        public Guid ShipmentId { get; init; }
        public Guid Id { get; init; }
        public Guid ProductId { get; init; }
        public string Sku { get; init; } = string.Empty;
        public string ProductName { get; init; } = string.Empty;
        public int Quantity { get; init; }
    }
}

internal static class GetShipmentsEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapGet("api/shipments", async (
            ClaimsPrincipal claims,
            string? status,
            int? page,
            int? pageSize,
            GetShipmentsQueryHandler handler,
            CancellationToken cancellationToken) =>
        {
            if (!claims.TryGetCustomerScope(Permissions.ManageShipments, out Guid? customerId))
            {
                return Results.Unauthorized();
            }

            Result<PagedList<ShipmentResponse>> result = await handler.Handle(
                new GetShipmentsQuery(status, customerId, page ?? 1, pageSize ?? Paging.DefaultPageSize),
                cancellationToken);

            return result.Match(Results.Ok, ApiResults.Problem);
        })
        .RequirePermission(Permissions.ReadShipments)
        .WithTags(Tags.Shipments);
    }
}
