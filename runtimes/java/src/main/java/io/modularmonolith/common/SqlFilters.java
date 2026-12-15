package io.modularmonolith.common;

import java.util.ArrayList;
import java.util.List;

/**
 * The filters a query applies and the values their {@code ?} placeholders bind, kept in the same order.
 *
 * <p>A filter the caller did not set stays out of the statement. Written as
 * {@code ? IS NULL OR column = ?} it would need a plan made for each call's values to use an index; a
 * statement that holds only its real filters gets a plan PostgreSQL can cache.
 */
public final class SqlFilters {
    private final List<String> filters = new ArrayList<>();
    private final List<Object> args = new ArrayList<>();

    /** Adds a filter with one value for each of its placeholders. */
    public SqlFilters and(String filter, Object... values) {
        filters.add(filter);
        args.addAll(List.of(values));
        return this;
    }

    /** {@code " WHERE a AND b"} for the filters added, or nothing when there are none. */
    public String where() {
        return filters.isEmpty() ? "" : " WHERE " + String.join(" AND ", filters);
    }

    /** The filter values, then the values of the placeholders that follow the WHERE clause. */
    public Object[] args(Object... following) {
        List<Object> all = new ArrayList<>(args);
        all.addAll(List.of(following));
        return all.toArray();
    }
}
