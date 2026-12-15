using ModularMonolith.Common.EventBus;

namespace ModularMonolith.Modules.Inventory.Contracts;

public sealed record LowStockDetectedIntegrationEvent(
    Guid Id,
    DateTime OccurredOnUtc,
    Guid ProductId,
    string Sku,
    string ProductName,
    int AvailableQuantity,
    int ReorderThreshold) : IntegrationEvent(Id, OccurredOnUtc);
