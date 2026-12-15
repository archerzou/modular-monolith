namespace ModularMonolith.Modules.Catalog.Contracts;

public sealed record ProductSnapshot(
    Guid ProductId,
    string Sku,
    string Name,
    decimal UnitPrice,
    string Currency,
    int WeightGrams);

public interface ICatalogPublicApi
{
    Task<IReadOnlyDictionary<Guid, ProductSnapshot>> GetActiveProductsByIdsAsync(
        IReadOnlyCollection<Guid> productIds,
        CancellationToken cancellationToken = default);
}
