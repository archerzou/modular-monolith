from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from decimal import Decimal
from uuid import UUID

from fastapi import APIRouter, Depends, Response
from pydantic import ConfigDict

from modular_monolith.common.auth import AuthContext
from modular_monolith.common.domain import Result
from modular_monolith.common.event_bus.events import EventBus
from modular_monolith.common.kernel import Clock, Validator
from modular_monolith.common.web import (
    JsonDecimal,
    RequestModel,
    no_content_response,
    problem_response,
    require_permission,
)
from modular_monolith.modules.catalog.contracts import ProductPriceUpdatedIntegrationEvent
from modular_monolith.modules.catalog.database.catalog_db import CatalogDb
from modular_monolith.modules.catalog.domain import CatalogErrors, ProductPriceUpdatedDomainEvent
from modular_monolith.modules.catalog.features.permissions import CATALOG_MODIFY
from modular_monolith.modules.catalog.features.validation import check_unit_price


@dataclass(frozen=True)
class UpdateProductPriceCommand:
    product_id: UUID
    unit_price: Decimal


class UpdateProductPriceCommandHandler:
    def __init__(self, clock: Clock, db: CatalogDb) -> None:
        self._clock = clock
        self._db = db

    async def handle(self, command: UpdateProductPriceCommand) -> Result[None]:
        err = check_unit_price(
            Validator().not_empty_uuid("ProductId", command.product_id), command.unit_price
        ).build_error()
        if err is not None:
            return Result.failure(err)

        product = await self._db.get_product_for_update(command.product_id)
        if product is None:
            return Result.failure(CatalogErrors.product_not_found(command.product_id))

        res = product.update_price(command.unit_price, self._clock())
        if res.is_failure:
            return res

        self._db.update_product(product)
        await self._db.save_changes()
        return Result.success()


class ProductPriceUpdatedDomainEventHandler:
    def __init__(self, event_bus: EventBus) -> None:
        self._event_bus = event_bus

    async def handle(self, ev: ProductPriceUpdatedDomainEvent) -> None:
        await self._event_bus.publish(
            ProductPriceUpdatedIntegrationEvent(
                id=ev.id,
                occurred_on_utc=ev.occurred_on_utc,
                product_id=ev.product_id,
                sku=ev.sku,
                previous_unit_price=ev.previous_unit_price,
                new_unit_price=ev.new_unit_price,
                currency=ev.currency,
            )
        )


class UpdateProductPriceRequest(RequestModel):
    model_config = ConfigDict(populate_by_name=True)
    unitPrice: JsonDecimal = Decimal("0")


def register_update_product_price_endpoint(
    router: APIRouter, handler: Callable[[UpdateProductPriceCommand], Awaitable[Result[None]]]
) -> None:
    @router.put("/api/catalog/products/{product_id}/price", status_code=204)
    async def update_product_price(
        product_id: UUID,
        body: UpdateProductPriceRequest,
        _auth: AuthContext = Depends(require_permission(CATALOG_MODIFY)),
    ) -> Response:
        res = await handler(UpdateProductPriceCommand(product_id=product_id, unit_price=body.unitPrice))
        if res.is_failure:
            return problem_response(res.error)
        return no_content_response()
