from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.event_bus.events import IntegrationEvent


@dataclass(frozen=True)
class ProductDiscontinuedIntegrationEvent(IntegrationEvent):
    product_id: UUID
    sku: str
