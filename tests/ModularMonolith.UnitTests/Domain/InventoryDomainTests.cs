using ModularMonolith.Common.Domain;
using ModularMonolith.Modules.Inventory.Domain.Reservations;
using ModularMonolith.Modules.Inventory.Domain.Stock;
using ModularMonolith.Modules.Inventory.Features.Reservations;
using Xunit;

namespace ModularMonolith.UnitTests.Domain;

public sealed class InventoryDomainTests
{
    private static readonly DateTime Now = new(2026, 12, 3, 12, 0, 0, DateTimeKind.Utc);

    [Fact]
    public void StockItem_ProvisionRestockAdjustReserveDiscontinue_CoverAllInvariants()
    {
        // Zero initial quantity returns null initial movement
        (StockItem emptyItem, StockMovement? noMovement) = StockItem.Provision(Guid.NewGuid(), "sku-0", "Zero Stock", 0, 2, Now);
        Assert.Null(noMovement);
        Assert.Equal(0, emptyItem.QuantityOnHand);

        // Restock with non-positive quantity fails
        Assert.Equal(InventoryErrors.InvalidQuantity, emptyItem.Restock(0, "ref", Now).Error);

        // Restock with blank reference uses default text
        StockMovement restockMove = emptyItem.Restock(10, "  ", Now.AddMinutes(1)).ValueOrThrow;
        Assert.Equal(10, emptyItem.QuantityOnHand);
        Assert.Equal("Manual warehouse restock", restockMove.Reference);
        Assert.Equal(StockMovementType.Restock, restockMove.MovementType);

        // Restock with explicit reference
        StockMovement restockMove2 = emptyItem.Restock(5, "PO-77", Now.AddMinutes(2)).ValueOrThrow;
        Assert.Equal(15, emptyItem.QuantityOnHand);
        Assert.Equal("PO-77", restockMove2.Reference);

        // Reserve invalid quantity fails
        Assert.Equal(InventoryErrors.InvalidQuantity, emptyItem.Reserve(0, "ORD-1", Now).Error);

        // Reserve 5 units
        Assert.True(emptyItem.Reserve(5, "ORD-1", Now.AddMinutes(3)).IsSuccess);
        Assert.Equal(10, emptyItem.AvailableQuantity);

        // Adjust below QuantityReserved fails with NegativeOnHandResult
        Result<StockMovement> badAdjust = emptyItem.Adjust(-11, null, "Shrinkage", Now.AddMinutes(4));
        Assert.True(badAdjust.IsFailure);
        Assert.Equal(InventoryErrors.NegativeOnHandResult, badAdjust.Error);

        // Adjust within bounds with newReorderThreshold and blank reason triggers LowStockDetectedDomainEvent
        emptyItem.ClearDomainEvents();
        StockMovement adjMove = emptyItem.Adjust(-8, 3, "   ", Now.AddMinutes(5)).ValueOrThrow;
        Assert.Equal(7, emptyItem.QuantityOnHand);
        Assert.Equal(2, emptyItem.AvailableQuantity);
        Assert.Equal(3, emptyItem.ReorderThreshold);
        Assert.Equal("Inventory cycle count adjustment", adjMove.Reference);
        Assert.Single(emptyItem.DomainEvents.OfType<LowStockDetectedDomainEvent>());

        // MarkDiscontinued prevents future restocks and suppresses low stock alerts
        emptyItem.ClearDomainEvents();
        emptyItem.MarkDiscontinued(Now.AddMinutes(6));
        Assert.True(emptyItem.IsDiscontinued);
        Assert.Equal(InventoryErrors.DiscontinuedRestockForbidden, emptyItem.Restock(5, "PO-88", Now.AddMinutes(7)).Error);

        StockMovement adjAfterDiscontinue = emptyItem.Adjust(-1, -5, "Cycle count", Now.AddMinutes(8)).ValueOrThrow;
        Assert.Equal(0, emptyItem.ReorderThreshold);
        Assert.Equal("Cycle count", adjAfterDiscontinue.Reference);
        Assert.Empty(emptyItem.DomainEvents);
    }

    [Fact]
    public void StockItem_RestockOrAdjustPastIntCapacity_IsRefusedWithoutChangingStock()
    {
        (StockItem item, _) = StockItem.Provision(Guid.NewGuid(), "sku-max", "Max Stock", int.MaxValue - 5, 0, Now);

        Assert.Equal(InventoryErrors.StockCapacityExceeded, item.Restock(6, "PO-1", Now).Error);
        Assert.Equal(InventoryErrors.StockCapacityExceeded, item.Adjust(int.MaxValue, null, "Count", Now).Error);
        Assert.Equal(int.MaxValue - 5, item.QuantityOnHand);

        Assert.True(item.Restock(5, "PO-2", Now).IsSuccess);
        Assert.Equal(int.MaxValue, item.QuantityOnHand);
    }

    [Fact]
    public void StockReservation_RejectionWithManyShortLines_FitsTheReasonColumn()
    {
        List<string> shortages = Enumerable.Range(0, 100)
            .Select(i => $"SKU 'SKU-{i:D8}' requested 10000 but only 0 available.")
            .ToList();

        string reason = ReserveOrderStockCommandHandler.DescribeShortages(shortages);

        Assert.True(reason.Length <= ReserveOrderStockCommandHandler.MaxRejectionReasonLength);
        Assert.StartsWith(shortages[0], reason, StringComparison.Ordinal);
        Assert.EndsWith("more lines cannot be reserved.", reason, StringComparison.Ordinal);

        const string single = "SKU 'A' requested 2 but only 1 available.";
        Assert.Equal(single, ReserveOrderStockCommandHandler.DescribeShortages([single]));
    }

    [Fact]
    public void StockReservation_StateTransitionsAndErrors_WorkDeterministically()
    {
        Guid orderId = Guid.NewGuid();
        Guid productId = Guid.NewGuid();

        StockReservation reserved = StockReservation.CreateReserved(
            orderId,
            "ORD-100",
            "Jane Doe",
            "1 Main St",
            "Austin",
            "USA",
            "78701",
            [new ReservedLineSnapshot(productId, "SKU-1", "Blade", 2)],
            Now);

        Assert.Equal(ReservationStatus.Reserved, reserved.Status);
        Assert.Single(reserved.Lines);
        Assert.Single(reserved.DomainEvents.OfType<OrderStockReservedDomainEvent>());

        // MarkReleased transitions once, second call returns false
        Assert.True(reserved.MarkReleased(Now.AddMinutes(1)));
        Assert.Equal(ReservationStatus.Released, reserved.Status);
        Assert.False(reserved.MarkReleased(Now.AddMinutes(2)));
        // Goods dispatched after the cancellation reached Inventory still leave the warehouse.
        Assert.True(reserved.MarkCommitted(Now.AddMinutes(3)));
        Assert.Equal(ReservationStatus.Committed, reserved.Status);
        Assert.False(reserved.MarkCommitted(Now.AddMinutes(4)));

        StockReservation reserved2 = StockReservation.CreateReserved(
            Guid.NewGuid(),
            "ORD-101",
            "John Doe",
            "2 Main St",
            "Austin",
            "USA",
            "78701",
            [new ReservedLineSnapshot(productId, "SKU-1", "Blade", 1)],
            Now);

        Assert.True(reserved2.MarkCommitted(Now.AddMinutes(1)));
        Assert.Equal(ReservationStatus.Committed, reserved2.Status);
        Assert.False(reserved2.MarkCommitted(Now.AddMinutes(2)));
        Assert.False(reserved2.MarkReleased(Now.AddMinutes(3)));

        StockReservation rejected = StockReservation.CreateRejected(Guid.NewGuid(), "ORD-102", "Jane", "Out of stock", Now);
        Assert.Equal(ReservationStatus.Rejected, rejected.Status);
        Assert.Equal("Out of stock", rejected.RejectionReason);
        Assert.Single(rejected.DomainEvents.OfType<OrderStockRejectedDomainEvent>());

        Assert.Equal(ErrorType.NotFound, InventoryErrors.StockItemNotFound(productId).Type);
        Assert.Equal(ErrorType.NotFound, InventoryErrors.ReservationNotFound(orderId).Type);
    }
}
