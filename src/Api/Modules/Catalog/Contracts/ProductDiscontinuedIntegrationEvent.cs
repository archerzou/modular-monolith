using ModularMonolith.Common.EventBus;

namespace ModularMonolith.Modules.Catalog.Contracts;

public sealed record ProductDiscontinuedIntegrationEvent(
    Guid Id,
    DateTime OccurredOnUtc,
    Guid ProductId,
    string Sku) : IntegrationEvent(Id, OccurredOnUtc);
