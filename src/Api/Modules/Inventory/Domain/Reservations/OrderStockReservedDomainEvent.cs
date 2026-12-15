using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Inventory.Domain.Reservations;

public sealed record OrderStockReservedDomainEvent(
    Guid OrderId,
    string OrderNumber,
    string RecipientName,
    string ShippingStreet,
    string ShippingCity,
    string ShippingCountry,
    string ShippingPostalCode,
    IReadOnlyCollection<ReservedLineSnapshot> ReservedItems,
    Guid? CustomerId = null) : DomainEvent;
