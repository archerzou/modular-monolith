namespace ModularMonolith.Common.Database;

public static class SqlFilters
{
    /// <summary>
    /// <c>WHERE a AND b</c> for the filters a query applies, or nothing when it applies none. Pass <c>null</c> for a
    /// filter the caller did not set, so it stays out of the statement: written as <c>@p IS NULL OR column = @p</c>
    /// it would need a plan made for each call's values to use an index, while a statement that holds only its real
    /// filters gets a plan PostgreSQL can cache. Filters are constant SQL fragments; values stay bound parameters.
    /// </summary>
    public static string Where(params string?[] filters)
    {
        string conditions = string.Join(" AND ", filters.Where(filter => filter is not null));
        return conditions.Length == 0 ? string.Empty : $"WHERE {conditions}";
    }
}
