using System.Data.Common;
using Dapper;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Npgsql;
using ModularMonolith.Common;
using ModularMonolith.Common.Database;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.Web;

namespace ModularMonolith.Modules.Catalog.Features.Products;

public sealed record SearchProductsQuery(
    string? SearchTerm,
    Guid? CategoryId,
    string? Status,
    int Page = 1,
    int PageSize = 25);

internal sealed class SearchProductsQueryHandler(NpgsqlDataSource dataSource)
{
    public async Task<Result<PagedList<ProductResponse>>> Handle(
        SearchProductsQuery query,
        CancellationToken cancellationToken = default)
    {
        (int page, int pageSize, long offset) = Paging.Normalize(query.Page, query.PageSize);

        string? status = string.IsNullOrWhiteSpace(query.Status) ? null : query.Status.Trim();
        string? searchPattern = string.IsNullOrWhiteSpace(query.SearchTerm)
            ? null
            : $"%{query.SearchTerm.Trim()}%";

        string where = SqlFilters.Where(
            query.CategoryId is null ? null : "p.category_id = @CategoryId",
            status is null ? null : "p.status = @Status",
            searchPattern is null ? null : "(p.name ILIKE @SearchPattern OR p.sku ILIKE @SearchPattern)");

        await using DbConnection connection = await dataSource.OpenConnectionAsync(cancellationToken);

        await using SqlMapper.GridReader multi = await connection.QueryMultipleAsync(
            Sql(where, planPerCall: searchPattern is not null),
            new
            {
                query.CategoryId,
                Status = status,
                SearchPattern = searchPattern,
                PageSize = pageSize,
                Offset = offset
            });

        int totalCount = await multi.ReadSingleAsync<int>();
        ProductResponse[] items = (await multi.ReadAsync<ProductResponse>()).ToArray();

        return new PagedList<ProductResponse>(items, page, pageSize, totalCount);
    }

    /// <summary>
    /// The best plan for a text search depends on the term (the trigram indexes for a selective one, a scan
    /// for a broad one), so a search is planned for its term instead of reusing a cached plan.
    /// </summary>
    private static string Sql(string where, bool planPerCall) =>
        $"""
        {(planPerCall ? "BEGIN; SET LOCAL plan_cache_mode = force_custom_plan;" : string.Empty)}

        SELECT COUNT(*)::int
        FROM catalog.products p
        {where};

        SELECT
            p.id AS Id,
            p.category_id AS CategoryId,
            c.name AS CategoryName,
            p.sku AS Sku,
            p.name AS Name,
            p.description AS Description,
            p.unit_price AS UnitPrice,
            p.currency AS Currency,
            p.weight_grams AS WeightGrams,
            p.status AS Status,
            p.created_at_utc AS CreatedAtUtc,
            p.updated_at_utc AS UpdatedAtUtc
        FROM catalog.products p
        JOIN catalog.categories c ON c.id = p.category_id
        {where}
        ORDER BY p.created_at_utc DESC, p.id DESC
        LIMIT @PageSize OFFSET @Offset;

        {(planPerCall ? "COMMIT;" : string.Empty)}
        """;
}

internal static class SearchProductsEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapGet("api/catalog/products", async (
            string? search,
            Guid? categoryId,
            string? status,
            int? page,
            int? pageSize,
            SearchProductsQueryHandler handler,
            CancellationToken cancellationToken) =>
        {
            Result<PagedList<ProductResponse>> result = await handler.Handle(
                new SearchProductsQuery(search, categoryId, status, page ?? 1, pageSize ?? 25),
                cancellationToken);

            return result.Match(Results.Ok, ApiResults.Problem);
        })
        .AllowAnonymous()
        .WithTags(Tags.Catalog);
    }
}
