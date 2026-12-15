from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.event_bus.events import IntegrationEvent


@dataclass(frozen=True)
class LowStockDetectedIntegrationEvent(IntegrationEvent):
    product_id: UUID
    sku: str
    product_name: str
    available_quantity: int
    reorder_threshold: int
