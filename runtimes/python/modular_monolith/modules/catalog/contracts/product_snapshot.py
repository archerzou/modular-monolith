from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal
from uuid import UUID


@dataclass(frozen=True)
class ProductSnapshot:
    product_id: UUID
    sku: str
    name: str
    unit_price: Decimal
    currency: str
    weight_grams: int
