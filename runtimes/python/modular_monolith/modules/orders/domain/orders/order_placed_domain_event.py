from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.domain import DomainEvent
from modular_monolith.modules.orders.domain.orders.order_line_snapshot import OrderLineSnapshot


@dataclass(frozen=True)
class OrderPlacedDomainEvent(DomainEvent):
    order_id: UUID
    order_number: str
    customer_id: UUID
    customer_name: str
    customer_email: str
    shipping_street: str
    shipping_city: str
    shipping_country: str
    shipping_postal_code: str
    items: tuple[OrderLineSnapshot, ...]
