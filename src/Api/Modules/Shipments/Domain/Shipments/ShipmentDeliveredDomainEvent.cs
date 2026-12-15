using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Shipments.Domain.Shipments;

public sealed record ShipmentDeliveredDomainEvent(
    Guid ShipmentId,
    string ShipmentNumber,
    Guid OrderId,
    DateTime DeliveredAtUtc) : DomainEvent;
