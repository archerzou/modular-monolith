from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from fastapi import APIRouter

from modular_monolith.common.database import PostgresQueryExecutor
from modular_monolith.common.event_bus.events import EventBus
from modular_monolith.common.event_bus.subscriptions import Subscriptions
from modular_monolith.common.inbox import subscribe_idempotent
from modular_monolith.common.kernel import Clock
from modular_monolith.common.outbox import OutboxOptions, OutboxProcessor
from modular_monolith.modules.inventory.contracts import OrderStockReservedIntegrationEvent
from modular_monolith.modules.orders.contracts import OrderCancelledIntegrationEvent
from modular_monolith.modules.shipments.database.migrations import apply_shipments_migrations
from modular_monolith.modules.shipments.database.shipments_db import ShipmentsDb
from modular_monolith.modules.shipments.domain import (
    ShipmentDeliveredDomainEvent,
    ShipmentDispatchedDomainEvent,
    ShipmentFulfilmentStartedDomainEvent,
)
from modular_monolith.modules.shipments.features.cancel_shipment_by_order import (
    CancelShipmentByOrderCommandHandler,
    OrderCancelledIntegrationEventHandler,
)
from modular_monolith.modules.shipments.features.confirm_shipment_delivery import (
    ConfirmShipmentDeliveryCommandHandler,
    ShipmentDeliveredDomainEventHandler,
    register_confirm_shipment_delivery_endpoint,
)
from modular_monolith.modules.shipments.features.create_shipment_for_order import (
    CreateShipmentForOrderCommandHandler,
    OrderStockReservedIntegrationEventHandler,
)
from modular_monolith.modules.shipments.features.dispatch_shipment import (
    DispatchShipmentCommandHandler,
    ShipmentDispatchedDomainEventHandler,
    register_dispatch_shipment_endpoint,
)
from modular_monolith.modules.shipments.features.get_shipment_by_id import (
    GetShipmentByIdQueryHandler,
    register_get_shipment_by_id_endpoint,
)
from modular_monolith.modules.shipments.features.get_shipments import (
    GetShipmentsQueryHandler,
    register_get_shipments_endpoint,
)
from modular_monolith.modules.shipments.features.mark_shipment_packed import (
    MarkShipmentPackedCommandHandler,
    register_mark_shipment_packed_endpoint,
)
from modular_monolith.modules.shipments.features.start_shipment_picking import (
    ShipmentFulfilmentStartedDomainEventHandler,
    StartShipmentPickingCommandHandler,
    register_start_shipment_picking_endpoint,
)


@dataclass(frozen=True)
class ShipmentsModule:
    router: APIRouter
    db: ShipmentsDb
    outbox: OutboxProcessor


def build_shipments_module(
    pool: Any,
    query_executor: PostgresQueryExecutor,
    event_bus: EventBus,
    subscriptions: Subscriptions,
    clock: Clock,
    outbox_options: OutboxOptions,
) -> ShipmentsModule:
    db = ShipmentsDb(pool)
    create_for_order_h = CreateShipmentForOrderCommandHandler(clock, db)
    start_picking_h = StartShipmentPickingCommandHandler(clock, db)
    mark_packed_h = MarkShipmentPackedCommandHandler(clock, db)
    dispatch_h = DispatchShipmentCommandHandler(clock, db)
    deliver_h = ConfirmShipmentDeliveryCommandHandler(clock, db)
    cancel_by_order_h = CancelShipmentByOrderCommandHandler(clock, db)
    get_shipments_q = GetShipmentsQueryHandler(query_executor)
    get_by_id_q = GetShipmentByIdQueryHandler(query_executor)
    dispatched_ev_h = ShipmentDispatchedDomainEventHandler(event_bus)
    delivered_ev_h = ShipmentDeliveredDomainEventHandler(event_bus)
    db.on(ShipmentDispatchedDomainEvent, "ShipmentDispatchedDomainEventHandler", dispatched_ev_h.handle)
    db.on(ShipmentDeliveredDomainEvent, "ShipmentDeliveredDomainEventHandler", delivered_ev_h.handle)
    fulfilment_ev_h = ShipmentFulfilmentStartedDomainEventHandler(event_bus)
    db.on(
        ShipmentFulfilmentStartedDomainEvent,
        "ShipmentFulfilmentStartedDomainEventHandler",
        fulfilment_ev_h.handle,
    )
    stock_reserved_ie_h = OrderStockReservedIntegrationEventHandler(create_for_order_h)
    order_cancelled_ie_h = OrderCancelledIntegrationEventHandler(cancel_by_order_h)
    subscribe_idempotent(
        subscriptions,
        db,
        OrderStockReservedIntegrationEvent,
        "shipments.order-stock-reserved",
        "OrderStockReservedIntegrationEventHandler",
        stock_reserved_ie_h.handle,
    )
    subscribe_idempotent(
        subscriptions,
        db,
        OrderCancelledIntegrationEvent,
        "shipments.order-cancelled",
        "OrderCancelledIntegrationEventHandler",
        order_cancelled_ie_h.handle,
    )

    router = APIRouter(tags=["Shipments"])
    register_get_shipments_endpoint(router, get_shipments_q.handle)
    register_get_shipment_by_id_endpoint(router, get_by_id_q.handle)
    # The status changes open their own transaction, and only once the transition is accepted.
    register_start_shipment_picking_endpoint(router, start_picking_h.handle)
    register_mark_shipment_packed_endpoint(router, mark_packed_h.handle)
    register_dispatch_shipment_endpoint(router, dispatch_h.handle)
    register_confirm_shipment_delivery_endpoint(router, deliver_h.handle)

    return ShipmentsModule(
        router=router,
        db=db,
        outbox=OutboxProcessor(db, outbox_options),
    )


__all__ = [
    "ShipmentsModule",
    "apply_shipments_migrations",
    "build_shipments_module",
]
