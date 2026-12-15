using ModularMonolith.Common.EventBus;

namespace ModularMonolith.Modules.Inventory.Contracts;

public sealed record OrderStockRejectedIntegrationEvent(
    Guid Id,
    DateTime OccurredOnUtc,
    Guid OrderId,
    string OrderNumber,
    string Reason) : IntegrationEvent(Id, OccurredOnUtc);
