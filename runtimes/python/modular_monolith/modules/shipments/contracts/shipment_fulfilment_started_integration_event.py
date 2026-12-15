from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.event_bus.events import IntegrationEvent


@dataclass(frozen=True)
class ShipmentFulfilmentStartedIntegrationEvent(IntegrationEvent):
    """Tells Orders the warehouse started work on a shipment, so its order can no longer be cancelled."""

    shipment_id: UUID
    shipment_number: str
    order_id: UUID
