using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Inventory.Domain.Stock;

public sealed class StockItem : Entity
{
    private StockItem()
    {
        Sku = string.Empty;
        ProductName = string.Empty;
    }

    public Guid Id { get; private set; }

    public Guid ProductId { get; private set; }

    public string Sku { get; private set; }

    public string ProductName { get; private set; }

    public int QuantityOnHand { get; private set; }

    public int QuantityReserved { get; private set; }

    public int AvailableQuantity => QuantityOnHand - QuantityReserved;

    public int ReorderThreshold { get; private set; }

    public bool IsDiscontinued { get; private set; }

    public DateTime UpdatedAtUtc { get; private set; }

    public static (StockItem Item, StockMovement? InitialMovement) Provision(
        Guid productId,
        string sku,
        string productName,
        int initialQuantity,
        int reorderThreshold,
        DateTime utcNow)
    {
        int safeInitial = Math.Max(0, initialQuantity);
        StockItem item = new()
        {
            Id = Guid.CreateVersion7(),
            ProductId = productId,
            Sku = sku.Trim().ToUpperInvariant(),
            ProductName = productName.Trim(),
            QuantityOnHand = safeInitial,
            QuantityReserved = 0,
            ReorderThreshold = Math.Max(0, reorderThreshold),
            IsDiscontinued = false,
            UpdatedAtUtc = utcNow
        };

        StockMovement? movement = safeInitial > 0
            ? StockMovement.Create(
                item.Id,
                item.ProductId,
                item.Sku,
                StockMovementType.InitialStock,
                safeInitial,
                "Opening stock",
                utcNow)
            : null;

        return (item, movement);
    }

    public Result<StockMovement> Restock(int quantity, string reference, DateTime utcNow)
    {
        if (IsDiscontinued)
        {
            return Result.Failure<StockMovement>(InventoryErrors.DiscontinuedRestockForbidden);
        }

        if (quantity <= 0)
        {
            return Result.Failure<StockMovement>(InventoryErrors.InvalidQuantity);
        }

        if (QuantityOnHand > int.MaxValue - quantity)
        {
            return Result.Failure<StockMovement>(InventoryErrors.StockCapacityExceeded);
        }

        QuantityOnHand += quantity;
        UpdatedAtUtc = utcNow;

        return StockMovement.Create(
            Id,
            ProductId,
            Sku,
            StockMovementType.Restock,
            quantity,
            string.IsNullOrWhiteSpace(reference) ? "Manual warehouse restock" : reference.Trim(),
            utcNow);
    }

    public Result<StockMovement> Adjust(int quantityDelta, int? newReorderThreshold, string reason, DateTime utcNow)
    {
        long projectedOnHand = (long)QuantityOnHand + quantityDelta;
        if (projectedOnHand < QuantityReserved)
        {
            return Result.Failure<StockMovement>(InventoryErrors.NegativeOnHandResult);
        }

        if (projectedOnHand > int.MaxValue)
        {
            return Result.Failure<StockMovement>(InventoryErrors.StockCapacityExceeded);
        }

        QuantityOnHand = (int)projectedOnHand;
        if (newReorderThreshold.HasValue)
        {
            ReorderThreshold = Math.Max(0, newReorderThreshold.Value);
        }

        UpdatedAtUtc = utcNow;
        CheckLowStockThreshold();

        return StockMovement.Create(
            Id,
            ProductId,
            Sku,
            StockMovementType.Adjustment,
            quantityDelta,
            string.IsNullOrWhiteSpace(reason) ? "Inventory cycle count adjustment" : reason.Trim(),
            utcNow);
    }

    public Result<StockMovement> Reserve(int quantity, string orderNumber, DateTime utcNow)
    {
        if (quantity <= 0)
        {
            return Result.Failure<StockMovement>(InventoryErrors.InvalidQuantity);
        }

        if (AvailableQuantity < quantity)
        {
            return Result.Failure<StockMovement>(
                InventoryErrors.InsufficientStock(Sku, quantity, AvailableQuantity));
        }

        QuantityReserved += quantity;
        UpdatedAtUtc = utcNow;
        CheckLowStockThreshold();

        return StockMovement.Create(
            Id,
            ProductId,
            Sku,
            StockMovementType.Reserved,
            -quantity,
            $"Reserved for order {orderNumber}",
            utcNow);
    }

    public StockMovement ReleaseReservation(int quantity, string orderNumber, DateTime utcNow)
    {
        int released = Math.Min(QuantityReserved, Math.Max(0, quantity));
        QuantityReserved -= released;
        UpdatedAtUtc = utcNow;

        return StockMovement.Create(
            Id,
            ProductId,
            Sku,
            StockMovementType.Released,
            released,
            $"Released from cancelled order {orderNumber}",
            utcNow);
    }

    /// <summary>
    /// Goods for a cancelled order were dispatched anyway (the cancellation reached Inventory first). Their
    /// reservation is already released, so only the stock on hand goes down.
    /// </summary>
    public StockMovement DispatchReleased(int quantity, string shipmentNumber, DateTime utcNow)
    {
        int dispatched = Math.Min(QuantityOnHand, Math.Max(0, quantity));
        QuantityOnHand -= dispatched;
        UpdatedAtUtc = utcNow;

        return StockMovement.Create(
            Id,
            ProductId,
            Sku,
            StockMovementType.Dispatched,
            -dispatched,
            $"Dispatched in shipment {shipmentNumber} after its order was cancelled",
            utcNow);
    }

    public StockMovement CommitDispatch(int quantity, string shipmentNumber, DateTime utcNow)
    {
        int committed = Math.Min(QuantityReserved, Math.Max(0, quantity));
        QuantityReserved -= committed;
        QuantityOnHand = Math.Max(0, QuantityOnHand - committed);
        UpdatedAtUtc = utcNow;

        return StockMovement.Create(
            Id,
            ProductId,
            Sku,
            StockMovementType.Dispatched,
            -committed,
            $"Dispatched in shipment {shipmentNumber}",
            utcNow);
    }

    public void MarkDiscontinued(DateTime utcNow)
    {
        IsDiscontinued = true;
        UpdatedAtUtc = utcNow;
    }

    private void CheckLowStockThreshold()
    {
        if (AvailableQuantity <= ReorderThreshold && !IsDiscontinued)
        {
            Raise(new LowStockDetectedDomainEvent(
                ProductId,
                Sku,
                ProductName,
                AvailableQuantity,
                ReorderThreshold));
        }
    }
}
