using ModularMonolith.Common.EventBus;

namespace ModularMonolith.Modules.Catalog.Contracts;

public sealed record ProductPriceUpdatedIntegrationEvent(
    Guid Id,
    DateTime OccurredOnUtc,
    Guid ProductId,
    string Sku,
    decimal PreviousUnitPrice,
    decimal NewUnitPrice,
    string Currency) : IntegrationEvent(Id, OccurredOnUtc);
