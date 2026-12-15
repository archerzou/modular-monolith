package io.modularmonolith.modules.inventory;

import io.modularmonolith.common.eventbus.EventBusSubscriptions;
import io.modularmonolith.common.inbox.Inbox;
import io.modularmonolith.modules.inventory.features.CommitDispatchedStock.ShipmentDispatchedIntegrationEventHandler;
import io.modularmonolith.modules.inventory.features.MarkStockDiscontinued.ProductDiscontinuedIntegrationEventHandler;
import io.modularmonolith.modules.inventory.features.ProvisionStockItem.ProductPublishedIntegrationEventHandler;
import io.modularmonolith.modules.inventory.features.ReleaseOrderStock.OrderCancelledIntegrationEventHandler;
import io.modularmonolith.modules.inventory.features.ReserveOrderStock.OrderPlacedIntegrationEventHandler;

public final class InventoryInboxRegistrar {
    private InventoryInboxRegistrar() {
    }

    public static void registerAll(EventBusSubscriptions subscriptions, InventoryModule facade, Inbox inbox) {
        inbox.subscribe(subscriptions, "inventory.product-published",
                new ProductPublishedIntegrationEventHandler(facade::provisionStockItem, facade.demoOpeningStock()));
        inbox.subscribe(subscriptions, "inventory.product-discontinued",
                new ProductDiscontinuedIntegrationEventHandler(facade::markDiscontinued));
        inbox.subscribe(subscriptions, "inventory.order-placed",
                new OrderPlacedIntegrationEventHandler(facade::reserveOrderStock));
        inbox.subscribe(subscriptions, "inventory.order-cancelled",
                new OrderCancelledIntegrationEventHandler(facade::releaseOrderStock));
        inbox.subscribe(subscriptions, "inventory.shipment-dispatched",
                new ShipmentDispatchedIntegrationEventHandler(facade::commitDispatchedStock));
    }
}
