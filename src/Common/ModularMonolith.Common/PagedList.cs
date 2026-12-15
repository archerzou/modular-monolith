namespace ModularMonolith.Common;

public sealed record PagedList<T>(
    IReadOnlyCollection<T> Items,
    int Page,
    int PageSize,
    int TotalCount)
{
    public bool HasNextPage => (long)Page * PageSize < TotalCount;

    public bool HasPreviousPage => Page > 1;
}

public static class Paging
{
    public const int DefaultPageSize = 25;
    public const int MaxPageSize = 100;

    /// <summary>
    /// Clamps a requested page to at least 1 and the page size to 1..<see cref="MaxPageSize"/>. The offset is a
    /// <see cref="long"/>, so a page far past the end gives an empty page rather than an overflow.
    /// </summary>
    public static (int Page, int PageSize, long Offset) Normalize(int page, int pageSize)
    {
        int normalizedPage = Math.Max(1, page);
        int normalizedSize = Math.Clamp(pageSize, 1, MaxPageSize);
        return (normalizedPage, normalizedSize, (long)(normalizedPage - 1) * normalizedSize);
    }
}
