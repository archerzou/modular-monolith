namespace ModularMonolith.Modules.Inventory.Contracts;

public sealed record ReservedOrderLineContract(
    Guid ProductId,
    string Sku,
    string ProductName,
    int Quantity);
