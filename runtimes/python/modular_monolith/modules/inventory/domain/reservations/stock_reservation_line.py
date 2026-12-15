from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.domain import new_uuid


@dataclass(frozen=True)
class StockReservationLine:
    id: UUID
    stock_reservation_id: UUID
    product_id: UUID
    sku: str
    product_name: str
    quantity: int

    @staticmethod
    def create(
        reservation_id: UUID,
        product_id: UUID,
        sku: str,
        product_name: str,
        quantity: int,
    ) -> StockReservationLine:
        return StockReservationLine(
            id=new_uuid(),
            stock_reservation_id=reservation_id,
            product_id=product_id,
            sku=sku,
            product_name=product_name,
            quantity=quantity,
        )
