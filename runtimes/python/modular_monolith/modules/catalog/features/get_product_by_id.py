from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
from typing import Any
from uuid import UUID

from fastapi import APIRouter, Response
from fastapi.responses import JSONResponse

from modular_monolith.common.database import PostgresQueryExecutor
from modular_monolith.common.domain import Result
from modular_monolith.common.web import format_utc, problem_response, to_money
from modular_monolith.modules.catalog.domain import CatalogErrors


@dataclass(frozen=True)
class GetProductByIdQuery:
    product_id: UUID


@dataclass(frozen=True)
class ProductResponse:
    id: UUID
    category_id: UUID
    category_name: str
    sku: str
    name: str
    description: str
    unit_price: Decimal
    currency: str
    weight_grams: int
    status: str
    created_at_utc: datetime
    updated_at_utc: datetime


def map_product_row(r: dict[str, Any]) -> ProductResponse:
    return ProductResponse(
        id=r["id"],
        category_id=r["category_id"],
        category_name=str(r["category_name"]),
        sku=str(r["sku"]),
        name=str(r["name"]),
        description=str(r["description"]),
        unit_price=Decimal(str(r["unit_price"])),
        currency=str(r["currency"]),
        weight_grams=int(r["weight_grams"]),
        status=str(r["status"]),
        created_at_utc=r["created_at_utc"],
        updated_at_utc=r["updated_at_utc"],
    )


class GetProductByIdQueryHandler:
    _SQL = """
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
        WHERE p.id = %s
    """

    def __init__(self, db: PostgresQueryExecutor) -> None:
        self._db = db

    async def handle(self, product_id: UUID) -> Result[ProductResponse]:
        row = await self._db.fetch_one(self._SQL, (product_id,))
        if row is None:
            return Result.failure(CatalogErrors.product_not_found(product_id))
        return Result.success(map_product_row(row))


def register_get_product_by_id_endpoint(
    router: APIRouter, handler: Callable[[UUID], Awaitable[Result[ProductResponse]]]
) -> None:
    @router.get("/api/catalog/products/{product_id}")
    async def get_product_by_id(product_id: UUID) -> Response:
        res = await handler(product_id)
        if res.is_failure:
            return problem_response(res.error)
        return JSONResponse(status_code=200, content=serialize_product(res.value))


def serialize_product(p: ProductResponse) -> dict[str, Any]:
    return {
        "id": str(p.id),
        "categoryId": str(p.category_id),
        "categoryName": p.category_name,
        "sku": p.sku,
        "name": p.name,
        "description": p.description,
        "unitPrice": to_money(p.unit_price),
        "currency": p.currency,
        "weightGrams": p.weight_grams,
        "status": p.status,
        "createdAtUtc": format_utc(p.created_at_utc),
        "updatedAtUtc": format_utc(p.updated_at_utc),
    }
