using ModularMonolith.Common.EventBus;

namespace ModularMonolith.Modules.Catalog.Contracts;

public sealed record ProductPublishedIntegrationEvent(
    Guid Id,
    DateTime OccurredOnUtc,
    Guid ProductId,
    string Sku,
    string Name,
    decimal UnitPrice,
    string Currency) : IntegrationEvent(Id, OccurredOnUtc);
