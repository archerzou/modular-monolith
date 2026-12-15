from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from uuid import UUID

from modular_monolith.common.domain import DomainEvent


@dataclass(frozen=True)
class ShipmentDeliveredDomainEvent(DomainEvent):
    shipment_id: UUID
    shipment_number: str
    order_id: UUID
    delivered_at_utc: datetime
