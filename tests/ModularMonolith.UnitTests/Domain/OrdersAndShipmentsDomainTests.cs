using ModularMonolith.Common.Domain;
using ModularMonolith.Modules.Orders.Domain.Customers;
using ModularMonolith.Modules.Orders.Domain.Orders;
using ModularMonolith.Modules.Orders.Features.Orders;
using ModularMonolith.Modules.Shipments.Domain.Shipments;
using Xunit;

namespace ModularMonolith.UnitTests.Domain;

public sealed class OrdersAndShipmentsDomainTests
{
    private static readonly DateTime Now = new(2026, 12, 3, 12, 0, 0, DateTimeKind.Utc);

    [Fact]
    public void FallbackCustomerName_IsCutToTheColumnWidthInWholeCharacters()
    {
        const int max = PlaceOrderCommandHandler.FallbackCustomerNameMaxLength;

        Assert.Equal("Short name", PlaceOrderCommandHandler.TruncateToCharacters("Short name", max));
        Assert.Equal(new string('a', max), PlaceOrderCommandHandler.TruncateToCharacters(new string('a', max + 50), max));

        string emoji = string.Concat(Enumerable.Repeat("\U0001F600", max + 1));
        string cut = PlaceOrderCommandHandler.TruncateToCharacters(emoji, max);
        Assert.Equal(max, cut.EnumerateRunes().Count());
        Assert.Equal(max * 2, cut.Length);
    }

    [Fact]
    public void Customer_And_Order_CoverAllStateGuardsAndErrors()
    {
        Customer customer = Customer.Create(Guid.NewGuid(), "Buyer@Example.COM", "Liam", "O'Connor", Now);
        Assert.Equal("buyer@example.com", customer.Email);
        Assert.Equal("Liam O'Connor", customer.FullName);

        customer.UpdateName(" William ", " Connor ");
        Assert.Equal("William Connor", customer.FullName);

        // Empty lines rejected
        Result<Order> empty = Order.Create(
            customer.Id, customer.FullName, customer.Email,
            "1 St", "Austin", "USA", "78701", "USD", [], Now);
        Assert.True(empty.IsFailure);
        Assert.Equal(OrderErrors.EmptyOrder, empty.Error);

        Order order = Order.Create(
            customer.Id, customer.FullName, customer.Email,
            "1 St", "Austin", "USA", "78701", "usd",
            [new OrderLineSnapshot(Guid.NewGuid(), "SKU-1", "Switch", 2, 100m)],
            Now, recipientName: "  Receiving Desk  ").ValueOrThrow;

        OrderPlacedDomainEvent placed = Assert.IsType<OrderPlacedDomainEvent>(Assert.Single(order.DomainEvents));
        Assert.Equal(customer.Id, placed.CustomerId);
        Assert.Equal(customer.FullName, placed.CustomerName);
        Assert.Equal("Receiving Desk", placed.RecipientName);

        Assert.Single(order.Items);
        Assert.Equal("USD", order.Currency);

        // ConfirmStock transitions once; second call and RejectNoStock are no-ops
        order.ConfirmStock(Now.AddMinutes(2));
        Assert.Equal(OrderStatus.Confirmed, order.Status);
        order.ConfirmStock(Now.AddMinutes(3));
        order.RejectNoStock("Too late", Now.AddMinutes(4));
        Assert.Equal(OrderStatus.Confirmed, order.Status);

        // Cancel with blank reason sets default reason
        Assert.True(order.Cancel("   ", Now.AddMinutes(5)).IsSuccess);
        Assert.Equal(OrderStatus.Cancelled, order.Status);
        Assert.Equal("Customer requested cancellation", order.CancellationReason);

        // MarkShipped and MarkDelivered are no-ops on Cancelled
        order.MarkShipped("DHL", "TRK-1", Now.AddMinutes(6));
        order.MarkDelivered(Now.AddMinutes(7));
        Assert.Equal(OrderStatus.Cancelled, order.Status);

        // Error factories
        Guid oid = Guid.NewGuid();
        Assert.Equal(ErrorType.NotFound, OrderErrors.NotFound(oid).Type);
        Assert.Equal(ErrorType.NotFound, OrderErrors.CustomerNotFound(oid).Type);
        Assert.Equal(ErrorType.Problem, OrderErrors.ProductUnavailable(oid).Type);
        Assert.Equal(ErrorType.Problem, OrderErrors.MixedCurrenciesNotSupported.Type);
        Assert.Equal(ErrorType.Conflict, OrderErrors.CannotCancelInStatus(OrderStatus.Delivered).Type);
    }

    [Fact]
    public void Order_DeliveredBeforeDispatched_EndsDeliveredWithCarrierAndTrackingCode()
    {
        Order order = NewOrder();
        order.ConfirmStock(Now.AddMinutes(1));

        order.MarkDelivered(Now.AddMinutes(2));
        Assert.Equal(OrderStatus.Delivered, order.Status);
        Assert.Null(order.Carrier);

        order.MarkShipped("DHL", "TRK-1", Now.AddMinutes(3));

        Assert.Equal(OrderStatus.Delivered, order.Status);
        Assert.Equal("DHL", order.Carrier);
        Assert.Equal("TRK-1", order.TrackingCode);
        // The saga writes the order back only when the updated timestamp moved.
        Assert.Equal(Now.AddMinutes(3), order.UpdatedAtUtc);
        Assert.Empty(order.DomainEvents);
    }

    [Fact]
    public void Order_DeliveredWhilePendingStock_ThenDispatched_ThenStockConfirmed_EndsDeliveredWithCarrierAndTrackingCode()
    {
        Order order = NewOrder();

        order.MarkDelivered(Now.AddMinutes(1));
        Assert.Equal(OrderStatus.Delivered, order.Status);
        Assert.Equal(Now.AddMinutes(1), order.UpdatedAtUtc);

        order.MarkShipped("UPS", "TRK-2", Now.AddMinutes(2));
        order.ConfirmStock(Now.AddMinutes(3));
        order.RejectNoStock("Too late", Now.AddMinutes(4));

        Assert.Equal(OrderStatus.Delivered, order.Status);
        Assert.Equal("UPS", order.Carrier);
        Assert.Equal("TRK-2", order.TrackingCode);
        Assert.Null(order.RejectionReason);
        Assert.Equal(Now.AddMinutes(2), order.UpdatedAtUtc);
        Assert.Empty(order.DomainEvents);
    }

    [Fact]
    public void Order_DispatchRedeliveredAfterDelivered_KeepsTheFirstCarrierAndTrackingCode()
    {
        Order order = NewOrder();
        order.ConfirmStock(Now.AddMinutes(1));

        order.MarkShipped("DHL", "TRK-1", Now.AddMinutes(2));
        Assert.Equal(OrderStatus.Shipped, order.Status);
        order.MarkDelivered(Now.AddMinutes(3));
        order.MarkShipped("UPS", "TRK-OTHER", Now.AddMinutes(4));

        Assert.Equal(OrderStatus.Delivered, order.Status);
        Assert.Equal("DHL", order.Carrier);
        Assert.Equal("TRK-1", order.TrackingCode);
        Assert.Equal(Now.AddMinutes(3), order.UpdatedAtUtc);

        // A second delivered event is a no-op as well.
        order.MarkDelivered(Now.AddMinutes(5));
        Assert.Equal(Now.AddMinutes(3), order.UpdatedAtUtc);
        Assert.Empty(order.DomainEvents);
    }

    [Fact]
    public void Order_FulfilmentStartedWhilePendingStock_BlocksCancellationAndSurvivesStockConfirmation()
    {
        Order order = NewOrder();

        order.MarkFulfilmentStarted(Now.AddMinutes(1));
        Assert.Equal(OrderStatus.PendingStock, order.Status);
        Assert.Equal(Now.AddMinutes(1), order.FulfilmentStartedAtUtc);
        Assert.Equal(Now.AddMinutes(1), order.UpdatedAtUtc);

        Result cancel = order.Cancel("Changed my mind", Now.AddMinutes(2));
        Assert.True(cancel.IsFailure);
        Assert.Equal(OrderErrors.FulfilmentStarted, cancel.Error);
        Assert.Equal(OrderStatus.PendingStock, order.Status);

        order.ConfirmStock(Now.AddMinutes(3));
        Assert.Equal(OrderStatus.Confirmed, order.Status);
        Assert.Equal(Now.AddMinutes(1), order.FulfilmentStartedAtUtc);

        // A second fulfilment-started event changes nothing.
        order.MarkFulfilmentStarted(Now.AddMinutes(4));
        Assert.Equal(Now.AddMinutes(1), order.FulfilmentStartedAtUtc);
        Assert.Equal(Now.AddMinutes(3), order.UpdatedAtUtc);
        Assert.Empty(order.DomainEvents);
    }

    [Theory]
    [InlineData(OrderStatus.Cancelled)]
    [InlineData(OrderStatus.StockRejected)]
    public void Order_CancelledOrStockRejected_IgnoresAllShipmentEvents(OrderStatus closedStatus)
    {
        Order order = NewOrder();
        if (closedStatus == OrderStatus.Cancelled)
        {
            Assert.True(order.Cancel("Changed my mind", Now.AddMinutes(1)).IsSuccess);
            order.ClearDomainEvents();
        }
        else
        {
            order.RejectNoStock("Out of stock", Now.AddMinutes(1));
        }

        Assert.Equal(closedStatus, order.Status);

        order.MarkFulfilmentStarted(Now.AddMinutes(2));
        order.MarkShipped("DHL", "TRK-1", Now.AddMinutes(3));
        order.MarkDelivered(Now.AddMinutes(4));

        Assert.Equal(closedStatus, order.Status);
        Assert.Null(order.FulfilmentStartedAtUtc);
        Assert.Null(order.Carrier);
        Assert.Null(order.TrackingCode);
        Assert.Equal(Now.AddMinutes(1), order.UpdatedAtUtc);
        Assert.Empty(order.DomainEvents);
    }

    [Fact]
    public void Shipment_CoverAllTransitionGuardsDefaultsAndErrors()
    {
        Shipment shipment = Shipment.Create(
            Guid.NewGuid(),
            "ORD-20261203-AAAAAAAA",
            "Jane Doe",
            "100 Main St",
            "Seattle",
            "USA",
            "98101",
            [new ShipmentItemInput(Guid.NewGuid(), "SKU-1", "Blade", 1)],
            Now);

        Assert.Single(shipment.Items);
        Assert.Equal(ShipmentStatus.Pending, shipment.Status);

        // ConfirmDelivery while Pending fails
        Assert.True(shipment.ConfirmDelivery(Now).IsFailure);

        // StartPicking succeeds once, second call fails
        Assert.True(shipment.StartPicking(Now.AddMinutes(1)).IsSuccess);
        Assert.True(shipment.StartPicking(Now.AddMinutes(2)).IsFailure);

        // MarkPacked succeeds once, second call fails
        Assert.True(shipment.MarkPacked(Now.AddMinutes(3)).IsSuccess);
        Assert.True(shipment.MarkPacked(Now.AddMinutes(4)).IsFailure);

        // Dispatch with empty carrier & null trackingCode fills defaults
        Assert.True(shipment.Dispatch("  ", null, Now.AddMinutes(5)).IsSuccess);
        Assert.Equal("DHL Express", shipment.Carrier);
        Assert.StartsWith("TRK-", shipment.TrackingCode, StringComparison.Ordinal);

        // Dispatch again fails
        Assert.True(shipment.Dispatch("UPS", "123", Now.AddMinutes(6)).IsFailure);

        // ConfirmDelivery succeeds
        Assert.True(shipment.ConfirmDelivery(Now.AddMinutes(7)).IsSuccess);
        Assert.Equal(ShipmentStatus.Delivered, shipment.Status);

        // Cancel idempotency on Pending -> Cancelled -> Cancelled
        Shipment cancellable = Shipment.Create(
            Guid.NewGuid(), "ORD-2", "Bob", "2 St", "NYC", "USA", "10001", [], Now);
        Assert.True(cancellable.CancelBeforeDispatch(Now).IsSuccess);
        Assert.True(cancellable.CancelBeforeDispatch(Now).IsSuccess);
        Assert.Equal(ShipmentStatus.Cancelled, cancellable.Status);

        Assert.Equal(ErrorType.NotFound, ShipmentErrors.NotFound(Guid.NewGuid()).Type);
        Assert.Equal(ErrorType.Conflict, ShipmentErrors.InvalidTransition(ShipmentStatus.Delivered, "cancel").Type);
    }

    private static Order NewOrder()
    {
        Order order = Order.Create(
            Guid.NewGuid(), "Liam Buyer", "buyer@example.com",
            "1 St", "Austin", "USA", "78701", "USD",
            [new OrderLineSnapshot(Guid.NewGuid(), "SKU-1", "Switch", 1, 100m)],
            Now).ValueOrThrow;
        order.ClearDomainEvents();
        return order;
    }
}
