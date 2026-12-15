using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Shipments.Domain.Shipments;

public sealed class Shipment : Entity
{
    private readonly List<ShipmentItem> _items = [];

    private Shipment()
    {
        ShipmentNumber = string.Empty;
        OrderNumber = string.Empty;
        RecipientName = string.Empty;
        ShippingStreet = string.Empty;
        ShippingCity = string.Empty;
        ShippingCountry = string.Empty;
        ShippingPostalCode = string.Empty;
    }

    public Guid Id { get; private set; }

    public string ShipmentNumber { get; private set; }

    public Guid OrderId { get; private set; }

    public Guid? CustomerId { get; private set; }

    public string OrderNumber { get; private set; }

    public string RecipientName { get; private set; }

    public string ShippingStreet { get; private set; }

    public string ShippingCity { get; private set; }

    public string ShippingCountry { get; private set; }

    public string ShippingPostalCode { get; private set; }

    public ShipmentStatus Status { get; private set; }

    public string? Carrier { get; private set; }

    public string? TrackingCode { get; private set; }

    public DateTime CreatedAtUtc { get; private set; }

    public DateTime UpdatedAtUtc { get; private set; }

    public DateTime? DispatchedAtUtc { get; private set; }

    public DateTime? DeliveredAtUtc { get; private set; }

    public IReadOnlyCollection<ShipmentItem> Items => _items.AsReadOnly();

    public static Shipment Create(
        Guid orderId,
        string orderNumber,
        string recipientName,
        string shippingStreet,
        string shippingCity,
        string shippingCountry,
        string shippingPostalCode,
        IReadOnlyCollection<ShipmentItemInput> items,
        DateTime utcNow,
        Guid? customerId = null)
    {
        Guid id = Guid.CreateVersion7();
        // The last 12 hex digits are random in a UUIDv7 (the leading ones encode the timestamp).
        string token = id.ToString("N")[^12..].ToUpperInvariant();
        string shipmentNumber = $"SHP-{utcNow:yyyyMMdd}-{token}";

        Shipment shipment = new()
        {
            Id = id,
            ShipmentNumber = shipmentNumber,
            OrderId = orderId,
            CustomerId = customerId,
            OrderNumber = orderNumber,
            RecipientName = recipientName,
            ShippingStreet = shippingStreet,
            ShippingCity = shippingCity,
            ShippingCountry = shippingCountry,
            ShippingPostalCode = shippingPostalCode,
            Status = ShipmentStatus.Pending,
            CreatedAtUtc = utcNow,
            UpdatedAtUtc = utcNow
        };

        foreach (ShipmentItemInput item in items)
        {
            shipment._items.Add(ShipmentItem.Create(
                id,
                item.ProductId,
                item.Sku,
                item.ProductName,
                item.Quantity));
        }

        return shipment;
    }

    public Result StartPicking(DateTime utcNow)
    {
        if (Status != ShipmentStatus.Pending)
        {
            return Result.Failure(ShipmentErrors.InvalidTransition(Status, "start-picking"));
        }

        StartFulfilment();
        Status = ShipmentStatus.Picking;
        UpdatedAtUtc = utcNow;
        return Result.Success();
    }

    public Result MarkPacked(DateTime utcNow)
    {
        if (Status is not (ShipmentStatus.Pending or ShipmentStatus.Picking))
        {
            return Result.Failure(ShipmentErrors.InvalidTransition(Status, "mark-packed"));
        }

        StartFulfilment();
        Status = ShipmentStatus.Packed;
        UpdatedAtUtc = utcNow;
        return Result.Success();
    }

    private void StartFulfilment()
    {
        if (Status == ShipmentStatus.Pending)
        {
            Raise(new ShipmentFulfilmentStartedDomainEvent(Id, ShipmentNumber, OrderId));
        }
    }

    public Result Dispatch(string carrier, string? trackingCode, DateTime utcNow)
    {
        if (Status is not (ShipmentStatus.Pending or ShipmentStatus.Picking or ShipmentStatus.Packed))
        {
            return Result.Failure(ShipmentErrors.InvalidTransition(Status, "dispatch"));
        }

        string cleanCarrier = string.IsNullOrWhiteSpace(carrier) ? "DHL Express" : carrier.Trim();
        string resolvedTracking = string.IsNullOrWhiteSpace(trackingCode)
            ? $"TRK-{Id.ToString("N")[^12..].ToUpperInvariant()}"
            : trackingCode.Trim().ToUpperInvariant();

        StartFulfilment();
        Status = ShipmentStatus.Dispatched;
        Carrier = cleanCarrier;
        TrackingCode = resolvedTracking;
        DispatchedAtUtc = utcNow;
        UpdatedAtUtc = utcNow;

        Raise(new ShipmentDispatchedDomainEvent(Id, ShipmentNumber, OrderId, Carrier, TrackingCode));
        return Result.Success();
    }

    public Result ConfirmDelivery(DateTime utcNow)
    {
        if (Status != ShipmentStatus.Dispatched)
        {
            return Result.Failure(ShipmentErrors.InvalidTransition(Status, "confirm-delivery"));
        }

        Status = ShipmentStatus.Delivered;
        DeliveredAtUtc = utcNow;
        UpdatedAtUtc = utcNow;

        Raise(new ShipmentDeliveredDomainEvent(Id, ShipmentNumber, OrderId, utcNow));
        return Result.Success();
    }

    public Result CancelBeforeDispatch(DateTime utcNow)
    {
        if (Status == ShipmentStatus.Cancelled)
        {
            return Result.Success();
        }

        if (Status is ShipmentStatus.Dispatched or ShipmentStatus.Delivered)
        {
            return Result.Failure(ShipmentErrors.InvalidTransition(Status, "cancel"));
        }

        Status = ShipmentStatus.Cancelled;
        UpdatedAtUtc = utcNow;
        return Result.Success();
    }
}
