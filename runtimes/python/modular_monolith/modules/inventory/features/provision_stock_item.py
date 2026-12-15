from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.domain import Result
from modular_monolith.common.kernel import AppException, Clock
from modular_monolith.modules.catalog.contracts import ProductPublishedIntegrationEvent
from modular_monolith.modules.inventory.database.inventory_db import InventoryDb
from modular_monolith.modules.inventory.domain import StockItem
from modular_monolith.modules.inventory.features.demo_opening_stock import DemoOpeningStock


@dataclass(frozen=True)
class ProvisionStockItemCommand:
    product_id: UUID
    sku: str
    product_name: str
    initial_quantity: int
    reorder_threshold: int


class ProvisionStockItemCommandHandler:
    def __init__(self, clock: Clock, db: InventoryDb) -> None:
        self._clock = clock
        self._db = db

    async def handle(self, command: ProvisionStockItemCommand) -> Result[None]:
        await self._db.lock_product(command.product_id)
        existing = await self._db.get_by_product_id(command.product_id)
        if existing is not None:
            return Result.success()

        now = self._clock()
        item, movement = StockItem.provision(
            product_id=command.product_id,
            sku=command.sku,
            product_name=command.product_name,
            initial_quantity=command.initial_quantity,
            reorder_threshold=command.reorder_threshold,
            utc_now=now,
        )
        # `product-discontinued` was handled first: the item starts out discontinued.
        if await self._db.is_product_discontinued(command.product_id):
            item.mark_discontinued(now)
        self._db.insert_stock_item(item)
        if movement is not None:
            self._db.insert_movement(movement)
        await self._db.save_changes()
        return Result.success()


class ProductPublishedIntegrationEventHandler:
    def __init__(self, handler: ProvisionStockItemCommandHandler, opening_stock: DemoOpeningStock) -> None:
        self._handler = handler
        self._opening_stock = opening_stock

    async def handle(self, ev: ProductPublishedIntegrationEvent) -> None:
        opening = self._opening_stock.level_for(ev.sku)
        res = await self._handler.handle(
            ProvisionStockItemCommand(
                product_id=ev.product_id,
                sku=ev.sku,
                product_name=ev.name,
                initial_quantity=opening.quantity,
                reorder_threshold=opening.reorder_threshold,
            )
        )
        if res.is_failure:
            raise AppException("ProvisionStockItemCommand", res.error)
