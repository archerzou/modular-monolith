from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from uuid import UUID

from fastapi import APIRouter, Depends, Response
from pydantic import ConfigDict, StrictInt

from modular_monolith.common.auth import AuthContext
from modular_monolith.common.domain import Result
from modular_monolith.common.event_bus.events import EventBus
from modular_monolith.common.kernel import INT32_MAX, Clock, Validator
from modular_monolith.common.web import RequestModel, no_content_response, problem_response, require_permission
from modular_monolith.modules.inventory.contracts import LowStockDetectedIntegrationEvent
from modular_monolith.modules.inventory.database.inventory_db import InventoryDb
from modular_monolith.modules.inventory.domain import InventoryErrors, LowStockDetectedDomainEvent
from modular_monolith.modules.inventory.features.permissions import INVENTORY_MODIFY


@dataclass(frozen=True)
class AdjustStockCommand:
    product_id: UUID
    quantity_delta: int
    reorder_threshold: int | None
    reason: str


class AdjustStockCommandHandler:
    def __init__(self, clock: Clock, db: InventoryDb) -> None:
        self._clock = clock
        self._db = db

    async def handle(self, command: AdjustStockCommand) -> Result[None]:
        v = (
            Validator()
            .not_empty_uuid("ProductId", command.product_id)
            .not_empty("Reason", command.reason)
            .max_length("Reason", command.reason, 250)
            .between("QuantityDelta", command.quantity_delta, -INT32_MAX, INT32_MAX)
        )
        if command.reorder_threshold is not None:
            v.less_than_or_equal("ReorderThreshold", command.reorder_threshold, INT32_MAX)
        err = v.build_error()
        if err is not None:
            return Result.failure(err)

        item = await self._db.get_by_product_id_for_update(command.product_id)
        if item is None:
            return Result.failure(InventoryErrors.stock_item_not_found(command.product_id))

        res = item.adjust(
            command.quantity_delta,
            command.reorder_threshold,
            command.reason,
            self._clock(),
        )
        if res.is_failure:
            return Result.failure(res.error)

        self._db.update_stock_item(item)
        self._db.insert_movement(res.value)
        await self._db.save_changes()
        return Result.success()


class LowStockDetectedDomainEventHandler:
    def __init__(self, event_bus: EventBus) -> None:
        self._event_bus = event_bus

    async def handle(self, ev: LowStockDetectedDomainEvent) -> None:
        await self._event_bus.publish(
            LowStockDetectedIntegrationEvent(
                id=ev.id,
                occurred_on_utc=ev.occurred_on_utc,
                product_id=ev.product_id,
                sku=ev.sku,
                product_name=ev.product_name,
                available_quantity=ev.available_quantity,
                reorder_threshold=ev.reorder_threshold,
            )
        )


class AdjustStockRequest(RequestModel):
    model_config = ConfigDict(populate_by_name=True)
    quantityDelta: StrictInt = 0
    reorderThreshold: StrictInt | None = None
    reason: str = ""


def register_adjust_stock_endpoint(
    router: APIRouter, handler: Callable[[AdjustStockCommand], Awaitable[Result[None]]]
) -> None:
    @router.put("/api/inventory/stock/{product_id}/adjust", status_code=204)
    async def adjust_stock(
        product_id: UUID,
        body: AdjustStockRequest,
        _auth: AuthContext = Depends(require_permission(INVENTORY_MODIFY)),
    ) -> Response:
        res = await handler(
            AdjustStockCommand(
                product_id=product_id,
                quantity_delta=body.quantityDelta,
                reorder_threshold=body.reorderThreshold,
                reason=body.reason,
            )
        )
        if res.is_failure:
            return problem_response(res.error)
        return no_content_response()
