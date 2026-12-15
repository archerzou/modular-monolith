from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.domain import Result
from modular_monolith.common.kernel import AppException, Clock
from modular_monolith.modules.orders.contracts import OrderCancelledIntegrationEvent
from modular_monolith.modules.shipments.database.shipments_db import ShipmentsDb


@dataclass(frozen=True)
class CancelShipmentByOrderCommand:
    order_id: UUID


class CancelShipmentByOrderCommandHandler:
    def __init__(self, clock: Clock, db: ShipmentsDb) -> None:
        self._clock = clock
        self._db = db

    async def handle(self, order_id: UUID) -> Result[None]:
        await self._db.lock_order(order_id)
        await self._db.record_cancellation(order_id)
        shipment = await self._db.get_shipment_by_order_id(order_id)
        if shipment is None:
            return Result.success()

        res = shipment.cancel_before_dispatch(self._clock())
        if res.is_failure:
            return Result.success()

        self._db.update_shipment(shipment)
        await self._db.save_changes()
        return Result.success()


class OrderCancelledIntegrationEventHandler:
    def __init__(self, handler: CancelShipmentByOrderCommandHandler) -> None:
        self._handler = handler

    async def handle(self, ev: OrderCancelledIntegrationEvent) -> None:
        res = await self._handler.handle(ev.order_id)
        if res.is_failure:
            raise AppException("CancelShipmentByOrderCommand", res.error)
