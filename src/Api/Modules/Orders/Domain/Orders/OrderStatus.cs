namespace ModularMonolith.Modules.Orders.Domain.Orders;

public enum OrderStatus
{
    PendingStock = 0,
    Confirmed = 1,
    Shipped = 2,
    Delivered = 3,
    StockRejected = 4,
    Cancelled = 5
}
