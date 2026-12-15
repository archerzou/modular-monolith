package io.modularmonolith.modules.shipments.features;

import io.modularmonolith.common.AppException;
import io.modularmonolith.common.Clock;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.eventbus.IIntegrationEventHandler;
import io.modularmonolith.modules.inventory.contracts.OrderStockReservedIntegrationEvent;
import io.modularmonolith.modules.shipments.database.ShipmentsDb;
import io.modularmonolith.modules.shipments.domain.shipments.Shipment;
import io.modularmonolith.modules.shipments.domain.shipments.ShipmentItemInput;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import java.util.function.Function;

/** The CreateShipmentForOrder use case: its request types, handler, endpoint and event handlers. */
public final class CreateShipmentForOrder {
    private CreateShipmentForOrder() {
    }

    public static record CreateShipmentForOrderCommand(
            UUID orderId,
            UUID customerId,
            String orderNumber,
            String recipientName,
            String shippingStreet,
            String shippingCity,
            String shippingCountry,
            String shippingPostalCode,
            List<ShipmentItemInput> items) {
    }

    public static final class CreateShipmentForOrderCommandHandler {
            private final Clock clock;
        private final ShipmentsDb uow;

        public CreateShipmentForOrderCommandHandler(Clock clock, ShipmentsDb uow) {
            this.clock = clock;
            this.uow = uow;
        }
        public Result<UUID> handle(CreateShipmentForOrderCommand cmd) {
            return uow.inTransaction(() -> {
                uow.lockOrder(cmd.orderId());
                if (uow.isCancelled(cmd.orderId())) {
                    return Result.success(null);
                }
                Optional<UUID> existing = uow.findIdByOrder(cmd.orderId());
                if (existing.isPresent()) {
                    return Result.success(existing.get());
                }
                Shipment s = Shipment.create(
                        cmd.orderId(), cmd.orderNumber(), cmd.recipientName(),
                        cmd.shippingStreet(), cmd.shippingCity(), cmd.shippingCountry(), cmd.shippingPostalCode(),
                        cmd.items(), clock.utcNow());
                uow.insert(s, cmd.customerId());
                return Result.success(s.id());
            });
        }
    }

    public static final class OrderStockReservedIntegrationEventHandler
            implements IIntegrationEventHandler<OrderStockReservedIntegrationEvent> {
        private final Function<CreateShipmentForOrderCommand, Result<UUID>> handler;

        public OrderStockReservedIntegrationEventHandler(Function<CreateShipmentForOrderCommand, Result<UUID>> handler) {
            this.handler = handler;
        }

        @Override
        public Class<OrderStockReservedIntegrationEvent> eventType() {
            return OrderStockReservedIntegrationEvent.class;
        }

        @Override
        public void handle(OrderStockReservedIntegrationEvent ev) {
            List<ShipmentItemInput> items = ev.reservedItems().stream()
                    .map(i -> new ShipmentItemInput(i.productId(), i.sku(), i.productName(), i.quantity()))
                    .toList();
            Result<UUID> r = handler.apply(new CreateShipmentForOrderCommand(
                    ev.orderId(), ev.customerId(), ev.orderNumber(), ev.recipientName(),
                    ev.shippingStreet(), ev.shippingCity(), ev.shippingCountry(), ev.shippingPostalCode(), items));
            if (r.isFailure()) {
                throw new AppException("CreateShipmentForOrderCommand", r.error());
            }
        }
    }
}
