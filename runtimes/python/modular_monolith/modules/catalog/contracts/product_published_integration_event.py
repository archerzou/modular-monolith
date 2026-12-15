from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal
from uuid import UUID

from modular_monolith.common.event_bus.events import IntegrationEvent


@dataclass(frozen=True)
class ProductPublishedIntegrationEvent(IntegrationEvent):
    product_id: UUID
    sku: str
    name: str
    unit_price: Decimal
    currency: str
