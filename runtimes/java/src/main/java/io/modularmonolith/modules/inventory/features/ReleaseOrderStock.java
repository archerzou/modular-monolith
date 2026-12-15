package io.modularmonolith.modules.inventory.features;

import io.modularmonolith.common.AppException;
import io.modularmonolith.common.Clock;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.eventbus.IIntegrationEventHandler;
import io.modularmonolith.modules.inventory.database.InventoryDb;
import io.modularmonolith.modules.inventory.domain.reservations.ReservationStatus;
import io.modularmonolith.modules.inventory.domain.reservations.StockReservation;
import io.modularmonolith.modules.inventory.domain.stock.StockItem;
import io.modularmonolith.modules.inventory.domain.stock.StockMovement;
import io.modularmonolith.modules.orders.contracts.OrderCancelledIntegrationEvent;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.function.Function;

/** The ReleaseOrderStock use case: its request types, handler, endpoint and event handlers. */
public final class ReleaseOrderStock {
    private ReleaseOrderStock() {
    }

    public static final class OrderCancelledIntegrationEventHandler
            implements IIntegrationEventHandler<OrderCancelledIntegrationEvent> {
        private final Function<ReleaseOrderStockCommand, Result<Void>> handler;

        public OrderCancelledIntegrationEventHandler(Function<ReleaseOrderStockCommand, Result<Void>> handler) {
            this.handler = handler;
        }

        @Override
        public Class<OrderCancelledIntegrationEvent> eventType() {
            return OrderCancelledIntegrationEvent.class;
        }

        @Override
        public void handle(OrderCancelledIntegrationEvent ev) {
            Result<Void> r = handler.apply(new ReleaseOrderStockCommand(ev.orderId(), ev.orderNumber()));
            if (r.isFailure()) {
                throw new AppException("ReleaseOrderStockCommand", r.error());
            }
        }
    }

    public static record ReleaseOrderStockCommand(UUID orderId, String orderNumber) {
    }

    public static final class ReleaseOrderStockCommandHandler {
                private final Clock clock;
        private final InventoryDb uow;

        public ReleaseOrderStockCommandHandler(Clock clock, InventoryDb uow) {
            this.clock = clock;
            this.uow = uow;
        }
        public Result<Void> handle(ReleaseOrderStockCommand cmd) {
            return uow.inTransaction(() -> {
                uow.lockOrder(cmd.orderId());
                uow.recordCancellation(cmd.orderId());
                Optional<StockReservation> opt = uow.getReservationByOrderId(cmd.orderId());
                if (opt.isEmpty() || opt.get().status() != ReservationStatus.Reserved) {
                    return Result.success();
                }
                StockReservation resv = opt.get();
                Instant now = clock.utcNow();
                List<UUID> ids = resv.lines().stream().map(StockReservation.ReservationLine::productId).distinct().sorted().toList();
                Map<UUID, StockItem> locked = uow.getByProductIdsForUpdate(ids);
                if (!resv.markReleased(now)) {
                    return Result.success();
                }
                List<StockMovement> movements = new ArrayList<>(resv.lines().size());
                for (StockReservation.ReservationLine line : resv.lines()) {
                    StockItem item = locked.get(line.productId());
                    if (item != null) {
                        movements.add(item.releaseReservation(line.quantity(), cmd.orderNumber(), now));
                    }
                }
                uow.saveStock(locked.values(), movements);
                uow.updateReservation(resv);
                return Result.success();
            });
        }
    }
}
