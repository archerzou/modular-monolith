from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.domain import DomainEvent


@dataclass(frozen=True)
class ShipmentFulfilmentStartedDomainEvent(DomainEvent):
    """Raised once, when the warehouse first moves a shipment out of Pending."""

    shipment_id: UUID
    shipment_number: str
    order_id: UUID
