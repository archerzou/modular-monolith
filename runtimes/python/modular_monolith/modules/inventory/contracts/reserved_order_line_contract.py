from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID


@dataclass(frozen=True)
class ReservedOrderLineContract:
    product_id: UUID
    sku: str
    product_name: str
    quantity: int
