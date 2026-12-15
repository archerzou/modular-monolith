from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.event_bus.events import IntegrationEvent
from modular_monolith.modules.inventory.contracts.reserved_order_line_contract import ReservedOrderLineContract


@dataclass(frozen=True)
class OrderStockReservedIntegrationEvent(IntegrationEvent):
    order_id: UUID
    order_number: str
    recipient_name: str
    shipping_street: str
    shipping_city: str
    shipping_country: str
    shipping_postal_code: str
    reserved_items: tuple[ReservedOrderLineContract, ...]
    customer_id: UUID | None = None
