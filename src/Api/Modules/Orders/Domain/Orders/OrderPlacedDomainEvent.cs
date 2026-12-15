using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Orders.Domain.Orders;

public sealed record OrderPlacedDomainEvent(
    Guid OrderId,
    string OrderNumber,
    Guid CustomerId,
    string CustomerName,
    string CustomerEmail,
    string ShippingStreet,
    string ShippingCity,
    string ShippingCountry,
    string ShippingPostalCode,
    IReadOnlyCollection<OrderLineSnapshot> Items,
    string? RecipientName = null) : DomainEvent;
