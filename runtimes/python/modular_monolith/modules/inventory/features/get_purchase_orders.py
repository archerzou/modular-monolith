from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime
from uuid import UUID

from fastapi import APIRouter, Depends, Response
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse

from modular_monolith.common.auth import AuthContext
from modular_monolith.common.database import PostgresQueryExecutor
from modular_monolith.common.kernel import PagedList, normalize_paging
from modular_monolith.common.web import require_permission
from modular_monolith.modules.inventory.features.permissions import INVENTORY_MODIFY


@dataclass(frozen=True)
class PurchaseOrderResponse:
    id: UUID
    productId: UUID
    sku: str
    productName: str
    supplier: str
    orderedQuantity: int
    receivedQuantity: int
    status: str
    createdAtUtc: datetime
    updatedAtUtc: datetime


class ListPurchaseOrdersHandler:
    def __init__(self, db: PostgresQueryExecutor) -> None:
        self.db = db

    async def handle(self, page: int | None = None, page_size: int | None = None) -> PagedList[PurchaseOrderResponse]:
        clean_page, clean_size, offset = normalize_paging(page, page_size)
        total, rows = await self.db.fetch_page(
            ("SELECT COUNT(*)::int AS total FROM inventory.purchase_orders", ()),
            (
                """
                SELECT p.id, p.product_id AS "productId", s.sku, s.product_name AS "productName", p.supplier,
                       p.ordered_quantity AS "orderedQuantity", p.received_quantity AS "receivedQuantity", p.status,
                       p.created_at_utc AS "createdAtUtc", p.updated_at_utc AS "updatedAtUtc"
                FROM inventory.purchase_orders p
                JOIN inventory.stock_items s ON s.product_id = p.product_id
                ORDER BY p.created_at_utc DESC, p.id DESC
                LIMIT %s OFFSET %s
                """,
                (clean_size, offset),
            ),
        )
        items = [PurchaseOrderResponse(**row) for row in rows]
        return PagedList(items=items, page=clean_page, page_size=clean_size, total_count=total)


def register_list_purchase_orders(
    router: APIRouter, handler: Callable[[int | None, int | None], Awaitable[PagedList[PurchaseOrderResponse]]]
) -> None:
    @router.get("/api/inventory/purchase-orders")
    async def list_purchase_orders(
        page: int | None = None,
        pageSize: int | None = None,
        _auth: AuthContext = Depends(require_permission(INVENTORY_MODIFY)),
    ) -> Response:
        paged = await handler(page, pageSize)
        return JSONResponse(status_code=200, content=jsonable_encoder(paged.to_json(lambda po: po)))
