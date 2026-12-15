using ModularMonolith.Common.Database;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.Outbox;
using ModularMonolith.Modules.Catalog.Domain.Categories;
using ModularMonolith.Modules.Catalog.Domain.Products;

namespace ModularMonolith.Modules.Catalog.Database;

/// <summary>The catalog module's write side: hand-written SQL against the <c>catalog</c> schema on the request's <see cref="DbSession"/>.</summary>
internal sealed class CatalogDb(DbSession session, ModuleOutbox<CatalogDbContext> outbox)
{
    public DbSession Session => session;

    public async Task<bool> CategoryExistsAsync(Guid categoryId, CancellationToken cancellationToken) =>
        await session.ExecuteScalarAsync<bool>(
            "SELECT EXISTS (SELECT 1 FROM catalog.categories WHERE id = @categoryId)",
            new { categoryId },
            cancellationToken);

    public async Task<bool> CategorySlugExistsAsync(string slug, CancellationToken cancellationToken) =>
        await session.ExecuteScalarAsync<bool>(
            "SELECT EXISTS (SELECT 1 FROM catalog.categories WHERE slug = @slug)",
            new { slug },
            cancellationToken);

    public async Task<bool> SkuExistsAsync(string sku, CancellationToken cancellationToken) =>
        await session.ExecuteScalarAsync<bool>(
            "SELECT EXISTS (SELECT 1 FROM catalog.products WHERE sku = @sku)",
            new { sku },
            cancellationToken);

    public Task InsertCategoryAsync(Category category, CancellationToken cancellationToken) =>
        session.ExecuteAsync(
            """
            INSERT INTO catalog.categories (id, slug, name, description, created_at_utc)
            VALUES (@Id, @Slug, @Name, @Description, @CreatedAtUtc)
            """,
            new { category.Id, category.Slug, category.Name, category.Description, category.CreatedAtUtc },
            cancellationToken);

    public Task<Product?> GetProductForUpdateAsync(Guid productId, CancellationToken cancellationToken) =>
        session.QuerySingleOrDefaultAsync<Product>(
            """
            SELECT id, category_id, sku, name, description, unit_price, currency, weight_grams, status,
                   created_at_utc, updated_at_utc
            FROM catalog.products
            WHERE id = @productId
            FOR UPDATE
            """,
            new { productId },
            cancellationToken);

    public async Task InsertProductAsync(Product product, CancellationToken cancellationToken)
    {
        await session.ExecuteAsync(
            """
            INSERT INTO catalog.products (
                id, category_id, sku, name, description, unit_price, currency, weight_grams, status,
                created_at_utc, updated_at_utc)
            VALUES (
                @Id, @CategoryId, @Sku, @Name, @Description, @UnitPrice, @Currency, @WeightGrams, @Status,
                @CreatedAtUtc, @UpdatedAtUtc)
            """,
            new
            {
                product.Id,
                product.CategoryId,
                product.Sku,
                product.Name,
                product.Description,
                product.UnitPrice,
                product.Currency,
                product.WeightGrams,
                Status = product.Status.ToString(),
                product.CreatedAtUtc,
                product.UpdatedAtUtc
            },
            cancellationToken);

        await outbox.AddAsync(session, cancellationToken, product);
    }

    public async Task UpdateProductAsync(Product product, CancellationToken cancellationToken)
    {
        await session.ExecuteAsync(
            """
            UPDATE catalog.products
            SET name = @Name, description = @Description, unit_price = @UnitPrice, weight_grams = @WeightGrams,
                status = @Status, updated_at_utc = @UpdatedAtUtc
            WHERE id = @Id
            """,
            new
            {
                product.Id,
                product.Name,
                product.Description,
                product.UnitPrice,
                product.WeightGrams,
                Status = product.Status.ToString(),
                product.UpdatedAtUtc
            },
            cancellationToken);

        await outbox.AddAsync(session, cancellationToken, product);
    }

    /// <summary>
    /// Loads the product with a row lock, applies <paramref name="change"/> and writes it back when it succeeds.
    /// </summary>
    public Task<Result> ChangeProductAsync(
        Guid productId,
        Func<Product, Result> change,
        CancellationToken cancellationToken) =>
        session.InTransactionAsync(
            async () =>
            {
                Product? product = await GetProductForUpdateAsync(productId, cancellationToken);
                if (product is null)
                {
                    return Result.Failure(CatalogErrors.ProductNotFound(productId));
                }

                Result result = change(product);
                if (result.IsFailure)
                {
                    return result;
                }

                await UpdateProductAsync(product, cancellationToken);
                return Result.Success();
            },
            cancellationToken);
}
