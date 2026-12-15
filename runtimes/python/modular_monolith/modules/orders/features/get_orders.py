from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from decimal import Decimal
from uuid import UUID

from fastapi import APIRouter, Depends, Response
from fastapi.responses import JSONResponse

from modular_monolith.common.auth import AuthContext
from modular_monolith.common.database import PostgresQueryExecutor, Query, where_clause
from modular_monolith.common.domain import Result
from modular_monolith.common.kernel import PagedList, normalize_paging
from modular_monolith.common.web import problem_response, require_permission
from modular_monolith.modules.orders.features.get_order_by_id import (
    OrderItemResponse,
    OrderResponse,
    map_order_head,
    serialize_order,
)
from modular_monolith.modules.orders.features.permissions import ORDERS_MANAGE, ORDERS_READ


@dataclass(frozen=True)
class GetOrdersQuery:
    customer_id: UUID | None = None
    status: str | None = None
    page: int = 1
    page_size: int = 25


class GetOrdersQueryHandler:
    _COUNT_SQL = """
        SELECT COUNT(*)::int AS cnt
        FROM orders.orders o
    """
    _HEADS_SQL = """
        SELECT
            o.id,
            o.order_number,
            o.customer_id,
            o.customer_name,
            o.customer_email,
            o.shipping_street,
            o.shipping_city,
            o.shipping_country,
            o.shipping_postal_code,
            o.currency,
            o.total_amount,
            o.status,
            o.carrier,
            o.tracking_code,
            o.rejection_reason,
            o.cancellation_reason,
            o.created_at_utc,
            o.updated_at_utc
        FROM orders.orders o
    """
    _PAGE_SQL = """
        ORDER BY o.created_at_utc DESC
        LIMIT %s OFFSET %s
    """
    _ITEMS_SQL = """
        SELECT
            oi.order_id,
            oi.id,
            oi.product_id,
            oi.sku,
            oi.product_name,
            oi.quantity,
            oi.unit_price,
            oi.line_total
        FROM orders.order_items oi
        WHERE oi.order_id = ANY(%s)
        ORDER BY oi.sku ASC
    """

    def __init__(self, db: PostgresQueryExecutor) -> None:
        self._db = db

    async def handle(self, query: GetOrdersQuery) -> Result[PagedList[OrderResponse]]:
        page, page_size, offset = normalize_paging(query.page, query.page_size)
        status = query.status.strip() if query.status and query.status.strip() else None

        filters: list[Query] = []
        if query.customer_id is not None:
            filters.append(("o.customer_id = %s::uuid", (query.customer_id,)))
        if status is not None:
            filters.append(("o.status = %s::text", (status,)))
        where, filter_params = where_clause(filters)
        async with self._db.session():
            total, heads = await self._db.fetch_page(
                (self._COUNT_SQL + where, filter_params),
                (self._HEADS_SQL + where + self._PAGE_SQL, (*filter_params, page_size, offset)),
            )
            if not heads:
                return Result.success(PagedList(items=[], page=page, page_size=page_size, total_count=total))

            order_ids = [h["id"] for h in heads]
            item_rows = await self._db.fetch_all(self._ITEMS_SQL, (order_ids,))
        items_by_order: dict[UUID, list[OrderItemResponse]] = {}
        for r in item_rows:
            items_by_order.setdefault(r["order_id"], []).append(
                OrderItemResponse(
                    id=r["id"],
                    product_id=r["product_id"],
                    sku=str(r["sku"]),
                    product_name=str(r["product_name"]),
                    quantity=int(r["quantity"]),
                    unit_price=Decimal(str(r["unit_price"])),
                    line_total=Decimal(str(r["line_total"])),
                )
            )

        responses = [map_order_head(h, items_by_order.get(h["id"], [])) for h in heads]
        return Result.success(PagedList(items=responses, page=page, page_size=page_size, total_count=total))


def register_get_orders_endpoint(
    router: APIRouter, handler: Callable[[GetOrdersQuery], Awaitable[Result[PagedList[OrderResponse]]]]
) -> None:
    @router.get("/api/orders")
    async def get_orders(
        mineOnly: bool | None = None,
        status: str | None = None,
        page: int = 1,
        pageSize: int = 25,
        auth: AuthContext = Depends(require_permission(ORDERS_READ)),
    ) -> Response:
        can_manage_all = ORDERS_MANAGE in auth.permissions
        filter_customer_id = auth.user_id if (mineOnly is True or not can_manage_all) else None

        res = await handler(
            GetOrdersQuery(
                customer_id=filter_customer_id,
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
                "items": [serialize_order(o) for o in paged.items],
                "page": paged.page,
                "pageSize": paged.page_size,
                "totalCount": paged.total_count,
                "hasNextPage": paged.has_next_page,
                "hasPreviousPage": paged.has_previous_page,
            },
        )
