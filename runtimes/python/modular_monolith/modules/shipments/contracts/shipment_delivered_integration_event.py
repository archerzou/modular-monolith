from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from uuid import UUID

from modular_monolith.common.event_bus.events import IntegrationEvent


@dataclass(frozen=True)
class ShipmentDeliveredIntegrationEvent(IntegrationEvent):
    shipment_id: UUID
    shipment_number: str
    order_id: UUID
    delivered_at_utc: datetime
