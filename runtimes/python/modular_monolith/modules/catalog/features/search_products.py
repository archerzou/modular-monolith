from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from uuid import UUID

from fastapi import APIRouter, Response
from fastapi.responses import JSONResponse

from modular_monolith.common.database import PostgresQueryExecutor, Query, where_clause
from modular_monolith.common.domain import Result
from modular_monolith.common.kernel import PagedList, normalize_paging
from modular_monolith.common.web import problem_response
from modular_monolith.modules.catalog.features.get_product_by_id import (
    ProductResponse,
    map_product_row,
    serialize_product,
)


@dataclass(frozen=True)
class SearchProductsQuery:
    search_term: str | None = None
    category_id: UUID | None = None
    status: str | None = None
    page: int = 1
    page_size: int = 25


class SearchProductsQueryHandler:
    _COUNT_SQL = """
        SELECT COUNT(*)::int AS cnt
        FROM catalog.products p
    """
    _ITEMS_SQL = """
        SELECT
            p.id,
            p.category_id,
            c.name AS category_name,
            p.sku,
            p.name,
            p.description,
            p.unit_price,
            p.currency,
            p.weight_grams,
            p.status,
            p.created_at_utc,
            p.updated_at_utc
        FROM catalog.products p
        JOIN catalog.categories c ON c.id = p.category_id
    """
    _PAGE_SQL = """
        ORDER BY p.created_at_utc DESC
        LIMIT %s OFFSET %s
    """

    def __init__(self, db: PostgresQueryExecutor) -> None:
        self._db = db

    async def handle(self, query: SearchProductsQuery) -> Result[PagedList[ProductResponse]]:
        page, page_size, offset = normalize_paging(query.page, query.page_size)

        status = query.status.strip() if query.status and query.status.strip() else None
        pattern = f"%{query.search_term.strip()}%" if query.search_term and query.search_term.strip() else None
        filters: list[Query] = []
        if query.category_id is not None:
            filters.append(("p.category_id = %s::uuid", (query.category_id,)))
        if status is not None:
            filters.append(("p.status = %s::text", (status,)))
        if pattern is not None:
            filters.append(("(p.name ILIKE %s::text OR p.sku ILIKE %s::text)", (pattern, pattern)))
        where, filter_params = where_clause(filters)
        total, rows = await self._db.fetch_page(
            (self._COUNT_SQL + where, filter_params),
            (self._ITEMS_SQL + where + self._PAGE_SQL, (*filter_params, page_size, offset)),
            plan_per_call=pattern is not None,
        )
        items = [map_product_row(r) for r in rows]
        return Result.success(PagedList(items=items, page=page, page_size=page_size, total_count=total))


def register_search_products_endpoint(
    router: APIRouter, handler: Callable[[SearchProductsQuery], Awaitable[Result[PagedList[ProductResponse]]]]
) -> None:
    @router.get("/api/catalog/products")
    async def search_products(
        search: str | None = None,
        categoryId: UUID | None = None,
        status: str | None = None,
        page: int = 1,
        pageSize: int = 25,
    ) -> Response:
        res = await handler(
            SearchProductsQuery(
                search_term=search,
                category_id=categoryId,
                status=status,
                page=page,
                page_size=pageSize,
            )
        )
        if res.is_failure:
            return problem_response(res.error)
        paged = res.value
        return JSONResponse(
            status_code=200,
            content={
                "items": [serialize_product(p) for p in paged.items],
                "page": paged.page,
                "pageSize": paged.page_size,
                "totalCount": paged.total_count,
                "hasNextPage": paged.has_next_page,
                "hasPreviousPage": paged.has_previous_page,
            },
        )
