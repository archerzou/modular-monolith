from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.event_bus.events import IntegrationEvent


@dataclass(frozen=True)
class ShipmentDispatchedIntegrationEvent(IntegrationEvent):
    shipment_id: UUID
    shipment_number: str
    order_id: UUID
    carrier: str
    tracking_code: str
