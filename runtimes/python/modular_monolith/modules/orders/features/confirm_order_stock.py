from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.domain import Result
from modular_monolith.common.kernel import AppException, Clock
from modular_monolith.modules.inventory.contracts import OrderStockReservedIntegrationEvent
from modular_monolith.modules.orders.database.orders_db import OrdersDb


@dataclass(frozen=True)
class ConfirmOrderStockCommand:
    order_id: UUID


class ConfirmOrderStockCommandHandler:
    def __init__(self, clock: Clock, db: OrdersDb) -> None:
        self._clock = clock
        self._db = db

    async def handle(self, order_id: UUID) -> Result[None]:
        order = await self._db.get_order(order_id)
        if order is None:
            return Result.success()
        order.confirm_stock(self._clock())
        self._db.update_order(order)
        await self._db.save_changes()
        return Result.success()


class OrderStockReservedIntegrationEventHandler:
    def __init__(self, handler: ConfirmOrderStockCommandHandler) -> None:
        self._handler = handler

    async def handle(self, ev: OrderStockReservedIntegrationEvent) -> None:
        res = await self._handler.handle(ev.order_id)
        if res.is_failure:
            raise AppException("ConfirmOrderStockCommand", res.error)
