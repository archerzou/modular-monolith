from __future__ import annotations

from datetime import datetime
from uuid import UUID

from modular_monolith.common.domain import Entity, new_uuid
from modular_monolith.modules.inventory.domain.stock.stock_movement_type import StockMovementType


class StockMovement(Entity):
    def __init__(
        self,
        movement_id: UUID,
        stock_item_id: UUID,
        product_id: UUID,
        sku: str,
        movement_type: StockMovementType,
        quantity_delta: int,
        reference: str,
        occurred_at_utc: datetime,
    ) -> None:
        super().__init__()
        self.id = movement_id
        self.stock_item_id = stock_item_id
        self.product_id = product_id
        self.sku = sku
        self.movement_type = movement_type
        self.quantity_delta = quantity_delta
        self.reference = reference
        self.occurred_at_utc = occurred_at_utc

    @staticmethod
    def create(
        stock_item_id: UUID,
        product_id: UUID,
        sku: str,
        movement_type: StockMovementType,
        quantity_delta: int,
        reference: str,
        occurred_at_utc: datetime,
    ) -> StockMovement:
        return StockMovement(
            movement_id=new_uuid(),
            stock_item_id=stock_item_id,
            product_id=product_id,
            sku=sku,
            movement_type=movement_type,
            quantity_delta=quantity_delta,
            reference=reference,
            occurred_at_utc=occurred_at_utc,
        )
