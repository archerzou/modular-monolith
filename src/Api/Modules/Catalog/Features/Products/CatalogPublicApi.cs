using ModularMonolith.Common.Database;
using ModularMonolith.Modules.Catalog.Contracts;
using ModularMonolith.Modules.Catalog.Database;
using ModularMonolith.Modules.Catalog.Domain.Products;

namespace ModularMonolith.Modules.Catalog.Features.Products;

internal sealed class CatalogPublicApi(DbSession session) : ICatalogPublicApi
{
    public async Task<IReadOnlyDictionary<Guid, ProductSnapshot>> GetActiveProductsByIdsAsync(
        IReadOnlyCollection<Guid> productIds,
        CancellationToken cancellationToken = default)
    {
        if (productIds.Count == 0)
        {
            return new Dictionary<Guid, ProductSnapshot>();
        }

        // Runs on the caller's session: placing an order reads the catalog on the connection it already holds.
        List<ProductSnapshot> activeProducts = await session.QueryAsync<ProductSnapshot>(
            """
            SELECT id AS ProductId, sku AS Sku, name AS Name, unit_price AS UnitPrice, currency AS Currency,
                   weight_grams AS WeightGrams
            FROM catalog.products
            WHERE id = ANY(@productIds) AND status = 'Active'
            """,
            new { productIds = productIds.ToArray() },
            cancellationToken);

        return activeProducts.ToDictionary(p => p.ProductId);
    }
}
