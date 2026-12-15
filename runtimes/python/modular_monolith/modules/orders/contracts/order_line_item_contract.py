from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal
from uuid import UUID


@dataclass(frozen=True)
class OrderLineItemContract:
    product_id: UUID
    sku: str
    product_name: str
    quantity: int
    unit_price: Decimal
