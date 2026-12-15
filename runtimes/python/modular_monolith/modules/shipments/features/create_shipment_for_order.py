from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.domain import Result
from modular_monolith.common.kernel import AppException, Clock
from modular_monolith.modules.inventory.contracts import OrderStockReservedIntegrationEvent
from modular_monolith.modules.shipments.database.shipments_db import ShipmentsDb
from modular_monolith.modules.shipments.domain import Shipment, ShipmentItemInput


@dataclass(frozen=True)
class CreateShipmentForOrderCommand:
    order_id: UUID
    order_number: str
    recipient_name: str
    shipping_street: str
    shipping_city: str
    shipping_country: str
    shipping_postal_code: str
    items: tuple[ShipmentItemInput, ...]
    customer_id: UUID | None = None


class CreateShipmentForOrderCommandHandler:
    def __init__(self, clock: Clock, db: ShipmentsDb) -> None:
        self._clock = clock
        self._db = db

    async def handle(self, command: CreateShipmentForOrderCommand) -> Result[UUID]:
        await self._db.lock_order(command.order_id)
        if await self._db.is_order_cancelled(command.order_id):
            return Result.success(UUID(int=0))
        existing = await self._db.get_shipment_by_order_id(command.order_id)
        if existing is not None:
            return Result.success(existing.id)

        shipment = Shipment.create(
            order_id=command.order_id,
            order_number=command.order_number,
            recipient_name=command.recipient_name,
            shipping_street=command.shipping_street,
            shipping_city=command.shipping_city,
            shipping_country=command.shipping_country,
            shipping_postal_code=command.shipping_postal_code,
            items=command.items,
            utc_now=self._clock(),
        )
        self._db.insert_shipment(shipment, command.customer_id)
        await self._db.save_changes()
        return Result.success(shipment.id)


class OrderStockReservedIntegrationEventHandler:
    def __init__(self, handler: CreateShipmentForOrderCommandHandler) -> None:
        self._handler = handler

    async def handle(self, ev: OrderStockReservedIntegrationEvent) -> None:
        items = tuple(ShipmentItemInput(i.product_id, i.sku, i.product_name, i.quantity) for i in ev.reserved_items)
        res = await self._handler.handle(
            CreateShipmentForOrderCommand(
                customer_id=ev.customer_id,
                order_id=ev.order_id,
                order_number=ev.order_number,
                recipient_name=ev.recipient_name,
                shipping_street=ev.shipping_street,
                shipping_city=ev.shipping_city,
                shipping_country=ev.shipping_country,
                shipping_postal_code=ev.shipping_postal_code,
                items=items,
            )
        )
        if res.is_failure:
            raise AppException("CreateShipmentForOrderCommand", res.error)
