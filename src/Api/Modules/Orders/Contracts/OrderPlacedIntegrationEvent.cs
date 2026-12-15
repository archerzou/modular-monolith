using ModularMonolith.Common.EventBus;

namespace ModularMonolith.Modules.Orders.Contracts;

public sealed record OrderPlacedIntegrationEvent(
    Guid Id,
    DateTime OccurredOnUtc,
    Guid OrderId,
    string OrderNumber,
    Guid CustomerId,
    string CustomerName,
    string CustomerEmail,
    string ShippingStreet,
    string ShippingCity,
    string ShippingCountry,
    string ShippingPostalCode,
    IReadOnlyCollection<OrderLineItemContract> Items,
    string? RecipientName = null) : IntegrationEvent(Id, OccurredOnUtc);
