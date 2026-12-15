using ModularMonolith.Common.EventBus;

namespace ModularMonolith.Modules.Shipments.Contracts;

/// <summary>The warehouse started working on a shipment; Orders stops accepting cancellations for its order.</summary>
public sealed record ShipmentFulfilmentStartedIntegrationEvent(
    Guid Id,
    DateTime OccurredOnUtc,
    Guid ShipmentId,
    string ShipmentNumber,
    Guid OrderId) : IntegrationEvent(Id, OccurredOnUtc);
