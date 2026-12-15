from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from uuid import UUID

from fastapi import APIRouter, Depends, Response
from pydantic import StrictInt

from modular_monolith.common.auth import AuthContext
from modular_monolith.common.domain import Result
from modular_monolith.common.kernel import Clock, Validator
from modular_monolith.common.web import RequestModel, no_content_response, problem_response, require_permission
from modular_monolith.modules.inventory.database.inventory_db import InventoryDb
from modular_monolith.modules.inventory.domain import InventoryErrors
from modular_monolith.modules.inventory.domain.purchase_orders.purchase_order import (
    DISCONTINUED,
    NOT_FOUND,
    REFERENCE_CONFLICT,
    STOCK_LIMIT,
)
from modular_monolith.modules.inventory.features.permissions import INVENTORY_MODIFY


@dataclass(frozen=True)
class ReceivePurchaseOrder:
    order_id: UUID
    quantity: int
    receipt_reference: str


class ReceivePurchaseOrderHandler:
    def __init__(self, clock: Clock, db: InventoryDb) -> None:
        self.clock = clock
        self.db = db

    async def handle(self, cmd: ReceivePurchaseOrder) -> Result[None]:
        reference = cmd.receipt_reference.strip()
        err = (
            Validator()
            .not_empty("ReceiptReference", reference)
            .max_length("ReceiptReference", reference, 100)
            .between("Quantity", cmd.quantity, 1, 1_000_000)
            .build_error()
        )
        if err is not None:
            return Result.failure(err)
        order = await self.db.lock_purchase_order(cmd.order_id)
        if order is None:
            return Result.failure(NOT_FOUND)
        prior = await self.db.get_receipt(order.id, reference)
        if prior is not None:
            return Result.success() if prior == cmd.quantity else Result.failure(REFERENCE_CONFLICT)
        now = self.clock()
        result = order.receive(cmd.quantity, now)
        if result.is_failure:
            return result
        items = await self.db.get_by_product_ids_for_update([order.product_id])
        item = items.get(order.product_id)
        if item is None:
            return Result.failure(InventoryErrors.stock_item_not_found(order.product_id))
        if item.is_discontinued:
            return Result.failure(DISCONTINUED)
        if item.quantity_on_hand > 2_147_483_647 - cmd.quantity:
            return Result.failure(STOCK_LIMIT)
        movement = item.restock(cmd.quantity, reference, now)
        if movement.is_failure:
            return Result.failure(movement.error)

        self.db.update_stock_item(item)
        self.db.insert_movement(movement.value)
        await self.db.update_purchase_order(order)
        await self.db.record_receipt(order.id, reference, cmd.quantity)
        await self.db.save_changes()
        return Result.success()


class ReceivePurchaseOrderRequest(RequestModel):
    receiptReference: str = ""
    quantity: StrictInt = 0


def register_receive_purchase_order(
    router: APIRouter, handler: Callable[[ReceivePurchaseOrder], Awaitable[Result[None]]]
) -> None:
    @router.post("/api/inventory/purchase-orders/{id}/receive", status_code=204)
    async def receive_purchase_order(
        id: UUID, body: ReceivePurchaseOrderRequest, _auth: AuthContext = Depends(require_permission(INVENTORY_MODIFY))
    ) -> Response:
        result = await handler(ReceivePurchaseOrder(id, body.quantity, body.receiptReference))
        return problem_response(result.error) if result.is_failure else no_content_response()
