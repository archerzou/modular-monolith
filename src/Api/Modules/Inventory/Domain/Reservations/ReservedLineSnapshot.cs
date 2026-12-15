namespace ModularMonolith.Modules.Inventory.Domain.Reservations;

public sealed record ReservedLineSnapshot(
    Guid ProductId,
    string Sku,
    string ProductName,
    int Quantity);
