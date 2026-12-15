namespace ModularMonolith.Modules.Orders.Domain.Orders;

public sealed record OrderLineSnapshot(
    Guid ProductId,
    string Sku,
    string ProductName,
    int Quantity,
    decimal UnitPrice);
