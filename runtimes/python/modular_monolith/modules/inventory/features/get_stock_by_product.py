from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from uuid import UUID

from fastapi import APIRouter, Response
from fastapi.responses import JSONResponse

from modular_monolith.common.database import PostgresQueryExecutor
from modular_monolith.common.domain import Result
from modular_monolith.common.web import problem_response
from modular_monolith.modules.inventory.domain import InventoryErrors
from modular_monolith.modules.inventory.features.get_stock_items import (
    StockItemResponse,
    map_stock_row,
    serialize_stock,
)


@dataclass(frozen=True)
class GetStockByProductQuery:
    product_id: UUID


class GetStockByProductQueryHandler:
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
        WHERE s.product_id = %s
    """

    def __init__(self, db: PostgresQueryExecutor) -> None:
        self._db = db

    async def handle(self, product_id: UUID) -> Result[StockItemResponse]:
        row = await self._db.fetch_one(self._SQL, (product_id,))
        if row is None:
            return Result.failure(InventoryErrors.stock_item_not_found(product_id))
        return Result.success(map_stock_row(row))


def register_get_stock_by_product_endpoint(
    router: APIRouter, handler: Callable[[UUID], Awaitable[Result[StockItemResponse]]]
) -> None:
    @router.get("/api/inventory/stock/{product_id}")
    async def get_stock_by_product(product_id: UUID) -> Response:
        res = await handler(product_id)
        if res.is_failure:
            return problem_response(res.error)
        return JSONResponse(status_code=200, content=serialize_stock(res.value))
