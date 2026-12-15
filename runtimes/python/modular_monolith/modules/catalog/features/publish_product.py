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
from modular_monolith.modules.catalog.contracts import ProductPublishedIntegrationEvent
from modular_monolith.modules.catalog.database.catalog_db import CatalogDb
from modular_monolith.modules.catalog.domain import CatalogErrors, ProductPublishedDomainEvent
from modular_monolith.modules.catalog.features.permissions import CATALOG_MODIFY


@dataclass(frozen=True)
class PublishProductCommand:
    product_id: UUID


class PublishProductCommandHandler:
    def __init__(self, clock: Clock, db: CatalogDb) -> None:
        self._clock = clock
        self._db = db

    async def handle(self, command: PublishProductCommand) -> Result[None]:
        err = Validator().not_empty_uuid("ProductId", command.product_id).build_error()
        if err is not None:
            return Result.failure(err)

        product = await self._db.get_product_for_update(command.product_id)
        if product is None:
            return Result.failure(CatalogErrors.product_not_found(command.product_id))

        res = product.publish(self._clock())
        if res.is_failure:
            return res

        self._db.update_product(product)
        await self._db.save_changes()
        return Result.success()


class ProductPublishedDomainEventHandler:
    def __init__(self, event_bus: EventBus) -> None:
        self._event_bus = event_bus

    async def handle(self, ev: ProductPublishedDomainEvent) -> None:
        await self._event_bus.publish(
            ProductPublishedIntegrationEvent(
                id=ev.id,
                occurred_on_utc=ev.occurred_on_utc,
                product_id=ev.product_id,
                sku=ev.sku,
                name=ev.name,
                unit_price=ev.unit_price,
                currency=ev.currency,
            )
        )


def register_publish_product_endpoint(
    router: APIRouter, handler: Callable[[PublishProductCommand], Awaitable[Result[None]]]
) -> None:
    @router.post("/api/catalog/products/{product_id}/publish", status_code=204)
    async def publish_product(
        product_id: UUID,
        _auth: AuthContext = Depends(require_permission(CATALOG_MODIFY)),
    ) -> Response:
        res = await handler(PublishProductCommand(product_id=product_id))
        if res.is_failure:
            return problem_response(res.error)
        return no_content_response()
