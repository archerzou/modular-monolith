using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Inventory.Domain.Reservations;

public sealed record OrderStockRejectedDomainEvent(
    Guid OrderId,
    string OrderNumber,
    string Reason) : DomainEvent;
