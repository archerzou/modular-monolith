from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.domain import Result
from modular_monolith.common.kernel import AppException, Clock
from modular_monolith.modules.catalog.contracts import ProductDiscontinuedIntegrationEvent
from modular_monolith.modules.inventory.database.inventory_db import InventoryDb


@dataclass(frozen=True)
class MarkStockDiscontinuedCommand:
    product_id: UUID


class MarkStockDiscontinuedCommandHandler:
    def __init__(self, clock: Clock, db: InventoryDb) -> None:
        self._clock = clock
        self._db = db

    async def handle(self, command: MarkStockDiscontinuedCommand) -> Result[None]:
        await self._db.lock_product(command.product_id)
        # Recorded even without a stock item: this event can arrive before `product-published`, and the
        # provisioning that follows must then create the item as discontinued.
        await self._db.record_discontinuation(command.product_id)
        item = await self._db.get_by_product_id_for_update(command.product_id)
        if item is None:
            return Result.success()
        item.mark_discontinued(self._clock())
        self._db.update_stock_item(item)
        await self._db.save_changes()
        return Result.success()


class ProductDiscontinuedIntegrationEventHandler:
    def __init__(self, handler: MarkStockDiscontinuedCommandHandler) -> None:
        self._handler = handler

    async def handle(self, ev: ProductDiscontinuedIntegrationEvent) -> None:
        res = await self._handler.handle(MarkStockDiscontinuedCommand(product_id=ev.product_id))
        if res.is_failure:
            raise AppException("MarkStockDiscontinuedCommand", res.error)
