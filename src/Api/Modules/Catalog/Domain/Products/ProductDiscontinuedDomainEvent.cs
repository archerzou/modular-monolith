using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Catalog.Domain.Products;

public sealed record ProductDiscontinuedDomainEvent(Guid ProductId, string Sku) : DomainEvent;
