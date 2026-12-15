namespace ModularMonolith.Modules.Orders.Contracts;

public sealed record OrderLineItemContract(
    Guid ProductId,
    string Sku,
    string ProductName,
    int Quantity,
    decimal UnitPrice);
