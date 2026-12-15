namespace ModularMonolith.Modules.Shipments.Domain.Shipments;

public enum ShipmentStatus
{
    Pending = 0,
    Picking = 1,
    Packed = 2,
    Dispatched = 3,
    Delivered = 4,
    Cancelled = 5
}
