using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Catalog.Domain.Products;

public sealed record ProductPublishedDomainEvent(
    Guid ProductId,
    string Sku,
    string Name,
    decimal UnitPrice,
    string Currency) : DomainEvent;
