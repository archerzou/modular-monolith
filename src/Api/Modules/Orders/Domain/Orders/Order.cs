using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Orders.Domain.Orders;

public sealed class Order : Entity
{
    private readonly List<OrderItem> _items = [];

    private Order()
    {
        OrderNumber = string.Empty;
        CustomerName = string.Empty;
        CustomerEmail = string.Empty;
        ShippingStreet = string.Empty;
        ShippingCity = string.Empty;
        ShippingCountry = string.Empty;
        ShippingPostalCode = string.Empty;
        Currency = "USD";
    }

    public Guid Id { get; private set; }

    public string OrderNumber { get; private set; }

    public Guid CustomerId { get; private set; }

    public string CustomerName { get; private set; }

    public string CustomerEmail { get; private set; }

    public string ShippingStreet { get; private set; }

    public string ShippingCity { get; private set; }

    public string ShippingCountry { get; private set; }

    public string ShippingPostalCode { get; private set; }

    public string Currency { get; private set; }

    public decimal TotalAmount { get; private set; }

    public OrderStatus Status { get; private set; }

    public string? Carrier { get; private set; }

    public string? TrackingCode { get; private set; }

    public string? RejectionReason { get; private set; }

    public string? CancellationReason { get; private set; }

    /// <summary>Set by a client's Idempotency-Key, so a retried request returns the order it already placed.</summary>
    public string? IdempotencyKey { get; private set; }

    /// <summary>When the warehouse started picking; from then on the order can no longer be cancelled.</summary>
    public DateTime? FulfilmentStartedAtUtc { get; private set; }

    public DateTime CreatedAtUtc { get; private set; }

    public DateTime UpdatedAtUtc { get; private set; }

    public IReadOnlyCollection<OrderItem> Items => _items.AsReadOnly();

    public static Result<Order> Create(
        Guid customerId,
        string customerName,
        string customerEmail,
        string shippingStreet,
        string shippingCity,
        string shippingCountry,
        string shippingPostalCode,
        string currency,
        IReadOnlyCollection<OrderLineSnapshot> lineSnapshots,
        DateTime utcNow,
        string? recipientName = null,
        string? idempotencyKey = null)
    {
        if (lineSnapshots.Count == 0)
        {
            return Result.Failure<Order>(OrderErrors.EmptyOrder);
        }

        Guid orderId = Guid.CreateVersion7();
        // The last 12 hex digits are random in a UUIDv7 (the leading ones encode the timestamp).
        string shortToken = orderId.ToString("N")[^12..].ToUpperInvariant();
        string orderNumber = $"ORD-{utcNow:yyyyMMdd}-{shortToken}";

        Order order = new()
        {
            Id = orderId,
            OrderNumber = orderNumber,
            CustomerId = customerId,
            CustomerName = customerName.Trim(),
            CustomerEmail = customerEmail.Trim().ToLowerInvariant(),
            ShippingStreet = shippingStreet.Trim(),
            ShippingCity = shippingCity.Trim(),
            ShippingCountry = shippingCountry.Trim(),
            ShippingPostalCode = shippingPostalCode.Trim(),
            Currency = currency.Trim().ToUpperInvariant(),
            Status = OrderStatus.PendingStock,
            IdempotencyKey = idempotencyKey,
            CreatedAtUtc = utcNow,
            UpdatedAtUtc = utcNow
        };

        decimal total = 0m;
        foreach (OrderLineSnapshot line in lineSnapshots)
        {
            OrderItem item = OrderItem.Create(
                orderId,
                line.ProductId,
                line.Sku,
                line.ProductName,
                line.Quantity,
                line.UnitPrice);

            order._items.Add(item);
            total += item.LineTotal;
        }

        order.TotalAmount = decimal.Round(total, 2);

        order.Raise(new OrderPlacedDomainEvent(
            order.Id,
            order.OrderNumber,
            order.CustomerId,
            order.CustomerName,
            order.CustomerEmail,
            order.ShippingStreet,
            order.ShippingCity,
            order.ShippingCountry,
            order.ShippingPostalCode,
            lineSnapshots,
            string.IsNullOrWhiteSpace(recipientName) ? order.CustomerName : recipientName.Trim()));

        return order;
    }

    public void ConfirmStock(DateTime utcNow)
    {
        if (Status != OrderStatus.PendingStock)
        {
            return;
        }

        Status = OrderStatus.Confirmed;
        UpdatedAtUtc = utcNow;
    }

    public void RejectNoStock(string reason, DateTime utcNow)
    {
        if (Status != OrderStatus.PendingStock)
        {
            return;
        }

        Status = OrderStatus.StockRejected;
        RejectionReason = reason;
        UpdatedAtUtc = utcNow;
    }

    public Result Cancel(string reason, DateTime utcNow)
    {
        if (Status is not (OrderStatus.PendingStock or OrderStatus.Confirmed))
        {
            return Result.Failure(OrderErrors.CannotCancelInStatus(Status));
        }

        if (FulfilmentStartedAtUtc is not null)
        {
            return Result.Failure(OrderErrors.FulfilmentStarted);
        }

        string cleanReason = string.IsNullOrWhiteSpace(reason) ? "Customer requested cancellation" : reason.Trim();
        Status = OrderStatus.Cancelled;
        CancellationReason = cleanReason;
        UpdatedAtUtc = utcNow;

        Raise(new OrderCancelledDomainEvent(Id, OrderNumber, cleanReason));
        return Result.Success();
    }

    public void MarkFulfilmentStarted(DateTime utcNow)
    {
        // A shipment exists only after stock was reserved, so picking can start before this module has handled
        // order-stock-reserved: PendingStock is accepted too, and the order stops being cancellable.
        if (Status is not (OrderStatus.PendingStock or OrderStatus.Confirmed) || FulfilmentStartedAtUtc is not null)
        {
            return;
        }

        FulfilmentStartedAtUtc = utcNow;
        UpdatedAtUtc = utcNow;
    }

    public void MarkShipped(string carrier, string trackingCode, DateTime utcNow)
    {
        if (Status is OrderStatus.Cancelled or OrderStatus.StockRejected)
        {
            return;
        }

        if (Status == OrderStatus.Delivered)
        {
            // shipment-delivered can be handled before shipment-dispatched: the order stays Delivered and only
            // takes the carrier and tracking code it never got. A redelivered dispatch changes nothing.
            if (Carrier is null)
            {
                Carrier = carrier;
                TrackingCode = trackingCode;
                UpdatedAtUtc = utcNow;
            }

            return;
        }

        Status = OrderStatus.Shipped;
        Carrier = carrier;
        TrackingCode = trackingCode;
        UpdatedAtUtc = utcNow;
    }

    public void MarkDelivered(DateTime utcNow)
    {
        // A delivered shipment implies reserved stock, so PendingStock (order-stock-reserved not handled yet) is
        // accepted like Confirmed (shipment-dispatched not handled yet).
        if (Status is not (OrderStatus.PendingStock or OrderStatus.Confirmed or OrderStatus.Shipped))
        {
            return;
        }

        Status = OrderStatus.Delivered;
        UpdatedAtUtc = utcNow;
    }
}
