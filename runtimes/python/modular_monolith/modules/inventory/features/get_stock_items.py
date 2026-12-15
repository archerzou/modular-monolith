from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Any
from uuid import UUID

from fastapi import APIRouter, Response
from fastapi.responses import JSONResponse

from modular_monolith.common.database import PostgresQueryExecutor, where_clause
from modular_monolith.common.domain import Result
from modular_monolith.common.kernel import PagedList, normalize_paging
from modular_monolith.common.web import format_utc, problem_response


@dataclass(frozen=True)
class GetStockItemsQuery:
    low_stock_only: bool = False
    page: int | None = None
    page_size: int | None = None


@dataclass(frozen=True)
class StockItemResponse:
    id: UUID
    product_id: UUID
    sku: str
    product_name: str
    quantity_on_hand: int
    quantity_reserved: int
    available_quantity: int
    reorder_threshold: int
    is_low_stock: bool
    is_discontinued: bool
    updated_at_utc: datetime


def map_stock_row(r: dict[str, object]) -> StockItemResponse:
    return StockItemResponse(
        id=r["id"],  # type: ignore[arg-type]
        product_id=r["product_id"],  # type: ignore[arg-type]
        sku=str(r["sku"]),
        product_name=str(r["product_name"]),
        quantity_on_hand=int(r["quantity_on_hand"]),  # type: ignore[arg-type]
        quantity_reserved=int(r["quantity_reserved"]),  # type: ignore[arg-type]
        available_quantity=int(r["available_quantity"]),  # type: ignore[arg-type]
        reorder_threshold=int(r["reorder_threshold"]),  # type: ignore[arg-type]
        is_low_stock=bool(r["is_low_stock"]),
        is_discontinued=bool(r["is_discontinued"]),
        updated_at_utc=r["updated_at_utc"],  # type: ignore[arg-type]
    )


class GetStockItemsQueryHandler:
    _SQL = """
        SELECT
            s.id,
            s.product_id,
            s.sku,
            s.product_name,
            s.quantity_on_hand,
            s.quantity_reserved,
            (s.quantity_on_hand - s.quantity_reserved) AS available_quantity,
            s.reorder_threshold,
            (
                (s.quantity_on_hand - s.quantity_reserved) <= s.reorder_threshold
                AND NOT s.is_discontinued
            ) AS is_low_stock,
            s.is_discontinued,
            s.updated_at_utc
        FROM inventory.stock_items s
    """
    _PAGE_SQL = """
        ORDER BY s.sku ASC
        LIMIT %s OFFSET %s
    """
    _COUNT_SQL = """
        SELECT COUNT(*)::int AS total
        FROM inventory.stock_items s
    """
    _LOW_STOCK_FILTER = "(s.quantity_on_hand - s.quantity_reserved) <= s.reorder_threshold AND NOT s.is_discontinued"

    def __init__(self, db: PostgresQueryExecutor) -> None:
        self._db = db

    async def handle(self, query: GetStockItemsQuery) -> Result[PagedList[StockItemResponse]]:
        page, page_size, offset = normalize_paging(query.page, query.page_size)
        where, _ = where_clause([(self._LOW_STOCK_FILTER, ())] if query.low_stock_only else [])
        total, rows = await self._db.fetch_page(
            (self._COUNT_SQL + where, ()), (self._SQL + where + self._PAGE_SQL, (page_size, offset))
        )
        items = [map_stock_row(r) for r in rows]
        return Result.success(PagedList(items=items, page=page, page_size=page_size, total_count=total))


def register_get_stock_items_endpoint(
    router: APIRouter, handler: Callable[[GetStockItemsQuery], Awaitable[Result[PagedList[StockItemResponse]]]]
) -> None:
    @router.get("/api/inventory/stock")
    async def get_stock_items(
        lowStockOnly: bool = False, page: int | None = None, pageSize: int | None = None
    ) -> Response:
        res = await handler(GetStockItemsQuery(low_stock_only=lowStockOnly, page=page, page_size=pageSize))
        if res.is_failure:
            return problem_response(res.error)
        return JSONResponse(status_code=200, content=res.value.to_json(serialize_stock))


def serialize_stock(s: StockItemResponse) -> dict[str, Any]:
    return {
        "id": str(s.id),
        "productId": str(s.product_id),
        "sku": s.sku,
        "productName": s.product_name,
        "quantityOnHand": s.quantity_on_hand,
        "quantityReserved": s.quantity_reserved,
        "availableQuantity": s.available_quantity,
        "reorderThreshold": s.reorder_threshold,
        "isLowStock": s.is_low_stock,
        "isDiscontinued": s.is_discontinued,
        "updatedAtUtc": format_utc(s.updated_at_utc),
    }
