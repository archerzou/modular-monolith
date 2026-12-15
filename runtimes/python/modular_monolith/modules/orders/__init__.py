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
from modular_monolith.modules.catalog.contracts import CatalogPublicApi
from modular_monolith.modules.inventory.contracts import (
    OrderStockRejectedIntegrationEvent,
    OrderStockReservedIntegrationEvent,
)
from modular_monolith.modules.orders.database.migrations import apply_orders_migrations
from modular_monolith.modules.orders.database.orders_db import OrdersDb
from modular_monolith.modules.orders.domain import OrderCancelledDomainEvent, OrderPlacedDomainEvent
from modular_monolith.modules.orders.features.cancel_order import (
    CancelOrderCommandHandler,
    OrderCancelledDomainEventHandler,
    register_cancel_order_endpoint,
)
from modular_monolith.modules.orders.features.confirm_order_stock import (
    ConfirmOrderStockCommandHandler,
    OrderStockReservedIntegrationEventHandler,
)
from modular_monolith.modules.orders.features.get_order_by_id import (
    GetOrderByIdQueryHandler,
    register_get_order_by_id_endpoint,
)
from modular_monolith.modules.orders.features.get_orders import GetOrdersQueryHandler, register_get_orders_endpoint
from modular_monolith.modules.orders.features.get_orders_overview import (
    GetOrdersOverviewQueryHandler,
    register_get_orders_overview_endpoint,
)
from modular_monolith.modules.orders.features.mark_order_delivered import (
    MarkOrderDeliveredCommandHandler,
    ShipmentDeliveredIntegrationEventHandler,
)
from modular_monolith.modules.orders.features.mark_order_fulfilment_started import (
    MarkOrderFulfilmentStartedCommandHandler,
    ShipmentFulfilmentStartedIntegrationEventHandler,
)
from modular_monolith.modules.orders.features.mark_order_shipped import (
    MarkOrderShippedCommandHandler,
    ShipmentDispatchedIntegrationEventHandler,
)
from modular_monolith.modules.orders.features.place_order import (
    OrderPlacedDomainEventHandler,
    PlaceOrderCommandHandler,
    register_place_order_endpoint,
)
from modular_monolith.modules.orders.features.reject_order_stock import (
    OrderStockRejectedIntegrationEventHandler,
    RejectOrderStockCommandHandler,
)
from modular_monolith.modules.orders.features.update_customer_profile import UserProfileUpdatedIntegrationEventHandler
from modular_monolith.modules.orders.features.upsert_customer import (
    UpsertCustomerCommandHandler,
    UserRegisteredIntegrationEventHandler,
)
from modular_monolith.modules.shipments.contracts import (
    ShipmentDeliveredIntegrationEvent,
    ShipmentDispatchedIntegrationEvent,
    ShipmentFulfilmentStartedIntegrationEvent,
)
from modular_monolith.modules.users.contracts import UserProfileUpdatedIntegrationEvent, UserRegisteredIntegrationEvent


@dataclass(frozen=True)
class OrdersModule:
    router: APIRouter
    db: OrdersDb
    outbox: OutboxProcessor


def build_orders_module(
    pool: Any,
    query_executor: PostgresQueryExecutor,
    catalog_public_api: CatalogPublicApi,
    event_bus: EventBus,
    subscriptions: Subscriptions,
    clock: Clock,
    outbox_options: OutboxOptions,
) -> OrdersModule:
    db = OrdersDb(pool)
    upsert_cust_h = UpsertCustomerCommandHandler(clock, db)
    place_order_h = PlaceOrderCommandHandler(catalog_public_api, clock, db)
    cancel_order_h = CancelOrderCommandHandler(clock, db)
    confirm_stock_h = ConfirmOrderStockCommandHandler(clock, db)
    reject_stock_h = RejectOrderStockCommandHandler(clock, db)
    mark_shipped_h = MarkOrderShippedCommandHandler(clock, db)
    mark_delivered_h = MarkOrderDeliveredCommandHandler(clock, db)
    mark_fulfilment_h = MarkOrderFulfilmentStartedCommandHandler(clock, db)
    get_by_id_q = GetOrderByIdQueryHandler(query_executor)
    get_orders_q = GetOrdersQueryHandler(query_executor)
    get_overview_q = GetOrdersOverviewQueryHandler(query_executor)
    placed_ev_h = OrderPlacedDomainEventHandler(event_bus)
    cancelled_ev_h = OrderCancelledDomainEventHandler(event_bus)
    db.on(OrderPlacedDomainEvent, "OrderPlacedDomainEventHandler", placed_ev_h.handle)
    db.on(OrderCancelledDomainEvent, "OrderCancelledDomainEventHandler", cancelled_ev_h.handle)
    user_reg_ie_h = UserRegisteredIntegrationEventHandler(upsert_cust_h)
    user_prof_ie_h = UserProfileUpdatedIntegrationEventHandler(upsert_cust_h)
    stock_res_ie_h = OrderStockReservedIntegrationEventHandler(confirm_stock_h)
    stock_rej_ie_h = OrderStockRejectedIntegrationEventHandler(reject_stock_h)
    ship_disp_ie_h = ShipmentDispatchedIntegrationEventHandler(mark_shipped_h)
    ship_deliv_ie_h = ShipmentDeliveredIntegrationEventHandler(mark_delivered_h)
    ship_fulfil_ie_h = ShipmentFulfilmentStartedIntegrationEventHandler(mark_fulfilment_h)
    subscribe_idempotent(
        subscriptions,
        db,
        UserRegisteredIntegrationEvent,
        "orders.user-registered",
        "UserRegisteredIntegrationEventHandler",
        user_reg_ie_h.handle,
    )
    subscribe_idempotent(
        subscriptions,
        db,
        UserProfileUpdatedIntegrationEvent,
        "orders.user-profile-updated",
        "UserProfileUpdatedIntegrationEventHandler",
        user_prof_ie_h.handle,
    )
    subscribe_idempotent(
        subscriptions,
        db,
        OrderStockReservedIntegrationEvent,
        "orders.order-stock-reserved",
        "OrderStockReservedIntegrationEventHandler",
        stock_res_ie_h.handle,
    )
    subscribe_idempotent(
        subscriptions,
        db,
        OrderStockRejectedIntegrationEvent,
        "orders.order-stock-rejected",
        "OrderStockRejectedIntegrationEventHandler",
        stock_rej_ie_h.handle,
    )
    subscribe_idempotent(
        subscriptions,
        db,
        ShipmentDispatchedIntegrationEvent,
        "orders.shipment-dispatched",
        "ShipmentDispatchedIntegrationEventHandler",
        ship_disp_ie_h.handle,
    )
    subscribe_idempotent(
        subscriptions,
        db,
        ShipmentDeliveredIntegrationEvent,
        "orders.shipment-delivered",
        "ShipmentDeliveredIntegrationEventHandler",
        ship_deliv_ie_h.handle,
    )
    subscribe_idempotent(
        subscriptions,
        db,
        ShipmentFulfilmentStartedIntegrationEvent,
        "orders.shipment-fulfilment-started",
        "ShipmentFulfilmentStartedIntegrationEventHandler",
        ship_fulfil_ie_h.handle,
    )

    router = APIRouter(tags=["Orders"])
    register_place_order_endpoint(router, place_order_h.handle)
    register_get_orders_endpoint(router, get_orders_q.handle)
    register_get_orders_overview_endpoint(router, get_overview_q.handle)
    register_get_order_by_id_endpoint(router, get_by_id_q.handle)
    register_cancel_order_endpoint(router, db.transactional(cancel_order_h.handle))

    return OrdersModule(
        router=router,
        db=db,
        outbox=OutboxProcessor(db, outbox_options),
    )


__all__ = [
    "OrdersModule",
    "apply_orders_migrations",
    "build_orders_module",
]
