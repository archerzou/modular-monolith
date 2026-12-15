from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.domain import Result
from modular_monolith.common.kernel import AppException, Clock
from modular_monolith.modules.orders.database.orders_db import OrdersDb
from modular_monolith.modules.shipments.contracts import ShipmentFulfilmentStartedIntegrationEvent


@dataclass(frozen=True)
class MarkOrderFulfilmentStartedCommand:
    order_id: UUID


class MarkOrderFulfilmentStartedCommandHandler:
    """Records under the order's row lock that the warehouse started, so a later cancellation is refused."""

    def __init__(self, clock: Clock, db: OrdersDb) -> None:
        self._clock = clock
        self._db = db

    async def handle(self, order_id: UUID) -> Result[None]:
        order = await self._db.get_order(order_id)
        if order is None:
            return Result.success()
        order.mark_fulfilment_started(self._clock())
        self._db.update_order(order)
        await self._db.save_changes()
        return Result.success()


class ShipmentFulfilmentStartedIntegrationEventHandler:
    def __init__(self, handler: MarkOrderFulfilmentStartedCommandHandler) -> None:
        self._handler = handler

    async def handle(self, ev: ShipmentFulfilmentStartedIntegrationEvent) -> None:
        res = await self._handler.handle(ev.order_id)
        if res.is_failure:
            raise AppException("MarkOrderFulfilmentStartedCommand", res.error)
