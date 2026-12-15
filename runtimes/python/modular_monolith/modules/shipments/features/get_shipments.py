from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from uuid import UUID

from fastapi import APIRouter, Depends, Response
from fastapi.responses import JSONResponse

from modular_monolith.common.auth import AuthContext
from modular_monolith.common.database import PostgresQueryExecutor, Query, where_clause
from modular_monolith.common.domain import Result
from modular_monolith.common.kernel import PagedList, normalize_paging
from modular_monolith.common.web import problem_response, require_permission
from modular_monolith.modules.shipments.features.get_shipment_by_id import (
    ShipmentItemResponse,
    ShipmentResponse,
    map_shipment_head,
    serialize_shipment,
)
from modular_monolith.modules.shipments.features.permissions import SHIPMENTS_MANAGE, SHIPMENTS_READ


@dataclass(frozen=True)
class GetShipmentsQuery:
    status: str | None = None
    customer_id: UUID | None = None
    page: int | None = None
    page_size: int | None = None


class GetShipmentsQueryHandler:
    _HEADS_SQL = """
        SELECT
            s.id,
            s.shipment_number,
            s.order_id,
            s.order_number,
            s.recipient_name,
            s.shipping_street,
            s.shipping_city,
            s.shipping_country,
            s.shipping_postal_code,
            s.status,
            s.carrier,
            s.tracking_code,
            s.created_at_utc,
            s.dispatched_at_utc,
            s.delivered_at_utc
        FROM shipments.shipments s
    """
    _PAGE_SQL = """
        ORDER BY s.created_at_utc DESC, s.id DESC
        LIMIT %s OFFSET %s
    """
    _COUNT_SQL = """
        SELECT COUNT(*)::int AS total
        FROM shipments.shipments s
    """
    _ITEMS_SQL = """
        SELECT
            si.shipment_id,
            si.id,
            si.product_id,
            si.sku,
            si.product_name,
            si.quantity
        FROM shipments.shipment_items si
        WHERE si.shipment_id = ANY(%s)
        ORDER BY si.sku ASC
    """

    def __init__(self, db: PostgresQueryExecutor) -> None:
        self._db = db

    async def handle(self, query: GetShipmentsQuery) -> Result[PagedList[ShipmentResponse]]:
        page, page_size, offset = normalize_paging(query.page, query.page_size)
        status = query.status
        clean_status = status.strip() if status and status.strip() else None
        filters: list[Query] = []
        if clean_status is not None:
            filters.append(("s.status = %s::text", (clean_status,)))
        if query.customer_id is not None:
            filters.append(("s.customer_id = %s", (query.customer_id,)))
        where, filter_params = where_clause(filters)
        async with self._db.session():
            total, heads = await self._db.fetch_page(
                (self._COUNT_SQL + where, filter_params),
                (self._HEADS_SQL + where + self._PAGE_SQL, (*filter_params, page_size, offset)),
            )
            if not heads:
                return Result.success(PagedList(items=[], page=page, page_size=page_size, total_count=total))

            shipment_ids = [h["id"] for h in heads]
            item_rows = await self._db.fetch_all(self._ITEMS_SQL, (shipment_ids,))
        items_by_shipment: dict[UUID, list[ShipmentItemResponse]] = {}
        for r in item_rows:
            items_by_shipment.setdefault(r["shipment_id"], []).append(
                ShipmentItemResponse(
                    id=r["id"],
                    product_id=r["product_id"],
                    sku=str(r["sku"]),
                    product_name=str(r["product_name"]),
                    quantity=int(r["quantity"]),
                )
            )
        items = [map_shipment_head(h, items_by_shipment.get(h["id"], [])) for h in heads]
        return Result.success(PagedList(items=items, page=page, page_size=page_size, total_count=total))


def register_get_shipments_endpoint(
    router: APIRouter, handler: Callable[[GetShipmentsQuery], Awaitable[Result[PagedList[ShipmentResponse]]]]
) -> None:
    @router.get("/api/shipments")
    async def get_shipments(
        status: str | None = None,
        page: int | None = None,
        pageSize: int | None = None,
        auth: AuthContext = Depends(require_permission(SHIPMENTS_READ)),
    ) -> Response:
        customer_id = None if SHIPMENTS_MANAGE in auth.permissions else auth.user_id
        res = await handler(GetShipmentsQuery(status=status, customer_id=customer_id, page=page, page_size=pageSize))
        if res.is_failure:
            return problem_response(res.error)
        return JSONResponse(status_code=200, content=res.value.to_json(serialize_shipment))
