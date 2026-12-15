from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from decimal import Decimal
from uuid import UUID

from fastapi import APIRouter, Depends, Response
from fastapi.responses import JSONResponse
from pydantic import ConfigDict, StrictBool, StrictInt, StrictStr

from modular_monolith.common.auth import AuthContext
from modular_monolith.common.database import is_unique_violation
from modular_monolith.common.domain import Result
from modular_monolith.common.kernel import INT32_MAX, Clock, Validator
from modular_monolith.common.web import EMPTY_UUID, JsonDecimal, RequestModel, problem_response, require_permission
from modular_monolith.modules.catalog.database.catalog_db import PRODUCT_SKU_INDEX, CatalogDb
from modular_monolith.modules.catalog.domain import CatalogErrors, Product
from modular_monolith.modules.catalog.features.permissions import CATALOG_MODIFY
from modular_monolith.modules.catalog.features.validation import SLUG_SKU_RE, check_unit_price


@dataclass(frozen=True)
class CreateProductCommand:
    category_id: UUID
    sku: str
    name: str
    description: str
    unit_price: Decimal
    currency: str
    weight_grams: int
    publish_immediately: bool


class CreateProductCommandHandler:
    def __init__(self, clock: Clock, db: CatalogDb) -> None:
        self._clock = clock
        self._db = db

    async def handle(self, command: CreateProductCommand) -> Result[UUID]:
        v = (
            Validator()
            .not_empty_uuid("CategoryId", command.category_id)
            .not_empty("Sku", command.sku)
            .max_length("Sku", command.sku, 40)
            .matches("Sku", command.sku, SLUG_SKU_RE)
            .not_empty("Name", command.name)
            .max_length("Name", command.name, 200)
            .max_length("Description", command.description, 2000)
        )
        err = (
            check_unit_price(v, command.unit_price)
            .not_empty("Currency", command.currency)
            .exact_length("Currency", command.currency, 3)
            .greater_than("WeightGrams", command.weight_grams, 0)
            .less_than_or_equal("WeightGrams", command.weight_grams, INT32_MAX)
            .build_error()
        )
        if err is not None:
            return Result.failure(err)

        normalized_sku = command.sku.strip().upper()
        try:
            async with self._db.transaction_scope():
                return await self._create(command, normalized_sku)
        except Exception as exc:
            if not is_unique_violation(exc, PRODUCT_SKU_INDEX):
                raise
            # A concurrent request created the same SKU between the check and the insert.
            return Result.failure(CatalogErrors.duplicate_sku(normalized_sku))

    async def _create(self, command: CreateProductCommand, normalized_sku: str) -> Result[UUID]:
        category = await self._db.get_category(command.category_id)
        if category is None:
            return Result.failure(CatalogErrors.category_not_found(command.category_id))

        if await self._db.product_exists_by_sku(normalized_sku):
            return Result.failure(CatalogErrors.duplicate_sku(normalized_sku))

        now = self._clock()
        draft_res = Product.create_draft(
            category_id=command.category_id,
            sku=normalized_sku,
            name=command.name,
            description=command.description,
            unit_price=command.unit_price,
            currency=command.currency,
            weight_grams=command.weight_grams,
            created_at_utc=now,
        )
        if draft_res.is_failure:
            return Result.failure(draft_res.error)

        product = draft_res.value
        if command.publish_immediately:
            pub_res = product.publish(now)
            if pub_res.is_failure:
                return Result.failure(pub_res.error)

        self._db.insert_product(product)
        await self._db.save_changes()
        return Result.success(product.id)


class CreateProductRequest(RequestModel):
    model_config = ConfigDict(populate_by_name=True)
    categoryId: UUID = EMPTY_UUID
    sku: str = ""
    name: str = ""
    description: StrictStr | None = ""
    unitPrice: JsonDecimal = Decimal("0")
    currency: StrictStr | None = None
    weightGrams: StrictInt = 0
    publishImmediately: StrictBool = True


def register_create_product_endpoint(
    router: APIRouter, handler: Callable[[CreateProductCommand], Awaitable[Result[UUID]]]
) -> None:
    @router.post("/api/catalog/products", status_code=201)
    async def create_product(
        body: CreateProductRequest,
        _auth: AuthContext = Depends(require_permission(CATALOG_MODIFY)),
    ) -> Response:
        res = await handler(
            CreateProductCommand(
                category_id=body.categoryId,
                sku=body.sku,
                name=body.name,
                description=body.description or "",
                unit_price=body.unitPrice,
                currency=body.currency or "",
                weight_grams=body.weightGrams,
                publish_immediately=body.publishImmediately,
            )
        )
        if res.is_failure:
            return problem_response(res.error)
        return JSONResponse(
            status_code=201,
            content={"productId": str(res.value)},
            headers={"Location": f"/api/catalog/products/{res.value}"},
        )
