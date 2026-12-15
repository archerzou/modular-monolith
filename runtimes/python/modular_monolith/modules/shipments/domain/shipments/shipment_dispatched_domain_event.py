from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.domain import DomainEvent


@dataclass(frozen=True)
class ShipmentDispatchedDomainEvent(DomainEvent):
    shipment_id: UUID
    shipment_number: str
    order_id: UUID
    carrier: str
    tracking_code: str
