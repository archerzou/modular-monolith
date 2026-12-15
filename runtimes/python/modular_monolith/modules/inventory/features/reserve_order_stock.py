from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.domain import Result
from modular_monolith.common.event_bus.events import EventBus
from modular_monolith.common.kernel import AppException, Clock
from modular_monolith.modules.inventory.contracts import (
    OrderStockRejectedIntegrationEvent,
    OrderStockReservedIntegrationEvent,
    ReservedOrderLineContract,
)
from modular_monolith.modules.inventory.database.inventory_db import InventoryDb
from modular_monolith.modules.inventory.domain import (
    OrderStockRejectedDomainEvent,
    OrderStockReservedDomainEvent,
    ReservedLineSnapshot,
    StockReservation,
)
from modular_monolith.modules.orders.contracts import OrderPlacedIntegrationEvent

MAX_REJECTION_REASON_LENGTH = 1000
"""The length of `rejection_reason` in `inventory.stock_reservations` and `orders.orders`."""


def summarize_shortages(shortages: list[str], max_length: int = MAX_REJECTION_REASON_LENGTH) -> str:
    """The shortage sentences joined into one reason that fits the column: as many whole sentences as fit,
    then how many more lines cannot be reserved. An order with many lines would otherwise fail its insert on
    every delivery and never be rejected."""
    reason = " ".join(shortages)
    if len(reason) <= max_length:
        return reason

    def left_out(count: int) -> str:
        return "1 more line cannot be reserved." if count == 1 else f"{count} more lines cannot be reserved."

    kept: list[str] = []
    for index, sentence in enumerate(shortages):
        if len(" ".join([*kept, sentence, left_out(len(shortages) - index - 1)])) > max_length:
            break
        kept.append(sentence)
    return " ".join([*kept, left_out(len(shortages) - len(kept))])


@dataclass(frozen=True)
class ReserveOrderStockLine:
    product_id: UUID
    sku: str
    product_name: str
    quantity: int


@dataclass(frozen=True)
class ReserveOrderStockCommand:
    order_id: UUID
    order_number: str
    recipient_name: str
    shipping_street: str
    shipping_city: str
    shipping_country: str
    shipping_postal_code: str
    lines: tuple[ReserveOrderStockLine, ...]
    customer_id: UUID | None = None


class ReserveOrderStockCommandHandler:
    def __init__(self, clock: Clock, db: InventoryDb) -> None:
        self._clock = clock
        self._db = db

    async def handle(self, command: ReserveOrderStockCommand) -> Result[None]:
        await self._db.lock_order(command.order_id)
        if await self._db.is_order_cancelled(command.order_id):
            return Result.success()
        existing = await self._db.get_reservation_by_order_id(command.order_id)
        if existing is not None:
            return Result.success()

        now = self._clock()
        distinct_ids = sorted({line.product_id for line in command.lines})
        locked_items = await self._db.get_by_product_ids_for_update(distinct_ids)

        shortages: list[str] = []
        for line in command.lines:
            stock_item = locked_items.get(line.product_id)
            if stock_item is None:
                shortages.append(f"SKU '{line.sku}' has not been provisioned in warehouse inventory.")
                continue
            if stock_item.available_quantity < line.quantity:
                shortages.append(
                    f"SKU '{line.sku}' requested {line.quantity} but only {stock_item.available_quantity} available."
                )

        if shortages:
            rejected = StockReservation.create_rejected(
                order_id=command.order_id,
                order_number=command.order_number,
                recipient_name=command.recipient_name,
                reason=summarize_shortages(shortages),
                utc_now=now,
            )
            self._db.insert_reservation(rejected)
            await self._db.save_changes()
            return Result.success()

        reserved_snapshots: list[ReservedLineSnapshot] = []
        for line in command.lines:
            stock_item = locked_items[line.product_id]
            res = stock_item.reserve(line.quantity, command.order_number, now)
            if res.is_failure:
                return Result.failure(res.error)
            self._db.update_stock_item(stock_item)
            self._db.insert_movement(res.value)
            reserved_snapshots.append(
                ReservedLineSnapshot(
                    product_id=line.product_id,
                    sku=stock_item.sku,
                    product_name=stock_item.product_name,
                    quantity=line.quantity,
                )
            )

        reservation = StockReservation.create_reserved(
            customer_id=command.customer_id,
            order_id=command.order_id,
            order_number=command.order_number,
            recipient_name=command.recipient_name,
            shipping_street=command.shipping_street,
            shipping_city=command.shipping_city,
            shipping_country=command.shipping_country,
            shipping_postal_code=command.shipping_postal_code,
            items=reserved_snapshots,
            utc_now=now,
        )
        self._db.insert_reservation(reservation)
        await self._db.save_changes()
        return Result.success()


class OrderStockReservedDomainEventHandler:
    def __init__(self, event_bus: EventBus) -> None:
        self._event_bus = event_bus

    async def handle(self, ev: OrderStockReservedDomainEvent) -> None:
        lines = tuple(
            ReservedOrderLineContract(i.product_id, i.sku, i.product_name, i.quantity) for i in ev.reserved_items
        )
        await self._event_bus.publish(
            OrderStockReservedIntegrationEvent(
                customer_id=ev.customer_id,
                id=ev.id,
                occurred_on_utc=ev.occurred_on_utc,
                order_id=ev.order_id,
                order_number=ev.order_number,
                recipient_name=ev.recipient_name,
                shipping_street=ev.shipping_street,
                shipping_city=ev.shipping_city,
                shipping_country=ev.shipping_country,
                shipping_postal_code=ev.shipping_postal_code,
                reserved_items=lines,
            )
        )


class OrderStockRejectedDomainEventHandler:
    def __init__(self, event_bus: EventBus) -> None:
        self._event_bus = event_bus

    async def handle(self, ev: OrderStockRejectedDomainEvent) -> None:
        await self._event_bus.publish(
            OrderStockRejectedIntegrationEvent(
                id=ev.id,
                occurred_on_utc=ev.occurred_on_utc,
                order_id=ev.order_id,
                order_number=ev.order_number,
                reason=ev.reason,
            )
        )


class OrderPlacedIntegrationEventHandler:
    def __init__(self, handler: ReserveOrderStockCommandHandler) -> None:
        self._handler = handler

    async def handle(self, ev: OrderPlacedIntegrationEvent) -> None:
        lines = tuple(ReserveOrderStockLine(i.product_id, i.sku, i.product_name, i.quantity) for i in ev.items)
        res = await self._handler.handle(
            ReserveOrderStockCommand(
                customer_id=ev.customer_id,
                order_id=ev.order_id,
                order_number=ev.order_number,
                recipient_name=ev.customer_name,
                shipping_street=ev.shipping_street,
                shipping_city=ev.shipping_city,
                shipping_country=ev.shipping_country,
                shipping_postal_code=ev.shipping_postal_code,
                lines=lines,
            )
        )
        if res.is_failure:
            raise AppException("ReserveOrderStockCommand", res.error)
