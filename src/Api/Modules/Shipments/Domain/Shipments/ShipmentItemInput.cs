namespace ModularMonolith.Modules.Shipments.Domain.Shipments;

public sealed record ShipmentItemInput(
    Guid ProductId,
    string Sku,
    string ProductName,
    int Quantity);
