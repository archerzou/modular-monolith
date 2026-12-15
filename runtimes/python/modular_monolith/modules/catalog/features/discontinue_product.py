from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from uuid import UUID

from fastapi import APIRouter, Depends, Response

from modular_monolith.common.auth import AuthContext
from modular_monolith.common.domain import Result
from modular_monolith.common.event_bus.events import EventBus
from modular_monolith.common.kernel import Clock, Validator
from modular_monolith.common.web import no_content_response, problem_response, require_permission
from modular_monolith.modules.catalog.contracts import ProductDiscontinuedIntegrationEvent
from modular_monolith.modules.catalog.database.catalog_db import CatalogDb
from modular_monolith.modules.catalog.domain import CatalogErrors, ProductDiscontinuedDomainEvent
from modular_monolith.modules.catalog.features.permissions import CATALOG_MODIFY


@dataclass(frozen=True)
class DiscontinueProductCommand:
    product_id: UUID


class DiscontinueProductCommandHandler:
    def __init__(self, clock: Clock, db: CatalogDb) -> None:
        self._clock = clock
        self._db = db

    async def handle(self, command: DiscontinueProductCommand) -> Result[None]:
        err = Validator().not_empty_uuid("ProductId", command.product_id).build_error()
        if err is not None:
            return Result.failure(err)

        product = await self._db.get_product_for_update(command.product_id)
        if product is None:
            return Result.failure(CatalogErrors.product_not_found(command.product_id))

        res = product.discontinue(self._clock())
        if res.is_failure:
            return res

        self._db.update_product(product)
        await self._db.save_changes()
        return Result.success()


class ProductDiscontinuedDomainEventHandler:
    def __init__(self, event_bus: EventBus) -> None:
        self._event_bus = event_bus

    async def handle(self, ev: ProductDiscontinuedDomainEvent) -> None:
        await self._event_bus.publish(
            ProductDiscontinuedIntegrationEvent(
                id=ev.id,
                occurred_on_utc=ev.occurred_on_utc,
                product_id=ev.product_id,
                sku=ev.sku,
            )
        )


def register_discontinue_product_endpoint(
    router: APIRouter, handler: Callable[[DiscontinueProductCommand], Awaitable[Result[None]]]
) -> None:
    @router.post("/api/catalog/products/{product_id}/discontinue", status_code=204)
    async def discontinue_product(
        product_id: UUID,
        _auth: AuthContext = Depends(require_permission(CATALOG_MODIFY)),
    ) -> Response:
        res = await handler(DiscontinueProductCommand(product_id=product_id))
        if res.is_failure:
            return problem_response(res.error)
        return no_content_response()
