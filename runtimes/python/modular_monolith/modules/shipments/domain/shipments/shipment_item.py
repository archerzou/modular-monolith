from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.domain import new_uuid


@dataclass(frozen=True)
class ShipmentItem:
    id: UUID
    shipment_id: UUID
    product_id: UUID
    sku: str
    product_name: str
    quantity: int

    @staticmethod
    def create(
        shipment_id: UUID,
        product_id: UUID,
        sku: str,
        product_name: str,
        quantity: int,
    ) -> ShipmentItem:
        return ShipmentItem(
            id=new_uuid(),
            shipment_id=shipment_id,
            product_id=product_id,
            sku=sku,
            product_name=product_name,
            quantity=quantity,
        )
