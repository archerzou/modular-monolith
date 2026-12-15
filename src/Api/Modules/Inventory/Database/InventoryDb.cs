using ModularMonolith.Common.Database;
using ModularMonolith.Common.Outbox;
using ModularMonolith.Modules.Inventory.Domain.PurchaseOrders;
using ModularMonolith.Modules.Inventory.Domain.Reservations;
using ModularMonolith.Modules.Inventory.Domain.Stock;

namespace ModularMonolith.Modules.Inventory.Database;

/// <summary>
/// The inventory module's write side: hand-written SQL against the <c>inventory</c> schema on the request's
/// <see cref="DbSession"/>. Contended stock rows are locked with <c>SELECT ... ORDER BY product_id FOR UPDATE</c>,
/// always in the same order, so concurrent reservations queue up instead of deadlocking.
/// </summary>
internal sealed class InventoryDb(DbSession session, ModuleOutbox<InventoryDbContext> outbox)
{
    public DbSession Session => session;

    /// <summary>Serializes reserve, release and dispatch for one order inside the current transaction.</summary>
    public Task LockOrderAsync(Guid orderId, CancellationToken cancellationToken) =>
        session.ExecuteAsync("SELECT pg_advisory_xact_lock(hashtextextended(@orderId::text, 0))", new { orderId }, cancellationToken);

    public async Task<bool> WasOrderCancelledAsync(Guid orderId, CancellationToken cancellationToken) =>
        await session.ExecuteScalarAsync<bool>(
            "SELECT EXISTS (SELECT 1 FROM inventory.cancelled_orders WHERE order_id = @orderId)",
            new { orderId },
            cancellationToken);

    public Task RecordCancellationAsync(Guid orderId, CancellationToken cancellationToken) =>
        session.ExecuteAsync(
            "INSERT INTO inventory.cancelled_orders (order_id) VALUES (@orderId) ON CONFLICT (order_id) DO NOTHING",
            new { orderId },
            cancellationToken);

    /// <summary>Serializes provisioning and discontinuing the stock of one product inside the current transaction.</summary>
    public Task LockProductAsync(Guid productId, CancellationToken cancellationToken) =>
        session.ExecuteAsync("SELECT pg_advisory_xact_lock(hashtextextended(@productId::text, 0))", new { productId }, cancellationToken);

    public async Task<bool> WasProductDiscontinuedAsync(Guid productId, CancellationToken cancellationToken) =>
        await session.ExecuteScalarAsync<bool>(
            "SELECT EXISTS (SELECT 1 FROM inventory.discontinued_products WHERE product_id = @productId)",
            new { productId },
            cancellationToken);

    public Task RecordDiscontinuationAsync(Guid productId, CancellationToken cancellationToken) =>
        session.ExecuteAsync(
            "INSERT INTO inventory.discontinued_products (product_id) VALUES (@productId) ON CONFLICT (product_id) DO NOTHING",
            new { productId },
            cancellationToken);

    public async Task<bool> StockItemExistsAsync(Guid productId, CancellationToken cancellationToken) =>
        await session.ExecuteScalarAsync<bool>(
            "SELECT EXISTS (SELECT 1 FROM inventory.stock_items WHERE product_id = @productId)",
            new { productId },
            cancellationToken);

    public async Task<IReadOnlyDictionary<Guid, StockItem>> GetStockItemsForUpdateAsync(
        IReadOnlyCollection<Guid> productIds,
        CancellationToken cancellationToken)
    {
        if (productIds.Count == 0)
        {
            return new Dictionary<Guid, StockItem>();
        }

        List<StockItem> locked = await session.QueryAsync<StockItem>(
            """
            SELECT id, product_id, sku, product_name, quantity_on_hand, quantity_reserved, reorder_threshold,
                   is_discontinued, updated_at_utc
            FROM inventory.stock_items
            WHERE product_id = ANY(@productIds)
            ORDER BY product_id
            FOR UPDATE
            """,
            new { productIds = productIds.Distinct().ToArray() },
            cancellationToken);

        return locked.ToDictionary(s => s.ProductId);
    }

    public async Task<StockItem?> GetStockItemForUpdateAsync(Guid productId, CancellationToken cancellationToken) =>
        (await GetStockItemsForUpdateAsync([productId], cancellationToken)).GetValueOrDefault(productId);

    /// <summary>Inserts the stock item unless the product already has one; returns whether it was inserted.</summary>
    public async Task<bool> TryInsertStockItemAsync(StockItem item, CancellationToken cancellationToken) =>
        await session.ExecuteAsync(
            """
            INSERT INTO inventory.stock_items (
                id, product_id, sku, product_name, quantity_on_hand, quantity_reserved, reorder_threshold,
                is_discontinued, updated_at_utc)
            VALUES (
                @Id, @ProductId, @Sku, @ProductName, @QuantityOnHand, @QuantityReserved, @ReorderThreshold,
                @IsDiscontinued, @UpdatedAtUtc)
            ON CONFLICT (product_id) DO NOTHING
            """,
            new
            {
                item.Id,
                item.ProductId,
                item.Sku,
                item.ProductName,
                item.QuantityOnHand,
                item.QuantityReserved,
                item.ReorderThreshold,
                item.IsDiscontinued,
                item.UpdatedAtUtc
            },
            cancellationToken) == 1;

    /// <summary>Writes back every changed stock item in one statement, plus the movements and any low-stock events.</summary>
    public async Task SaveStockAsync(
        IReadOnlyCollection<StockItem> items,
        IReadOnlyCollection<StockMovement> movements,
        CancellationToken cancellationToken)
    {
        if (items.Count > 0)
        {
            await session.ExecuteAsync(
                """
                UPDATE inventory.stock_items AS s
                SET quantity_on_hand = v.quantity_on_hand, quantity_reserved = v.quantity_reserved,
                    reorder_threshold = v.reorder_threshold, is_discontinued = v.is_discontinued,
                    updated_at_utc = v.updated_at_utc
                FROM (
                    SELECT unnest(@Ids) AS id, unnest(@OnHand) AS quantity_on_hand, unnest(@Reserved) AS quantity_reserved,
                           unnest(@Thresholds) AS reorder_threshold, unnest(@Discontinued) AS is_discontinued,
                           unnest(@UpdatedAt) AS updated_at_utc) AS v
                WHERE s.id = v.id
                """,
                new
                {
                    Ids = items.Select(i => i.Id).ToArray(),
                    OnHand = items.Select(i => i.QuantityOnHand).ToArray(),
                    Reserved = items.Select(i => i.QuantityReserved).ToArray(),
                    Thresholds = items.Select(i => i.ReorderThreshold).ToArray(),
                    Discontinued = items.Select(i => i.IsDiscontinued).ToArray(),
                    UpdatedAt = items.Select(i => i.UpdatedAtUtc).ToArray()
                },
                cancellationToken);

            await outbox.AddAsync(session, cancellationToken, items);
        }

        await InsertMovementsAsync(movements, cancellationToken);
    }

    public async Task InsertMovementsAsync(IReadOnlyCollection<StockMovement> movements, CancellationToken cancellationToken)
    {
        if (movements.Count == 0)
        {
            return;
        }

        await session.ExecuteAsync(
            """
            INSERT INTO inventory.stock_movements (
                id, stock_item_id, product_id, sku, movement_type, quantity_delta, reference, occurred_at_utc)
            SELECT unnest(@Ids), unnest(@StockItemIds), unnest(@ProductIds), unnest(@Skus),
                   unnest(@Types), unnest(@Deltas), unnest(@References), unnest(@OccurredAt)
            """,
            new
            {
                Ids = movements.Select(m => m.Id).ToArray(),
                StockItemIds = movements.Select(m => m.StockItemId).ToArray(),
                ProductIds = movements.Select(m => m.ProductId).ToArray(),
                Skus = movements.Select(m => m.Sku).ToArray(),
                Types = movements.Select(m => m.MovementType.ToString()).ToArray(),
                Deltas = movements.Select(m => m.QuantityDelta).ToArray(),
                References = movements.Select(m => m.Reference).ToArray(),
                OccurredAt = movements.Select(m => m.OccurredAtUtc).ToArray()
            },
            cancellationToken);
    }

    public async Task<StockReservation?> GetReservationByOrderAsync(Guid orderId, CancellationToken cancellationToken)
    {
        StockReservation? reservation = await session.QuerySingleOrDefaultAsync<StockReservation>(
            """
            SELECT id, order_id, order_number, recipient_name, shipping_street, shipping_city, shipping_country,
                   shipping_postal_code, status, rejection_reason, created_at_utc, updated_at_utc
            FROM inventory.stock_reservations
            WHERE order_id = @orderId
            """,
            new { orderId },
            cancellationToken);

        if (reservation is not null)
        {
            reservation.RestoreLines(await session.QueryAsync<StockReservationLine>(
                """
                SELECT id, stock_reservation_id, product_id, sku, product_name, quantity
                FROM inventory.stock_reservation_lines
                WHERE stock_reservation_id = @Id
                """,
                new { reservation.Id },
                cancellationToken));
        }

        return reservation;
    }

    public async Task<bool> ReservationExistsAsync(Guid orderId, CancellationToken cancellationToken) =>
        await session.ExecuteScalarAsync<bool>(
            "SELECT EXISTS (SELECT 1 FROM inventory.stock_reservations WHERE order_id = @orderId)",
            new { orderId },
            cancellationToken);

    public async Task InsertReservationAsync(StockReservation reservation, CancellationToken cancellationToken)
    {
        await session.ExecuteAsync(
            """
            INSERT INTO inventory.stock_reservations (
                id, order_id, order_number, recipient_name, shipping_street, shipping_city, shipping_country,
                shipping_postal_code, status, rejection_reason, created_at_utc, updated_at_utc)
            VALUES (
                @Id, @OrderId, @OrderNumber, @RecipientName, @ShippingStreet, @ShippingCity, @ShippingCountry,
                @ShippingPostalCode, @Status, @RejectionReason, @CreatedAtUtc, @UpdatedAtUtc)
            """,
            new
            {
                reservation.Id,
                reservation.OrderId,
                reservation.OrderNumber,
                reservation.RecipientName,
                reservation.ShippingStreet,
                reservation.ShippingCity,
                reservation.ShippingCountry,
                reservation.ShippingPostalCode,
                Status = reservation.Status.ToString(),
                reservation.RejectionReason,
                reservation.CreatedAtUtc,
                reservation.UpdatedAtUtc
            },
            cancellationToken);

        StockReservationLine[] lines = [.. reservation.Lines];
        if (lines.Length > 0)
        {
            await session.ExecuteAsync(
                """
                INSERT INTO inventory.stock_reservation_lines (id, stock_reservation_id, product_id, sku, product_name, quantity)
                SELECT unnest(@Ids), unnest(@ReservationIds), unnest(@ProductIds),
                       unnest(@Skus), unnest(@ProductNames), unnest(@Quantities)
                """,
                new
                {
                    Ids = lines.Select(l => l.Id).ToArray(),
                    ReservationIds = lines.Select(l => l.StockReservationId).ToArray(),
                    ProductIds = lines.Select(l => l.ProductId).ToArray(),
                    Skus = lines.Select(l => l.Sku).ToArray(),
                    ProductNames = lines.Select(l => l.ProductName).ToArray(),
                    Quantities = lines.Select(l => l.Quantity).ToArray()
                },
                cancellationToken);
        }

        await outbox.AddAsync(session, cancellationToken, reservation);
    }

    public async Task UpdateReservationStatusAsync(StockReservation reservation, CancellationToken cancellationToken)
    {
        await session.ExecuteAsync(
            "UPDATE inventory.stock_reservations SET status = @Status, updated_at_utc = @UpdatedAtUtc WHERE id = @Id",
            new { reservation.Id, Status = reservation.Status.ToString(), reservation.UpdatedAtUtc },
            cancellationToken);

        await outbox.AddAsync(session, cancellationToken, reservation);
    }

    public Task<PurchaseOrder?> GetPurchaseOrderForUpdateAsync(Guid purchaseOrderId, CancellationToken cancellationToken) =>
        session.QuerySingleOrDefaultAsync<PurchaseOrder>(
            """
            SELECT id, product_id, supplier, ordered_quantity, received_quantity, status, created_at_utc, updated_at_utc
            FROM inventory.purchase_orders
            WHERE id = @purchaseOrderId
            FOR UPDATE
            """,
            new { purchaseOrderId },
            cancellationToken);

    public Task InsertPurchaseOrderAsync(PurchaseOrder order, CancellationToken cancellationToken) =>
        session.ExecuteAsync(
            """
            INSERT INTO inventory.purchase_orders (
                id, product_id, supplier, ordered_quantity, received_quantity, status, created_at_utc, updated_at_utc)
            VALUES (@Id, @ProductId, @Supplier, @OrderedQuantity, @ReceivedQuantity, @Status, @CreatedAtUtc, @UpdatedAtUtc)
            """,
            new
            {
                order.Id,
                order.ProductId,
                order.Supplier,
                order.OrderedQuantity,
                order.ReceivedQuantity,
                Status = order.Status.ToString(),
                order.CreatedAtUtc,
                order.UpdatedAtUtc
            },
            cancellationToken);

    public Task UpdatePurchaseOrderAsync(PurchaseOrder order, CancellationToken cancellationToken) =>
        session.ExecuteAsync(
            """
            UPDATE inventory.purchase_orders
            SET received_quantity = @ReceivedQuantity, status = @Status, updated_at_utc = @UpdatedAtUtc
            WHERE id = @Id
            """,
            new { order.Id, order.ReceivedQuantity, Status = order.Status.ToString(), order.UpdatedAtUtc },
            cancellationToken);

    public async Task<int?> GetReceiptQuantityAsync(Guid purchaseOrderId, string receiptReference, CancellationToken cancellationToken) =>
        await session.QuerySingleOrDefaultAsync<int?>(
            """
            SELECT quantity FROM inventory.purchase_order_receipts
            WHERE purchase_order_id = @purchaseOrderId AND receipt_reference = @receiptReference
            """,
            new { purchaseOrderId, receiptReference },
            cancellationToken);

    public Task InsertReceiptAsync(PurchaseOrderReceipt receipt, CancellationToken cancellationToken) =>
        session.ExecuteAsync(
            """
            INSERT INTO inventory.purchase_order_receipts (purchase_order_id, receipt_reference, quantity)
            VALUES (@PurchaseOrderId, @ReceiptReference, @Quantity)
            """,
            new { receipt.PurchaseOrderId, receipt.ReceiptReference, receipt.Quantity },
            cancellationToken);
}
