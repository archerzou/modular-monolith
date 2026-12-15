using ModularMonolith.Common.EventBus;

namespace ModularMonolith.Modules.Orders.Contracts;

public sealed record OrderCancelledIntegrationEvent(
    Guid Id,
    DateTime OccurredOnUtc,
    Guid OrderId,
    string OrderNumber,
    string Reason) : IntegrationEvent(Id, OccurredOnUtc);
