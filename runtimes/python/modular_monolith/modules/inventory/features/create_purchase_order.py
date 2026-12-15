from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from uuid import UUID

from fastapi import APIRouter, Depends, Response
from fastapi.responses import JSONResponse
from pydantic import StrictInt

from modular_monolith.common.auth import AuthContext
from modular_monolith.common.domain import Result, new_uuid
from modular_monolith.common.kernel import Clock, Validator
from modular_monolith.common.web import EMPTY_UUID, RequestModel, problem_response, require_permission
from modular_monolith.modules.inventory.database.inventory_db import InventoryDb
from modular_monolith.modules.inventory.domain import InventoryErrors
from modular_monolith.modules.inventory.domain.purchase_orders.purchase_order import DISCONTINUED, PurchaseOrder
from modular_monolith.modules.inventory.features.permissions import INVENTORY_MODIFY


@dataclass(frozen=True)
class CreatePurchaseOrder:
    product_id: UUID
    supplier: str
    quantity: int


class CreatePurchaseOrderHandler:
    def __init__(self, db: InventoryDb, clock: Clock) -> None:
        self._db = db
        self.clock = clock

    async def handle(self, cmd: CreatePurchaseOrder) -> Result[UUID]:
        supplier = cmd.supplier.strip()
        err = (
            Validator()
            .not_empty_uuid("ProductId", cmd.product_id)
            .not_empty("Supplier", supplier)
            .max_length("Supplier", supplier, 120)
            .between("Quantity", cmd.quantity, 1, 1_000_000)
            .build_error()
        )
        if err is not None:
            return Result.failure(err)
        items = await self._db.get_by_product_ids_for_update([cmd.product_id])
        item = items.get(cmd.product_id)
        if item is None:
            return Result.failure(InventoryErrors.stock_item_not_found(cmd.product_id))
        if item.is_discontinued:
            return Result.failure(DISCONTINUED)
        now = self.clock()
        order = PurchaseOrder(new_uuid(), cmd.product_id, supplier, cmd.quantity, 0, "Open", now, now)
        await self._db.insert_purchase_order(order)
        return Result.success(order.id)


class CreatePurchaseOrderRequest(RequestModel):
    productId: UUID = EMPTY_UUID
    supplier: str = ""
    quantity: StrictInt = 0


def register_create_purchase_order(
    router: APIRouter, handler: Callable[[CreatePurchaseOrder], Awaitable[Result[UUID]]]
) -> None:
    @router.post("/api/inventory/purchase-orders", status_code=201)
    async def create_purchase_order(
        body: CreatePurchaseOrderRequest, _auth: AuthContext = Depends(require_permission(INVENTORY_MODIFY))
    ) -> Response:
        result = await handler(CreatePurchaseOrder(body.productId, body.supplier, body.quantity))
        if result.is_failure:
            return problem_response(result.error)
        return JSONResponse(status_code=201, content={"purchaseOrderId": str(result.value)})
