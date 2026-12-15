package io.modularmonolith.modules.orders.features;

import io.modularmonolith.common.AppException;
import io.modularmonolith.common.Clock;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.eventbus.IIntegrationEventHandler;
import io.modularmonolith.modules.orders.database.OrdersDb;
import io.modularmonolith.modules.shipments.contracts.ShipmentFulfilmentStartedIntegrationEvent;
import java.util.UUID;
import java.util.function.Function;

/** The MarkOrderFulfilmentStarted use case: records that the warehouse started, so a cancellation is refused. */
public final class MarkOrderFulfilmentStarted {
    private MarkOrderFulfilmentStarted() {
    }

    public static record MarkOrderFulfilmentStartedCommand(UUID orderId) {
    }

    /** Runs under the order's row lock, the same lock a cancellation takes. */
    public static final class MarkOrderFulfilmentStartedCommandHandler {
        private final Clock clock;
        private final OrdersDb uow;

        public MarkOrderFulfilmentStartedCommandHandler(Clock clock, OrdersDb uow) {
            this.clock = clock;
            this.uow = uow;
        }

        public Result<Void> handle(MarkOrderFulfilmentStartedCommand cmd) {
            return uow.inTransaction(() -> {
                uow.getOrderForUpdate(cmd.orderId()).ifPresent(o -> {
                    o.markFulfilmentStarted(clock.utcNow());
                    uow.update(o);
                });
                return Result.success();
            });
        }
    }

    public static final class ShipmentFulfilmentStartedIntegrationEventHandler
            implements IIntegrationEventHandler<ShipmentFulfilmentStartedIntegrationEvent> {
        private final Function<MarkOrderFulfilmentStartedCommand, Result<Void>> handler;

        public ShipmentFulfilmentStartedIntegrationEventHandler(
                Function<MarkOrderFulfilmentStartedCommand, Result<Void>> handler) {
            this.handler = handler;
        }

        @Override
        public Class<ShipmentFulfilmentStartedIntegrationEvent> eventType() {
            return ShipmentFulfilmentStartedIntegrationEvent.class;
        }

        @Override
        public void handle(ShipmentFulfilmentStartedIntegrationEvent ev) {
            Result<Void> r = handler.apply(new MarkOrderFulfilmentStartedCommand(ev.orderId()));
            if (r.isFailure()) {
                throw new AppException("MarkOrderFulfilmentStartedCommand", r.error());
            }
        }
    }
}
