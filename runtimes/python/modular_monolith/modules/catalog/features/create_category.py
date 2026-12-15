from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from uuid import UUID

from fastapi import APIRouter, Depends, Response
from fastapi.responses import JSONResponse
from pydantic import ConfigDict, StrictStr

from modular_monolith.common.auth import AuthContext
from modular_monolith.common.database import is_unique_violation
from modular_monolith.common.domain import Result
from modular_monolith.common.kernel import Clock, Validator
from modular_monolith.common.web import RequestModel, problem_response, require_permission
from modular_monolith.modules.catalog.database.catalog_db import CATEGORY_SLUG_INDEX, CatalogDb
from modular_monolith.modules.catalog.domain import CatalogErrors, Category
from modular_monolith.modules.catalog.features.permissions import CATALOG_MODIFY
from modular_monolith.modules.catalog.features.validation import SLUG_SKU_RE


@dataclass(frozen=True)
class CreateCategoryCommand:
    slug: str
    name: str
    description: str


class CreateCategoryCommandHandler:
    def __init__(self, clock: Clock, db: CatalogDb) -> None:
        self._clock = clock
        self._db = db

    async def handle(self, command: CreateCategoryCommand) -> Result[UUID]:
        err = (
            Validator()
            .not_empty("Slug", command.slug)
            .max_length("Slug", command.slug, 80)
            .matches("Slug", command.slug, SLUG_SKU_RE)
            .not_empty("Name", command.name)
            .max_length("Name", command.name, 120)
            .max_length("Description", command.description, 500)
            .build_error()
        )
        if err is not None:
            return Result.failure(err)

        try:
            async with self._db.transaction_scope():
                return await self._create(command)
        except Exception as exc:
            if not is_unique_violation(exc, CATEGORY_SLUG_INDEX):
                raise
            # A concurrent request created the same slug between the check and the insert.
            return Result.failure(CatalogErrors.CATEGORY_SLUG_EXISTS)

    async def _create(self, command: CreateCategoryCommand) -> Result[UUID]:
        slug = command.slug.strip().lower()
        if await self._db.category_exists_by_slug(slug):
            return Result.failure(CatalogErrors.CATEGORY_SLUG_EXISTS)

        created = Category.create(slug, command.name, command.description, self._clock())
        if created.is_failure:
            return Result.failure(created.error)

        self._db.insert_category(created.value)
        await self._db.save_changes()
        return Result.success(created.value.id)


class CreateCategoryRequest(RequestModel):
    model_config = ConfigDict(populate_by_name=True)
    slug: str = ""
    name: str = ""
    description: StrictStr | None = ""


def register_create_category_endpoint(
    router: APIRouter, handler: Callable[[CreateCategoryCommand], Awaitable[Result[UUID]]]
) -> None:
    @router.post("/api/catalog/categories", status_code=201)
    async def create_category(
        body: CreateCategoryRequest,
        _auth: AuthContext = Depends(require_permission(CATALOG_MODIFY)),
    ) -> Response:
        res = await handler(
            CreateCategoryCommand(
                slug=body.slug,
                name=body.name,
                description=body.description or "",
            )
        )
        if res.is_failure:
            return problem_response(res.error)
        return JSONResponse(
            status_code=201,
            content={"categoryId": str(res.value)},
            headers={"Location": f"/api/catalog/categories/{res.value}"},
        )
