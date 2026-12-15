from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.domain import DomainEvent


@dataclass(frozen=True)
class OrderStockRejectedDomainEvent(DomainEvent):
    order_id: UUID
    order_number: str
    reason: str
