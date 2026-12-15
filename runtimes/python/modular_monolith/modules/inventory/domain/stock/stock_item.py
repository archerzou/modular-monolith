from __future__ import annotations

from datetime import datetime
from uuid import UUID

from modular_monolith.common.domain import Entity, Result, new_uuid
from modular_monolith.modules.inventory.domain.stock.inventory_errors import InventoryErrors
from modular_monolith.modules.inventory.domain.stock.low_stock_detected_domain_event import LowStockDetectedDomainEvent
from modular_monolith.modules.inventory.domain.stock.stock_movement import StockMovement
from modular_monolith.modules.inventory.domain.stock.stock_movement_type import StockMovementType

MAX_QUANTITY_ON_HAND = 2_147_483_647
"""`quantity_on_hand` is a PostgreSQL `integer`."""


class StockItem(Entity):
    def __init__(
        self,
        stock_item_id: UUID,
        product_id: UUID,
        sku: str,
        product_name: str,
        quantity_on_hand: int,
        quantity_reserved: int,
        reorder_threshold: int,
        is_discontinued: bool,
        updated_at_utc: datetime,
        row_version: str | None = None,
    ) -> None:
        super().__init__()
        self.id = stock_item_id
        self.product_id = product_id
        self.sku = sku
        self.product_name = product_name
        self.quantity_on_hand = quantity_on_hand
        self.quantity_reserved = quantity_reserved
        self.reorder_threshold = reorder_threshold
        self.is_discontinued = is_discontinued
        self.updated_at_utc = updated_at_utc
        self.row_version = row_version

    @property
    def available_quantity(self) -> int:
        return self.quantity_on_hand - self.quantity_reserved

    @staticmethod
    def provision(
        product_id: UUID,
        sku: str,
        product_name: str,
        initial_quantity: int,
        reorder_threshold: int,
        utc_now: datetime,
    ) -> tuple[StockItem, StockMovement | None]:
        safe_initial = max(0, initial_quantity)
        item = StockItem(
            stock_item_id=new_uuid(),
            product_id=product_id,
            sku=sku.strip().upper(),
            product_name=product_name.strip(),
            quantity_on_hand=safe_initial,
            quantity_reserved=0,
            reorder_threshold=max(0, reorder_threshold),
            is_discontinued=False,
            updated_at_utc=utc_now,
        )
        movement = (
            StockMovement.create(
                stock_item_id=item.id,
                product_id=item.product_id,
                sku=item.sku,
                movement_type=StockMovementType.INITIAL_STOCK,
                quantity_delta=safe_initial,
                reference="Opening stock",
                occurred_at_utc=utc_now,
            )
            if safe_initial > 0
            else None
        )
        return item, movement

    def restock(self, quantity: int, reference: str, utc_now: datetime) -> Result[StockMovement]:
        if self.is_discontinued:
            return Result.failure(InventoryErrors.DISCONTINUED_PRODUCT)
        if quantity <= 0:
            return Result.failure(InventoryErrors.INVALID_QUANTITY)
        if quantity > MAX_QUANTITY_ON_HAND - self.quantity_on_hand:
            return Result.failure(InventoryErrors.STOCK_CAPACITY_EXCEEDED)

        self.quantity_on_hand += quantity
        self.updated_at_utc = utc_now
        clean_ref = reference.strip() if reference and reference.strip() else "Manual warehouse restock"
        return Result.success(
            StockMovement.create(
                stock_item_id=self.id,
                product_id=self.product_id,
                sku=self.sku,
                movement_type=StockMovementType.RESTOCK,
                quantity_delta=quantity,
                reference=clean_ref,
                occurred_at_utc=utc_now,
            )
        )

    def adjust(
        self,
        quantity_delta: int,
        new_reorder_threshold: int | None,
        reason: str,
        utc_now: datetime,
    ) -> Result[StockMovement]:
        projected = self.quantity_on_hand + quantity_delta
        if projected < self.quantity_reserved:
            return Result.failure(InventoryErrors.NEGATIVE_ON_HAND)
        if projected > MAX_QUANTITY_ON_HAND:
            return Result.failure(InventoryErrors.STOCK_CAPACITY_EXCEEDED)

        self.quantity_on_hand = projected
        if new_reorder_threshold is not None:
            self.reorder_threshold = max(0, new_reorder_threshold)
        self.updated_at_utc = utc_now
        self._check_low_stock_threshold()

        clean_reason = reason.strip() if reason and reason.strip() else "Inventory cycle count adjustment"
        return Result.success(
            StockMovement.create(
                stock_item_id=self.id,
                product_id=self.product_id,
                sku=self.sku,
                movement_type=StockMovementType.ADJUSTMENT,
                quantity_delta=quantity_delta,
                reference=clean_reason,
                occurred_at_utc=utc_now,
            )
        )

    def reserve(self, quantity: int, order_number: str, utc_now: datetime) -> Result[StockMovement]:
        if quantity <= 0:
            return Result.failure(InventoryErrors.INVALID_QUANTITY)
        if self.available_quantity < quantity:
            return Result.failure(InventoryErrors.insufficient_stock(self.sku, quantity, self.available_quantity))

        self.quantity_reserved += quantity
        self.updated_at_utc = utc_now
        self._check_low_stock_threshold()
        return Result.success(
            StockMovement.create(
                stock_item_id=self.id,
                product_id=self.product_id,
                sku=self.sku,
                movement_type=StockMovementType.RESERVED,
                quantity_delta=-quantity,
                reference=f"Reserved for order {order_number}",
                occurred_at_utc=utc_now,
            )
        )

    def release_reservation(self, quantity: int, order_number: str, utc_now: datetime) -> StockMovement:
        released = min(self.quantity_reserved, max(0, quantity))
        self.quantity_reserved -= released
        self.updated_at_utc = utc_now
        return StockMovement.create(
            stock_item_id=self.id,
            product_id=self.product_id,
            sku=self.sku,
            movement_type=StockMovementType.RELEASED,
            quantity_delta=released,
            reference=f"Released from cancelled order {order_number}",
            occurred_at_utc=utc_now,
        )

    def commit_dispatch(self, quantity: int, shipment_number: str, utc_now: datetime) -> StockMovement:
        committed = min(self.quantity_reserved, max(0, quantity))
        self.quantity_reserved -= committed
        self.quantity_on_hand = max(0, self.quantity_on_hand - committed)
        self.updated_at_utc = utc_now
        return StockMovement.create(
            stock_item_id=self.id,
            product_id=self.product_id,
            sku=self.sku,
            movement_type=StockMovementType.DISPATCHED,
            quantity_delta=-committed,
            reference=f"Dispatched in shipment {shipment_number}",
            occurred_at_utc=utc_now,
        )

    def dispatch_released(self, quantity: int, shipment_number: str, utc_now: datetime) -> StockMovement:
        """Takes shipped units off the shelf when their reservation was already released, without touching
        what other orders hold reserved."""
        dispatched = max(0, min(quantity, self.quantity_on_hand))
        self.quantity_on_hand -= dispatched
        self.updated_at_utc = utc_now
        return StockMovement.create(
            stock_item_id=self.id,
            product_id=self.product_id,
            sku=self.sku,
            movement_type=StockMovementType.DISPATCHED,
            quantity_delta=-dispatched,
            reference=f"Dispatched in shipment {shipment_number} after its order was cancelled",
            occurred_at_utc=utc_now,
        )

    def mark_discontinued(self, utc_now: datetime) -> None:
        self.is_discontinued = True
        self.updated_at_utc = utc_now

    def _check_low_stock_threshold(self) -> None:
        if self.available_quantity <= self.reorder_threshold and not self.is_discontinued:
            self._raise(
                LowStockDetectedDomainEvent(
                    product_id=self.product_id,
                    sku=self.sku,
                    product_name=self.product_name,
                    available_quantity=self.available_quantity,
                    reorder_threshold=self.reorder_threshold,
                )
            )
