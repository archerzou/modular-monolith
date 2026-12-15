using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Inventory.Domain.Stock;

public sealed record LowStockDetectedDomainEvent(
    Guid ProductId,
    string Sku,
    string ProductName,
    int AvailableQuantity,
    int ReorderThreshold) : DomainEvent;
