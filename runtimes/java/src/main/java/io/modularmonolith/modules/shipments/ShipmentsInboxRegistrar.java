package io.modularmonolith.modules.shipments;

import io.modularmonolith.common.eventbus.EventBusSubscriptions;
import io.modularmonolith.common.inbox.Inbox;
import io.modularmonolith.modules.shipments.features.CancelShipmentByOrder.OrderCancelledIntegrationEventHandler;
import io.modularmonolith.modules.shipments.features.CreateShipmentForOrder.OrderStockReservedIntegrationEventHandler;

public final class ShipmentsInboxRegistrar {
    private ShipmentsInboxRegistrar() {
    }

    public static void registerAll(EventBusSubscriptions subscriptions, ShipmentsModule facade, Inbox inbox) {
        inbox.subscribe(subscriptions, "shipments.order-stock-reserved",
                new OrderStockReservedIntegrationEventHandler(facade::createShipmentForOrder));
        inbox.subscribe(subscriptions, "shipments.order-cancelled",
                new OrderCancelledIntegrationEventHandler(cmd -> facade.cancelByOrder(cmd.orderId())));
    }
}
