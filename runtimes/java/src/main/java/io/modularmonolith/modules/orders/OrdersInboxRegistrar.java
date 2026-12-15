package io.modularmonolith.modules.orders;

import io.modularmonolith.common.eventbus.EventBusSubscriptions;
import io.modularmonolith.common.inbox.Inbox;
import io.modularmonolith.modules.orders.features.ConfirmOrderStock.OrderStockReservedIntegrationEventHandler;
import io.modularmonolith.modules.orders.features.MarkOrderDelivered.ShipmentDeliveredIntegrationEventHandler;
import io.modularmonolith.modules.orders.features.MarkOrderFulfilmentStarted.ShipmentFulfilmentStartedIntegrationEventHandler;
import io.modularmonolith.modules.orders.features.MarkOrderShipped.ShipmentDispatchedIntegrationEventHandler;
import io.modularmonolith.modules.orders.features.RejectOrderStock.OrderStockRejectedIntegrationEventHandler;
import io.modularmonolith.modules.orders.features.UpdateCustomerProfile.UserProfileUpdatedIntegrationEventHandler;
import io.modularmonolith.modules.orders.features.UpsertCustomer.UserRegisteredIntegrationEventHandler;

public final class OrdersInboxRegistrar {
    private OrdersInboxRegistrar() {
    }

    public static void registerAll(EventBusSubscriptions subscriptions, OrdersModule facade, Inbox inbox) {
        inbox.subscribe(subscriptions, "orders.user-registered",
                new UserRegisteredIntegrationEventHandler(facade::upsertCustomer));
        inbox.subscribe(subscriptions, "orders.user-profile-updated",
                new UserProfileUpdatedIntegrationEventHandler(facade::updateCustomerProfile));
        inbox.subscribe(subscriptions, "orders.order-stock-reserved",
                new OrderStockReservedIntegrationEventHandler(cmd -> facade.confirmStock(cmd.orderId())));
        inbox.subscribe(subscriptions, "orders.order-stock-rejected",
                new OrderStockRejectedIntegrationEventHandler(cmd -> facade.rejectStock(cmd.orderId(), cmd.reason())));
        inbox.subscribe(subscriptions, "orders.shipment-dispatched",
                new ShipmentDispatchedIntegrationEventHandler(cmd ->
                        facade.markShipped(cmd.orderId(), cmd.carrier(), cmd.trackingCode())));
        inbox.subscribe(subscriptions, "orders.shipment-delivered",
                new ShipmentDeliveredIntegrationEventHandler(cmd -> facade.markDelivered(cmd.orderId())));
        inbox.subscribe(subscriptions, "orders.shipment-fulfilment-started",
                new ShipmentFulfilmentStartedIntegrationEventHandler(cmd -> facade.markFulfilmentStarted(cmd.orderId())));
    }
}
