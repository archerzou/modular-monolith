package io.modularmonolith.modules.shipments.features;

import io.modularmonolith.common.AppException;
import io.modularmonolith.common.Clock;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.eventbus.IIntegrationEventHandler;
import io.modularmonolith.modules.orders.contracts.OrderCancelledIntegrationEvent;
import io.modularmonolith.modules.shipments.database.ShipmentsDb;
import io.modularmonolith.modules.shipments.domain.shipments.Shipment;
import java.util.Optional;
import java.util.UUID;
import java.util.function.Function;

/** The CancelShipmentByOrder use case: its request types, handler, endpoint and event handlers. */
public final class CancelShipmentByOrder {
    private CancelShipmentByOrder() {
    }

    public static record CancelShipmentByOrderCommand(UUID orderId) {
    }

    public static final class CancelShipmentByOrderCommandHandler {
            private final Clock clock;
        private final ShipmentsDb uow;

        public CancelShipmentByOrderCommandHandler(Clock clock, ShipmentsDb uow) {
            this.clock = clock;
            this.uow = uow;
        }
        public Result<Void> handle(CancelShipmentByOrderCommand cmd) {
            return uow.inTransaction(() -> {
                uow.lockOrder(cmd.orderId());
                uow.recordCancellation(cmd.orderId());
                Optional<Shipment> opt = uow.getByOrderForUpdate(cmd.orderId());
                if (opt.isEmpty()) {
                    return Result.success();
                }
                Shipment s = opt.get();
                Result<Void> r = s.cancelBeforeDispatch(clock.utcNow());
                if (r.isSuccess()) {
                    uow.update(s);
                }
                return Result.success();
            });
        }
    }

    public static final class OrderCancelledIntegrationEventHandler
            implements IIntegrationEventHandler<OrderCancelledIntegrationEvent> {
        private final Function<CancelShipmentByOrderCommand, Result<Void>> handler;

        public OrderCancelledIntegrationEventHandler(Function<CancelShipmentByOrderCommand, Result<Void>> handler) {
            this.handler = handler;
        }

        @Override
        public Class<OrderCancelledIntegrationEvent> eventType() {
            return OrderCancelledIntegrationEvent.class;
        }

        @Override
        public void handle(OrderCancelledIntegrationEvent ev) {
            Result<Void> r = handler.apply(new CancelShipmentByOrderCommand(ev.orderId()));
            if (r.isFailure()) {
                throw new AppException("CancelShipmentByOrderCommand", r.error());
            }
        }
    }
}
