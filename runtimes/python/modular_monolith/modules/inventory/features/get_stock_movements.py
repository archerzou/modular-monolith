from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Any
from uuid import UUID

from fastapi import APIRouter, Depends, Response
from fastapi.responses import JSONResponse

from modular_monolith.common.auth import AuthContext
from modular_monolith.common.database import PostgresQueryExecutor, where_clause
from modular_monolith.common.domain import Result
from modular_monolith.common.web import format_utc, problem_response, require_permission
from modular_monolith.modules.inventory.features.permissions import INVENTORY_READ


@dataclass(frozen=True)
class GetStockMovementsQuery:
    product_id: UUID | None = None
    limit: int = 50


@dataclass(frozen=True)
class StockMovementResponse:
    id: UUID
    product_id: UUID
    sku: str
    movement_type: str
    quantity_delta: int
    reference: str
    occurred_at_utc: datetime


class GetStockMovementsQueryHandler:
    _SQL = """
        SELECT
            m.id,
            m.product_id,
            m.sku,
            m.movement_type,
            m.quantity_delta,
            m.reference,
            m.occurred_at_utc
        FROM inventory.stock_movements m
    """
    _PAGE_SQL = """
        ORDER BY m.occurred_at_utc DESC, m.sku ASC, m.movement_type ASC
        LIMIT %s
    """

    def __init__(self, db: PostgresQueryExecutor) -> None:
        self._db = db

    async def handle(self, product_id: UUID | None = None, limit: int = 50) -> Result[list[StockMovementResponse]]:
        clamped_limit = min(200, max(1, limit))
        where, filter_params = where_clause(
            [("m.product_id = %s::uuid", (product_id,))] if product_id is not None else []
        )
        rows = await self._db.fetch_all(self._SQL + where + self._PAGE_SQL, (*filter_params, clamped_limit))
        return Result.success(
            [
                StockMovementResponse(
                    id=r["id"],
                    product_id=r["product_id"],
                    sku=str(r["sku"]),
                    movement_type=str(r["movement_type"]),
                    quantity_delta=int(r["quantity_delta"]),
                    reference=str(r["reference"]),
                    occurred_at_utc=r["occurred_at_utc"],
                )
                for r in rows
            ]
        )


def register_get_stock_movements_endpoint(
    router: APIRouter, handler: Callable[[UUID | None, int], Awaitable[Result[list[StockMovementResponse]]]]
) -> None:
    @router.get("/api/inventory/movements")
    async def get_stock_movements(
        productId: UUID | None = None,
        limit: int = 50,
        _auth: AuthContext = Depends(require_permission(INVENTORY_READ)),
    ) -> Response:
        res = await handler(productId, limit)
        if res.is_failure:
            return problem_response(res.error)
        return JSONResponse(status_code=200, content=[serialize_movement(m) for m in res.value])


def serialize_movement(m: StockMovementResponse) -> dict[str, Any]:
    return {
        "id": str(m.id),
        "productId": str(m.product_id),
        "sku": m.sku,
        "movementType": m.movement_type,
        "quantityDelta": m.quantity_delta,
        "reference": m.reference,
        "occurredAtUtc": format_utc(m.occurred_at_utc),
    }
