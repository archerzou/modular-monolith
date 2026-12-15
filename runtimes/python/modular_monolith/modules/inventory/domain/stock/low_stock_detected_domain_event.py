from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.domain import DomainEvent


@dataclass(frozen=True)
class LowStockDetectedDomainEvent(DomainEvent):
    product_id: UUID
    sku: str
    product_name: str
    available_quantity: int
    reorder_threshold: int
