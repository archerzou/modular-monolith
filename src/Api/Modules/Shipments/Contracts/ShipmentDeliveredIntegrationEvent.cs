using ModularMonolith.Common.EventBus;

namespace ModularMonolith.Modules.Shipments.Contracts;

public sealed record ShipmentDeliveredIntegrationEvent(
    Guid Id,
    DateTime OccurredOnUtc,
    Guid ShipmentId,
    string ShipmentNumber,
    Guid OrderId,
    DateTime DeliveredAtUtc) : IntegrationEvent(Id, OccurredOnUtc);
