from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.domain import Result
from modular_monolith.common.kernel import AppException, Clock
from modular_monolith.modules.inventory.database.inventory_db import InventoryDb
from modular_monolith.modules.inventory.domain import ReservationStatus
from modular_monolith.modules.shipments.contracts import ShipmentDispatchedIntegrationEvent


@dataclass(frozen=True)
class CommitDispatchedStockCommand:
    order_id: UUID
    shipment_number: str


class CommitDispatchedStockCommandHandler:
    def __init__(self, clock: Clock, db: InventoryDb) -> None:
        self._clock = clock
        self._db = db

    async def handle(self, command: CommitDispatchedStockCommand) -> Result[None]:
        # Same per-order lock as reserve and release, so a cancellation and a dispatch never interleave.
        await self._db.lock_order(command.order_id)
        reservation = await self._db.get_reservation_by_order_id(command.order_id)
        if reservation is None or reservation.status not in (ReservationStatus.RESERVED, ReservationStatus.RELEASED):
            return Result.success()
        was_released = reservation.status == ReservationStatus.RELEASED

        now = self._clock()
        product_ids = sorted({line.product_id for line in reservation.lines})
        locked_items = await self._db.get_by_product_ids_for_update(product_ids)

        if not reservation.mark_committed(now):
            return Result.success()

        self._db.update_reservation(reservation)
        for line in reservation.lines:
            stock_item = locked_items.get(line.product_id)
            if stock_item is not None:
                movement = (
                    stock_item.dispatch_released(line.quantity, command.shipment_number, now)
                    if was_released
                    else stock_item.commit_dispatch(line.quantity, command.shipment_number, now)
                )
                self._db.update_stock_item(stock_item)
                self._db.insert_movement(movement)

        await self._db.save_changes()
        return Result.success()


class ShipmentDispatchedIntegrationEventHandler:
    def __init__(self, handler: CommitDispatchedStockCommandHandler) -> None:
        self._handler = handler

    async def handle(self, ev: ShipmentDispatchedIntegrationEvent) -> None:
        res = await self._handler.handle(
            CommitDispatchedStockCommand(order_id=ev.order_id, shipment_number=ev.shipment_number)
        )
        if res.is_failure:
            raise AppException("CommitDispatchedStockCommand", res.error)
