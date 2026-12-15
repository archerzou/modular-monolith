using ModularMonolith.Common.Database;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.Outbox;
using ModularMonolith.Modules.Shipments.Domain.Shipments;

namespace ModularMonolith.Modules.Shipments.Database;

/// <summary>
/// The shipments module's write side: hand-written SQL against the <c>shipments</c> schema on the request's
/// <see cref="DbSession"/>. Aggregates are loaded with <c>FOR UPDATE</c> inside the use case's transaction, so
/// concurrent commands on the same shipment run one after the other instead of failing on a stale version.
/// </summary>
internal sealed class ShipmentsDb(DbSession session, ModuleOutbox<ShipmentsDbContext> outbox)
{
    public DbSession Session => session;

    /// <summary>
    /// Reads the shipment without a lock, applies <paramref name="change"/>, and writes it back only if no other
    /// request moved its status in the meantime (a compare-and-set on <c>status</c>). The losing request gets a 409
    /// straight away instead of queueing on a row lock, and a refused transition never opens a transaction.
    /// </summary>
    public async Task<Result> ChangeAsync(Guid shipmentId, Func<Shipment, Result> change, CancellationToken cancellationToken)
    {
        Shipment? shipment = await session.QuerySingleOrDefaultAsync<Shipment>(
            """
            SELECT id, shipment_number, order_id, customer_id, order_number, recipient_name, shipping_street,
                   shipping_city, shipping_country, shipping_postal_code, status, carrier, tracking_code,
                   created_at_utc, updated_at_utc, dispatched_at_utc, delivered_at_utc
            FROM shipments.shipments
            WHERE id = @shipmentId
            """,
            new { shipmentId },
            cancellationToken);
        if (shipment is null)
        {
            return Result.Failure(ShipmentErrors.NotFound(shipmentId));
        }

        string readStatus = shipment.Status.ToString();
        Result result = change(shipment);
        if (result.IsFailure)
        {
            return result;
        }

        return await session.InTransactionAsync(
            async () =>
            {
                int updated = await session.ExecuteAsync(
                    """
                    UPDATE shipments.shipments
                    SET status = @Status, carrier = @Carrier, tracking_code = @TrackingCode, updated_at_utc = @UpdatedAtUtc,
                        dispatched_at_utc = @DispatchedAtUtc, delivered_at_utc = @DeliveredAtUtc
                    WHERE id = @Id AND status = @ReadStatus
                    """,
                    new
                    {
                        shipment.Id,
                        Status = shipment.Status.ToString(),
                        shipment.Carrier,
                        shipment.TrackingCode,
                        shipment.UpdatedAtUtc,
                        shipment.DispatchedAtUtc,
                        shipment.DeliveredAtUtc,
                        ReadStatus = readStatus
                    },
                    cancellationToken);
                if (updated == 0)
                {
                    return Result.Failure(ShipmentErrors.ChangedConcurrently(shipmentId));
                }

                await outbox.AddAsync(session, cancellationToken, shipment);
                return Result.Success();
            },
            cancellationToken);
    }

    public Task<Shipment?> GetByOrderForUpdateAsync(Guid orderId, CancellationToken cancellationToken) =>
        session.QuerySingleOrDefaultAsync<Shipment>(
            """
            SELECT id, shipment_number, order_id, customer_id, order_number, recipient_name, shipping_street,
                   shipping_city, shipping_country, shipping_postal_code, status, carrier, tracking_code,
                   created_at_utc, updated_at_utc, dispatched_at_utc, delivered_at_utc
            FROM shipments.shipments
            WHERE order_id = @orderId
            FOR UPDATE
            """,
            new { orderId },
            cancellationToken);

    public async Task InsertAsync(Shipment shipment, CancellationToken cancellationToken)
    {
        await session.ExecuteAsync(
            """
            INSERT INTO shipments.shipments (
                id, shipment_number, order_id, customer_id, order_number, recipient_name, shipping_street,
                shipping_city, shipping_country, shipping_postal_code, status, carrier, tracking_code,
                created_at_utc, updated_at_utc, dispatched_at_utc, delivered_at_utc)
            VALUES (
                @Id, @ShipmentNumber, @OrderId, @CustomerId, @OrderNumber, @RecipientName, @ShippingStreet,
                @ShippingCity, @ShippingCountry, @ShippingPostalCode, @Status, @Carrier, @TrackingCode,
                @CreatedAtUtc, @UpdatedAtUtc, @DispatchedAtUtc, @DeliveredAtUtc)
            """,
            new
            {
                shipment.Id,
                shipment.ShipmentNumber,
                shipment.OrderId,
                shipment.CustomerId,
                shipment.OrderNumber,
                shipment.RecipientName,
                shipment.ShippingStreet,
                shipment.ShippingCity,
                shipment.ShippingCountry,
                shipment.ShippingPostalCode,
                Status = shipment.Status.ToString(),
                shipment.Carrier,
                shipment.TrackingCode,
                shipment.CreatedAtUtc,
                shipment.UpdatedAtUtc,
                shipment.DispatchedAtUtc,
                shipment.DeliveredAtUtc
            },
            cancellationToken);

        // All lines in one statement: one round trip whatever the size of the shipment.
        ShipmentItem[] items = [.. shipment.Items];
        await session.ExecuteAsync(
            """
            INSERT INTO shipments.shipment_items (id, shipment_id, product_id, sku, product_name, quantity)
            SELECT unnest(@Ids), unnest(@ShipmentIds), unnest(@ProductIds),
                   unnest(@Skus), unnest(@ProductNames), unnest(@Quantities)
            """,
            new
            {
                Ids = items.Select(i => i.Id).ToArray(),
                ShipmentIds = items.Select(i => i.ShipmentId).ToArray(),
                ProductIds = items.Select(i => i.ProductId).ToArray(),
                Skus = items.Select(i => i.Sku).ToArray(),
                ProductNames = items.Select(i => i.ProductName).ToArray(),
                Quantities = items.Select(i => i.Quantity).ToArray()
            },
            cancellationToken);

        await outbox.AddAsync(session, cancellationToken, shipment);
    }

    public async Task UpdateAsync(Shipment shipment, CancellationToken cancellationToken)
    {
        await session.ExecuteAsync(
            """
            UPDATE shipments.shipments
            SET status = @Status, carrier = @Carrier, tracking_code = @TrackingCode, updated_at_utc = @UpdatedAtUtc,
                dispatched_at_utc = @DispatchedAtUtc, delivered_at_utc = @DeliveredAtUtc
            WHERE id = @Id
            """,
            new
            {
                shipment.Id,
                Status = shipment.Status.ToString(),
                shipment.Carrier,
                shipment.TrackingCode,
                shipment.UpdatedAtUtc,
                shipment.DispatchedAtUtc,
                shipment.DeliveredAtUtc
            },
            cancellationToken);

        await outbox.AddAsync(session, cancellationToken, shipment);
    }

    /// <summary>Serializes the inbox handlers for one order inside the current transaction.</summary>
    public Task LockOrderAsync(Guid orderId, CancellationToken cancellationToken) =>
        session.ExecuteAsync("SELECT pg_advisory_xact_lock(hashtextextended(@orderId::text, 0))", new { orderId }, cancellationToken);

    public async Task<bool> WasOrderCancelledAsync(Guid orderId, CancellationToken cancellationToken) =>
        await session.ExecuteScalarAsync<bool>(
            "SELECT EXISTS (SELECT 1 FROM shipments.cancelled_orders WHERE order_id = @orderId)",
            new { orderId },
            cancellationToken);

    public Task RecordCancellationAsync(Guid orderId, CancellationToken cancellationToken) =>
        session.ExecuteAsync(
            "INSERT INTO shipments.cancelled_orders (order_id) VALUES (@orderId) ON CONFLICT (order_id) DO NOTHING",
            new { orderId },
            cancellationToken);
}
