from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.event_bus.events import IntegrationEvent


@dataclass(frozen=True)
class OrderCancelledIntegrationEvent(IntegrationEvent):
    order_id: UUID
    order_number: str
    reason: str
