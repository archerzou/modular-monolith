from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Any
from uuid import UUID

from fastapi import APIRouter, Response
from fastapi.responses import JSONResponse

from modular_monolith.common.database import PostgresQueryExecutor
from modular_monolith.common.domain import Result
from modular_monolith.common.web import format_utc, problem_response


@dataclass(frozen=True)
class GetCategoriesQuery:
    pass


@dataclass(frozen=True)
class CategoryResponse:
    id: UUID
    slug: str
    name: str
    description: str
    product_count: int
    created_at_utc: datetime


class GetCategoriesQueryHandler:
    _SQL = """
        SELECT
            c.id,
            c.slug,
            c.name,
            c.description,
            COUNT(p.id)::int AS product_count,
            c.created_at_utc
        FROM catalog.categories c
        LEFT JOIN catalog.products p ON p.category_id = c.id
        GROUP BY c.id, c.slug, c.name, c.description, c.created_at_utc
        ORDER BY c.name ASC
    """

    def __init__(self, db: PostgresQueryExecutor) -> None:
        self._db = db

    async def handle(self) -> Result[list[CategoryResponse]]:
        rows = await self._db.fetch_all(self._SQL)
        return Result.success(
            [
                CategoryResponse(
                    id=r["id"],
                    slug=r["slug"],
                    name=r["name"],
                    description=r["description"],
                    product_count=int(r["product_count"]),
                    created_at_utc=r["created_at_utc"],
                )
                for r in rows
            ]
        )


def register_get_categories_endpoint(
    router: APIRouter, handler: Callable[[], Awaitable[Result[list[CategoryResponse]]]]
) -> None:
    @router.get("/api/catalog/categories")
    async def get_categories() -> Response:
        res = await handler()
        if res.is_failure:
            return problem_response(res.error)
        return JSONResponse(status_code=200, content=[serialize_category(c) for c in res.value])


def serialize_category(c: CategoryResponse) -> dict[str, Any]:
    return {
        "id": str(c.id),
        "slug": c.slug,
        "name": c.name,
        "description": c.description,
        "productCount": c.product_count,
        "createdAtUtc": format_utc(c.created_at_utc),
    }
