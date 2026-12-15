using ModularMonolith.Common.Domain;
using ModularMonolith.Modules.Catalog.Domain.Products;
using ModularMonolith.Modules.Inventory.Domain.Stock;
using ModularMonolith.Modules.Orders.Domain.Orders;
using ModularMonolith.Modules.Shipments.Domain.Shipments;
using Xunit;

namespace ModularMonolith.UnitTests.Domain;

public sealed class DomainInvariantsTests
{
    private static readonly DateTime Now = new(2026, 12, 2, 10, 0, 0, DateTimeKind.Utc);

    [Fact]
    public void Product_Lifecycle_EnforcesPriceAndDiscontinueInvariants()
    {
        Result<Product> zeroPrice = Product.CreateDraft(
            Guid.NewGuid(),
            "sku-1",
            "Server Node",
            "Desc",
            0m,
            "USD",
            1000,
            Now);
        Assert.True(zeroPrice.IsFailure);

        Product product = Product.CreateDraft(
            Guid.NewGuid(),
            "srv-01",
            "Server Node",
            "Desc",
            1500m,
            "usd",
            5000,
            Now).ValueOrThrow;

        Assert.Equal("SRV-01", product.Sku);
        Assert.Equal(ProductStatus.Draft, product.Status);

        Assert.True(product.Publish(Now).IsSuccess);
        Assert.Equal(ProductStatus.Active, product.Status);
        Assert.Contains(product.DomainEvents, e => e is ProductPublishedDomainEvent);

        product.ClearDomainEvents();
        Assert.True(product.UpdatePrice(1650m, Now).IsSuccess);
        Assert.Contains(product.DomainEvents, e => e is ProductPriceUpdatedDomainEvent);

        Assert.True(product.Discontinue(Now).IsSuccess);
        Assert.Equal(ProductStatus.Discontinued, product.Status);

        // Cannot republish or reprice discontinued SKU
        Assert.True(product.Publish(Now).IsFailure);
        Assert.True(product.UpdatePrice(1800m, Now).IsFailure);
    }

    [Fact]
    public void StockItem_ReserveReleaseAndDispatch_MaintainsExactQuantitiesAndLowStockSignal()
    {
        (StockItem item, _) = StockItem.Provision(Guid.NewGuid(), "GPU-01", "Tensor Card", 5, 2, Now);

        // Reserve 3 -> Available drops from 5 to 2 (at reorder threshold 2 -> raises LowStockDetectedDomainEvent)
        Result<StockMovement> reserve = item.Reserve(3, "ORD-1001", Now);
        Assert.True(reserve.IsSuccess);
        Assert.Equal(5, item.QuantityOnHand);
        Assert.Equal(3, item.QuantityReserved);
        Assert.Equal(2, item.AvailableQuantity);
        Assert.Contains(item.DomainEvents, e => e is LowStockDetectedDomainEvent);

        // Attempting to reserve 3 more fails with Conflict
        Result<StockMovement> overReserve = item.Reserve(3, "ORD-1002", Now);
        Assert.True(overReserve.IsFailure);
        Assert.Equal(ErrorType.Conflict, overReserve.Error.Type);

        // Commit dispatch of 2 units -> OnHand = 3, Reserved = 1, Available = 2
        item.CommitDispatch(2, "SHP-1001", Now);
        Assert.Equal(3, item.QuantityOnHand);
        Assert.Equal(1, item.QuantityReserved);
        Assert.Equal(2, item.AvailableQuantity);

        // Release remaining 1 reserved unit -> OnHand = 3, Reserved = 0, Available = 3
        item.ReleaseReservation(1, "ORD-1001", Now);
        Assert.Equal(3, item.QuantityOnHand);
        Assert.Equal(0, item.QuantityReserved);
        Assert.Equal(3, item.AvailableQuantity);
    }

    [Fact]
    public void Order_And_Shipment_PreventCancellationAfterDispatch()
    {
        Order order = Order.Create(
            Guid.NewGuid(),
            "Liam Buyer",
            "buyer@example.com",
            "100 Market St",
            "San Francisco",
            "USA",
            "94105",
            "USD",
            [new OrderLineSnapshot(Guid.NewGuid(), "SRV-1", "Blade", 2, 1000m)],
            Now).ValueOrThrow;

        Assert.Equal(2000m, order.TotalAmount);
        Assert.Equal(OrderStatus.PendingStock, order.Status);

        order.ConfirmStock(Now);
        Assert.Equal(OrderStatus.Confirmed, order.Status);

        order.MarkShipped("DHL", "TRK-999", Now);
        Assert.Equal(OrderStatus.Shipped, order.Status);

        // Cannot cancel once shipped!
        Result cancelAfterShip = order.Cancel("Too late", Now);
        Assert.True(cancelAfterShip.IsFailure);
        Assert.Equal(ErrorType.Conflict, cancelAfterShip.Error.Type);

        Shipment shipment = Shipment.Create(
            order.Id,
            order.OrderNumber,
            "Liam Buyer",
            "100 Market St",
            "San Francisco",
            "USA",
            "94105",
            [new ShipmentItemInput(Guid.NewGuid(), "SRV-1", "Blade", 2)],
            Now);

        Assert.True(shipment.StartPicking(Now).IsSuccess);
        Assert.True(shipment.MarkPacked(Now).IsSuccess);
        Assert.True(shipment.Dispatch("DHL", "TRK-999", Now).IsSuccess);

        Result cancelDispatchedShipment = shipment.CancelBeforeDispatch(Now);
        Assert.True(cancelDispatchedShipment.IsFailure);

        Assert.True(shipment.ConfirmDelivery(Now).IsSuccess);
        Assert.Equal(ShipmentStatus.Delivered, shipment.Status);
    }

    [Fact]
    public void Result_CSharp15Union_SupportsExhaustiveSwitchAndIUnionContract()
    {
        Guid orderId = Guid.NewGuid();
        Result<Guid> okResult = orderId;
        Result<Guid> failResult = Error.Conflict("Orders.Duplicate", "Duplicate order.");

        Assert.IsAssignableFrom<System.Runtime.CompilerServices.IUnion>(okResult);

        string matchedOk = okResult switch
        {
            Guid id => $"ok:{id}",
            Error err => $"err:{err.Code}"
        };
        string matchedErr = failResult switch
        {
            Guid id => $"ok:{id}",
            Error err => $"err:{err.Code}"
        };

        Assert.Equal($"ok:{orderId}", matchedOk);
        Assert.Equal("err:Orders.Duplicate", matchedErr);

        Result unitFromGeneric = failResult;
        string matchedUnit = unitFromGeneric switch
        {
            Ok => "ok",
            Error err => err.Code
        };
        Assert.Equal("Orders.Duplicate", matchedUnit);
    }
}
