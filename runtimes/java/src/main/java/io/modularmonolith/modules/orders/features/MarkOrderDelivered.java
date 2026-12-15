package io.modularmonolith.modules.orders.features;

import io.modularmonolith.common.AppException;
import io.modularmonolith.common.Clock;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.eventbus.IIntegrationEventHandler;
import io.modularmonolith.modules.orders.database.OrdersDb;
import io.modularmonolith.modules.shipments.contracts.ShipmentDeliveredIntegrationEvent;
import java.util.UUID;
import java.util.function.Function;

/** The MarkOrderDelivered use case: its request types, handler, endpoint and event handlers. */
public final class MarkOrderDelivered {
    private MarkOrderDelivered() {
    }

    public static record MarkOrderDeliveredCommand(UUID orderId) {
    }

    public static final class MarkOrderDeliveredCommandHandler {
            private final Clock clock;
        private final OrdersDb uow;

        public MarkOrderDeliveredCommandHandler(Clock clock, OrdersDb uow) {
            this.clock = clock;
            this.uow = uow;
        }
        public Result<Void> handle(MarkOrderDeliveredCommand cmd) {
            return uow.inTransaction(() -> {
                uow.getOrderForUpdate(cmd.orderId()).ifPresent(o -> {
                    o.markDelivered(clock.utcNow());
                    uow.update(o);
                });
                return Result.success();
            });
        }
    }

    public static final class ShipmentDeliveredIntegrationEventHandler
            implements IIntegrationEventHandler<ShipmentDeliveredIntegrationEvent> {
        private final Function<MarkOrderDeliveredCommand, Result<Void>> handler;

        public ShipmentDeliveredIntegrationEventHandler(Function<MarkOrderDeliveredCommand, Result<Void>> handler) {
            this.handler = handler;
        }

        @Override
        public Class<ShipmentDeliveredIntegrationEvent> eventType() {
            return ShipmentDeliveredIntegrationEvent.class;
        }

        @Override
        public void handle(ShipmentDeliveredIntegrationEvent ev) {
            Result<Void> r = handler.apply(new MarkOrderDeliveredCommand(ev.orderId()));
            if (r.isFailure()) {
                throw new AppException("MarkOrderDeliveredCommand", r.error());
            }
        }
    }
}
