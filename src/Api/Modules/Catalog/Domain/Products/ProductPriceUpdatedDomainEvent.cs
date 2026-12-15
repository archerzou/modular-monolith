using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Catalog.Domain.Products;

public sealed record ProductPriceUpdatedDomainEvent(
    Guid ProductId,
    string Sku,
    decimal PreviousUnitPrice,
    decimal NewUnitPrice,
    string Currency) : DomainEvent;
