from __future__ import annotations

from collections.abc import Sequence
from datetime import datetime
from uuid import UUID

from modular_monolith.common.domain import Entity, new_uuid
from modular_monolith.modules.inventory.domain.reservations.order_stock_rejected_domain_event import (
    OrderStockRejectedDomainEvent,
)
from modular_monolith.modules.inventory.domain.reservations.order_stock_reserved_domain_event import (
    OrderStockReservedDomainEvent,
)
from modular_monolith.modules.inventory.domain.reservations.reservation_status import ReservationStatus
from modular_monolith.modules.inventory.domain.reservations.reserved_line_snapshot import ReservedLineSnapshot
from modular_monolith.modules.inventory.domain.reservations.stock_reservation_line import StockReservationLine


class StockReservation(Entity):
    def __init__(
        self,
        reservation_id: UUID,
        order_id: UUID,
        order_number: str,
        recipient_name: str,
        shipping_street: str,
        shipping_city: str,
        shipping_country: str,
        shipping_postal_code: str,
        status: ReservationStatus,
        rejection_reason: str | None,
        created_at_utc: datetime,
        updated_at_utc: datetime,
        lines: list[StockReservationLine],
    ) -> None:
        super().__init__()
        self.id = reservation_id
        self.order_id = order_id
        self.order_number = order_number
        self.recipient_name = recipient_name
        self.shipping_street = shipping_street
        self.shipping_city = shipping_city
        self.shipping_country = shipping_country
        self.shipping_postal_code = shipping_postal_code
        self.status = status
        self.rejection_reason = rejection_reason
        self.created_at_utc = created_at_utc
        self.updated_at_utc = updated_at_utc
        self._lines = list(lines)

    @property
    def lines(self) -> tuple[StockReservationLine, ...]:
        return tuple(self._lines)

    @staticmethod
    def create_reserved(
        order_id: UUID,
        order_number: str,
        recipient_name: str,
        shipping_street: str,
        shipping_city: str,
        shipping_country: str,
        shipping_postal_code: str,
        items: Sequence[ReservedLineSnapshot],
        utc_now: datetime,
        customer_id: UUID | None = None,
    ) -> StockReservation:
        res_id = new_uuid()
        lines = [StockReservationLine.create(res_id, i.product_id, i.sku, i.product_name, i.quantity) for i in items]
        reservation = StockReservation(
            reservation_id=res_id,
            order_id=order_id,
            order_number=order_number,
            recipient_name=recipient_name,
            shipping_street=shipping_street,
            shipping_city=shipping_city,
            shipping_country=shipping_country,
            shipping_postal_code=shipping_postal_code,
            status=ReservationStatus.RESERVED,
            rejection_reason=None,
            created_at_utc=utc_now,
            updated_at_utc=utc_now,
            lines=lines,
        )
        reservation._raise(
            OrderStockReservedDomainEvent(
                customer_id=customer_id,
                order_id=order_id,
                order_number=order_number,
                recipient_name=recipient_name,
                shipping_street=shipping_street,
                shipping_city=shipping_city,
                shipping_country=shipping_country,
                shipping_postal_code=shipping_postal_code,
                reserved_items=tuple(items),
            )
        )
        return reservation

    @staticmethod
    def create_rejected(
        order_id: UUID,
        order_number: str,
        recipient_name: str,
        reason: str,
        utc_now: datetime,
    ) -> StockReservation:
        reservation = StockReservation(
            reservation_id=new_uuid(),
            order_id=order_id,
            order_number=order_number,
            recipient_name=recipient_name,
            shipping_street="",
            shipping_city="",
            shipping_country="",
            shipping_postal_code="",
            status=ReservationStatus.REJECTED,
            rejection_reason=reason,
            created_at_utc=utc_now,
            updated_at_utc=utc_now,
            lines=[],
        )
        reservation._raise(OrderStockRejectedDomainEvent(order_id=order_id, order_number=order_number, reason=reason))
        return reservation

    def mark_released(self, utc_now: datetime) -> bool:
        if self.status != ReservationStatus.RESERVED:
            return False
        self.status = ReservationStatus.RELEASED
        self.updated_at_utc = utc_now
        return True

    def mark_committed(self, utc_now: datetime) -> bool:
        """Commits a reserved order on dispatch. A released one is committed too: the warehouse started before
        the cancellation landed, so the goods left even though the hold was given back."""
        if self.status not in (ReservationStatus.RESERVED, ReservationStatus.RELEASED):
            return False
        self.status = ReservationStatus.COMMITTED
        self.updated_at_utc = utc_now
        return True
