package io.modularmonolith.modules.orders.features;

import io.modularmonolith.common.AppException;
import io.modularmonolith.common.Clock;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.eventbus.IIntegrationEventHandler;
import io.modularmonolith.modules.inventory.contracts.OrderStockReservedIntegrationEvent;
import io.modularmonolith.modules.orders.database.OrdersDb;
import java.util.UUID;
import java.util.function.Function;

/** The ConfirmOrderStock use case: its request types, handler, endpoint and event handlers. */
public final class ConfirmOrderStock {
    private ConfirmOrderStock() {
    }

    public static record ConfirmOrderStockCommand(UUID orderId) {
    }

    public static final class ConfirmOrderStockCommandHandler {
            private final Clock clock;
        private final OrdersDb uow;

        public ConfirmOrderStockCommandHandler(Clock clock, OrdersDb uow) {
            this.clock = clock;
            this.uow = uow;
        }
        public Result<Void> handle(ConfirmOrderStockCommand cmd) {
            return uow.inTransaction(() -> {
                uow.getOrderForUpdate(cmd.orderId()).ifPresent(o -> {
                    o.confirmStock(clock.utcNow());
                    uow.update(o);
                });
                return Result.success();
            });
        }
    }

    public static final class OrderStockReservedIntegrationEventHandler
            implements IIntegrationEventHandler<OrderStockReservedIntegrationEvent> {
        private final Function<ConfirmOrderStockCommand, Result<Void>> handler;

        public OrderStockReservedIntegrationEventHandler(Function<ConfirmOrderStockCommand, Result<Void>> handler) {
            this.handler = handler;
        }

        @Override
        public Class<OrderStockReservedIntegrationEvent> eventType() {
            return OrderStockReservedIntegrationEvent.class;
        }

        @Override
        public void handle(OrderStockReservedIntegrationEvent ev) {
            Result<Void> r = handler.apply(new ConfirmOrderStockCommand(ev.orderId()));
            if (r.isFailure()) {
                throw new AppException("ConfirmOrderStockCommand", r.error());
            }
        }
    }
}
