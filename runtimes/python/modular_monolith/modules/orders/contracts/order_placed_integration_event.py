from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.event_bus.events import IntegrationEvent
from modular_monolith.modules.orders.contracts.order_line_item_contract import OrderLineItemContract


@dataclass(frozen=True)
class OrderPlacedIntegrationEvent(IntegrationEvent):
    order_id: UUID
    order_number: str
    customer_id: UUID
    customer_name: str
    customer_email: str
    shipping_street: str
    shipping_city: str
    shipping_country: str
    shipping_postal_code: str
    items: tuple[OrderLineItemContract, ...]
