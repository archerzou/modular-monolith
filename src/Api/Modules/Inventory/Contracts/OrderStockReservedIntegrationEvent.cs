using ModularMonolith.Common.EventBus;

namespace ModularMonolith.Modules.Inventory.Contracts;

public sealed record OrderStockReservedIntegrationEvent(
    Guid Id,
    DateTime OccurredOnUtc,
    Guid OrderId,
    string OrderNumber,
    string RecipientName,
    string ShippingStreet,
    string ShippingCity,
    string ShippingCountry,
    string ShippingPostalCode,
    IReadOnlyCollection<ReservedOrderLineContract> ReservedItems,
    Guid? CustomerId = null) : IntegrationEvent(Id, OccurredOnUtc);
