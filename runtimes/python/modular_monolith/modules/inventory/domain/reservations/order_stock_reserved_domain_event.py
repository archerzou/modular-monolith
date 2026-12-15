from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.domain import DomainEvent
from modular_monolith.modules.inventory.domain.reservations.reserved_line_snapshot import ReservedLineSnapshot


@dataclass(frozen=True)
class OrderStockReservedDomainEvent(DomainEvent):
    order_id: UUID
    order_number: str
    recipient_name: str
    shipping_street: str
    shipping_city: str
    shipping_country: str
    shipping_postal_code: str
    reserved_items: tuple[ReservedLineSnapshot, ...]
    customer_id: UUID | None = None
