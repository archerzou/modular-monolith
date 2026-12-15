package io.modularmonolith.common;

import java.util.List;

/** One page of a list; {@link #normalize} clamps request paging to page >= 1 and 1 <= pageSize <= 100. */
public record PagedList<T>(
        List<T> items,
        int page,
        int pageSize,
        int totalCount,
        boolean hasNextPage,
        boolean hasPreviousPage) {

    public static final int DEFAULT_PAGE_SIZE = 25;
    public static final int MAX_PAGE_SIZE = 100;

    /** Normalized paging input. */
    public record Paging(int page, int pageSize) {
        /** A {@code long}, so a huge page number cannot overflow into a negative offset. */
        public long offset() {
            return (long) (page - 1) * pageSize;
        }
    }

    public static Paging normalize(Integer page, Integer pageSize) {
        int cleanPage = Math.max(1, page == null ? 1 : page);
        int cleanSize = Math.min(MAX_PAGE_SIZE, Math.max(1, pageSize == null ? DEFAULT_PAGE_SIZE : pageSize));
        return new Paging(cleanPage, cleanSize);
    }

    public static <T> PagedList<T> of(List<T> items, Paging paging, int totalCount) {
        return of(items, paging.page(), paging.pageSize(), totalCount);
    }

    public static <T> PagedList<T> of(List<T> items, int page, int pageSize, int totalCount) {
        return new PagedList<>(
                List.copyOf(items),
                page,
                pageSize,
                totalCount,
                (long) page * pageSize < totalCount,
                page > 1);
    }
}
