from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal
from uuid import UUID

from modular_monolith.common.domain import DomainEvent


@dataclass(frozen=True)
class ProductPriceUpdatedDomainEvent(DomainEvent):
    product_id: UUID
    sku: str
    previous_unit_price: Decimal
    new_unit_price: Decimal
    currency: str
