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
from modular_monolith.modules.catalog.contracts import (
    ProductDiscontinuedIntegrationEvent,
    ProductPublishedIntegrationEvent,
)
from modular_monolith.modules.inventory.database.inventory_db import InventoryDb
from modular_monolith.modules.inventory.database.migrations import apply_inventory_migrations
from modular_monolith.modules.inventory.domain import (
    LowStockDetectedDomainEvent,
    OrderStockRejectedDomainEvent,
    OrderStockReservedDomainEvent,
)
from modular_monolith.modules.inventory.features.adjust_stock import (
    AdjustStockCommandHandler,
    LowStockDetectedDomainEventHandler,
    register_adjust_stock_endpoint,
)
from modular_monolith.modules.inventory.features.cancel_purchase_order import (
    CancelPurchaseOrderHandler,
    register_cancel_purchase_order,
)
from modular_monolith.modules.inventory.features.commit_dispatched_stock import (
    CommitDispatchedStockCommandHandler,
    ShipmentDispatchedIntegrationEventHandler,
)
from modular_monolith.modules.inventory.features.create_purchase_order import (
    CreatePurchaseOrderHandler,
    register_create_purchase_order,
)
from modular_monolith.modules.inventory.features.demo_opening_stock import DemoOpeningStock
from modular_monolith.modules.inventory.features.get_purchase_orders import (
    ListPurchaseOrdersHandler,
    register_list_purchase_orders,
)
from modular_monolith.modules.inventory.features.get_stock_by_product import (
    GetStockByProductQueryHandler,
    register_get_stock_by_product_endpoint,
)
from modular_monolith.modules.inventory.features.get_stock_items import (
    GetStockItemsQueryHandler,
    register_get_stock_items_endpoint,
)
from modular_monolith.modules.inventory.features.get_stock_movements import (
    GetStockMovementsQueryHandler,
    register_get_stock_movements_endpoint,
)
from modular_monolith.modules.inventory.features.mark_stock_discontinued import (
    MarkStockDiscontinuedCommandHandler,
    ProductDiscontinuedIntegrationEventHandler,
)
from modular_monolith.modules.inventory.features.provision_stock_item import (
    ProductPublishedIntegrationEventHandler,
    ProvisionStockItemCommandHandler,
)
from modular_monolith.modules.inventory.features.receive_purchase_order import (
    ReceivePurchaseOrderHandler,
    register_receive_purchase_order,
)
from modular_monolith.modules.inventory.features.release_order_stock import (
    OrderCancelledIntegrationEventHandler,
    ReleaseOrderStockCommandHandler,
)
from modular_monolith.modules.inventory.features.reserve_order_stock import (
    OrderPlacedIntegrationEventHandler,
    OrderStockRejectedDomainEventHandler,
    OrderStockReservedDomainEventHandler,
    ReserveOrderStockCommandHandler,
)
from modular_monolith.modules.inventory.features.restock_item import (
    RestockItemCommandHandler,
    register_restock_item_endpoint,
)
from modular_monolith.modules.orders.contracts import OrderCancelledIntegrationEvent, OrderPlacedIntegrationEvent
from modular_monolith.modules.shipments.contracts import ShipmentDispatchedIntegrationEvent


@dataclass(frozen=True)
class InventoryModule:
    router: APIRouter
    db: InventoryDb
    outbox: OutboxProcessor
    opening_stock: DemoOpeningStock

    def enable_demo_opening_stock(self) -> None:
        """Gives the demo catalog its opening stock when it is provisioned; called only when seeding."""
        self.opening_stock.enable()


def build_inventory_module(
    pool: Any,
    query_executor: PostgresQueryExecutor,
    event_bus: EventBus,
    subscriptions: Subscriptions,
    clock: Clock,
    outbox_options: OutboxOptions,
) -> InventoryModule:
    db = InventoryDb(pool)
    provision_h = ProvisionStockItemCommandHandler(clock, db)
    restock_h = RestockItemCommandHandler(clock, db)
    adjust_h = AdjustStockCommandHandler(clock, db)
    reserve_h = ReserveOrderStockCommandHandler(clock, db)
    release_h = ReleaseOrderStockCommandHandler(clock, db)
    commit_h = CommitDispatchedStockCommandHandler(clock, db)
    discontinue_h = MarkStockDiscontinuedCommandHandler(clock, db)
    get_items_q = GetStockItemsQueryHandler(query_executor)
    get_by_prod_q = GetStockByProductQueryHandler(query_executor)
    get_movements_q = GetStockMovementsQueryHandler(query_executor)
    reserved_ev_h = OrderStockReservedDomainEventHandler(event_bus)
    rejected_ev_h = OrderStockRejectedDomainEventHandler(event_bus)
    low_stock_ev_h = LowStockDetectedDomainEventHandler(event_bus)
    db.on(OrderStockReservedDomainEvent, "OrderStockReservedDomainEventHandler", reserved_ev_h.handle)
    db.on(OrderStockRejectedDomainEvent, "OrderStockRejectedDomainEventHandler", rejected_ev_h.handle)
    db.on(LowStockDetectedDomainEvent, "LowStockDetectedDomainEventHandler", low_stock_ev_h.handle)
    opening_stock = DemoOpeningStock()
    pub_ie_h = ProductPublishedIntegrationEventHandler(provision_h, opening_stock)
    disc_ie_h = ProductDiscontinuedIntegrationEventHandler(discontinue_h)
    placed_ie_h = OrderPlacedIntegrationEventHandler(reserve_h)
    cancelled_ie_h = OrderCancelledIntegrationEventHandler(release_h)
    dispatched_ie_h = ShipmentDispatchedIntegrationEventHandler(commit_h)
    subscribe_idempotent(
        subscriptions,
        db,
        ProductPublishedIntegrationEvent,
        "inventory.product-published",
        "ProductPublishedIntegrationEventHandler",
        pub_ie_h.handle,
    )
    subscribe_idempotent(
        subscriptions,
        db,
        ProductDiscontinuedIntegrationEvent,
        "inventory.product-discontinued",
        "ProductDiscontinuedIntegrationEventHandler",
        disc_ie_h.handle,
    )
    subscribe_idempotent(
        subscriptions,
        db,
        OrderPlacedIntegrationEvent,
        "inventory.order-placed",
        "OrderPlacedIntegrationEventHandler",
        placed_ie_h.handle,
    )
    subscribe_idempotent(
        subscriptions,
        db,
        OrderCancelledIntegrationEvent,
        "inventory.order-cancelled",
        "OrderCancelledIntegrationEventHandler",
        cancelled_ie_h.handle,
    )
    subscribe_idempotent(
        subscriptions,
        db,
        ShipmentDispatchedIntegrationEvent,
        "inventory.shipment-dispatched",
        "ShipmentDispatchedIntegrationEventHandler",
        dispatched_ie_h.handle,
    )

    router = APIRouter(tags=["Inventory"])
    register_get_stock_items_endpoint(router, get_items_q.handle)
    register_get_stock_by_product_endpoint(router, get_by_prod_q.handle)
    register_restock_item_endpoint(router, db.transactional(restock_h.handle))
    register_adjust_stock_endpoint(router, db.transactional(adjust_h.handle))
    register_get_stock_movements_endpoint(router, get_movements_q.handle)
    register_create_purchase_order(router, db.transactional(CreatePurchaseOrderHandler(db, clock).handle))
    register_receive_purchase_order(router, db.transactional(ReceivePurchaseOrderHandler(clock, db).handle))
    register_cancel_purchase_order(router, db.transactional(CancelPurchaseOrderHandler(db, clock).handle))
    register_list_purchase_orders(router, ListPurchaseOrdersHandler(query_executor).handle)

    return InventoryModule(
        router=router,
        db=db,
        outbox=OutboxProcessor(db, outbox_options),
        opening_stock=opening_stock,
    )


__all__ = [
    "InventoryModule",
    "apply_inventory_migrations",
    "build_inventory_module",
]
