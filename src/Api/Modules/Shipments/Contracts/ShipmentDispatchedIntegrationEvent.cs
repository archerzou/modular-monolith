using ModularMonolith.Common.EventBus;

namespace ModularMonolith.Modules.Shipments.Contracts;

public sealed record ShipmentDispatchedIntegrationEvent(
    Guid Id,
    DateTime OccurredOnUtc,
    Guid ShipmentId,
    string ShipmentNumber,
    Guid OrderId,
    string Carrier,
    string TrackingCode) : IntegrationEvent(Id, OccurredOnUtc);
