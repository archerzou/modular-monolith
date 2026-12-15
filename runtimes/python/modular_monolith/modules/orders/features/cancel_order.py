from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from uuid import UUID

from fastapi import APIRouter, Body, Depends, Response
from pydantic import ConfigDict, StrictStr

from modular_monolith.common.auth import AuthContext
from modular_monolith.common.domain import Result
from modular_monolith.common.event_bus.events import EventBus
from modular_monolith.common.kernel import Clock, Validator
from modular_monolith.common.web import RequestModel, no_content_response, problem_response, require_permission
from modular_monolith.modules.orders.contracts import OrderCancelledIntegrationEvent
from modular_monolith.modules.orders.database.orders_db import OrdersDb
from modular_monolith.modules.orders.domain import OrderCancelledDomainEvent, OrderErrors
from modular_monolith.modules.orders.features.permissions import ORDERS_CREATE, ORDERS_MANAGE


@dataclass(frozen=True)
class CancelOrderCommand:
    order_id: UUID
    reason: str
    customer_id: UUID | None = None


class CancelOrderCommandHandler:
    def __init__(self, clock: Clock, db: OrdersDb) -> None:
        self._clock = clock
        self._db = db

    async def handle(self, command: CancelOrderCommand) -> Result[None]:
        err = (
            Validator()
            .not_empty_uuid("OrderId", command.order_id)
            .max_length("Reason", command.reason, 500)
            .build_error()
        )
        if err is not None:
            return Result.failure(err)

        order = await self._db.get_order(command.order_id)
        if order is None or (command.customer_id is not None and command.customer_id != order.customer_id):
            return Result.failure(OrderErrors.not_found(command.order_id))

        res = order.cancel(command.reason, self._clock())
        if res.is_failure:
            return res

        self._db.update_order(order)
        await self._db.save_changes()
        return Result.success()


class OrderCancelledDomainEventHandler:
    def __init__(self, event_bus: EventBus) -> None:
        self._event_bus = event_bus

    async def handle(self, ev: OrderCancelledDomainEvent) -> None:
        await self._event_bus.publish(
            OrderCancelledIntegrationEvent(
                id=ev.id,
                occurred_on_utc=ev.occurred_on_utc,
                order_id=ev.order_id,
                order_number=ev.order_number,
                reason=ev.reason,
            )
        )


class CancelOrderRequest(RequestModel):
    model_config = ConfigDict(populate_by_name=True)
    reason: StrictStr | None = None


def register_cancel_order_endpoint(
    router: APIRouter, handler: Callable[[CancelOrderCommand], Awaitable[Result[None]]]
) -> None:
    @router.post("/api/orders/{order_id}/cancel", status_code=204)
    async def cancel_order(
        order_id: UUID,
        body: CancelOrderRequest | None = Body(default=None),
        auth: AuthContext = Depends(require_permission(ORDERS_CREATE)),
    ) -> Response:
        reason = body.reason if body and body.reason is not None else "Cancelled via API"
        customer_id = None if ORDERS_MANAGE in auth.permissions else auth.user_id
        res = await handler(CancelOrderCommand(order_id=order_id, reason=reason, customer_id=customer_id))
        if res.is_failure:
            return problem_response(res.error)
        return no_content_response()
