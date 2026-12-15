from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID


@dataclass(frozen=True)
class ShipmentItemInput:
    product_id: UUID
    sku: str
    product_name: str
    quantity: int
