using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Shipments.Domain.Shipments;

/// <summary>The shipment left Pending (picking, packing or a direct dispatch), so its order can no longer be cancelled.</summary>
public sealed record ShipmentFulfilmentStartedDomainEvent(
    Guid ShipmentId,
    string ShipmentNumber,
    Guid OrderId) : DomainEvent;
