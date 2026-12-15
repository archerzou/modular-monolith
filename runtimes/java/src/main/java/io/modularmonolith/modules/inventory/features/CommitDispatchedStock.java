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
import io.modularmonolith.modules.shipments.contracts.ShipmentDispatchedIntegrationEvent;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.function.Function;

/** The CommitDispatchedStock use case: its request types, handler, endpoint and event handlers. */
public final class CommitDispatchedStock {
    private CommitDispatchedStock() {
    }

    public static record CommitDispatchedStockCommand(UUID orderId, String shipmentNumber) {
    }

    public static final class CommitDispatchedStockCommandHandler {
                private final Clock clock;
        private final InventoryDb uow;

        public CommitDispatchedStockCommandHandler(Clock clock, InventoryDb uow) {
            this.clock = clock;
            this.uow = uow;
        }
        public Result<Void> handle(CommitDispatchedStockCommand cmd) {
            return uow.inTransaction(() -> {
                // Same per-order lock as reserve and release, so a cancellation and a dispatch never interleave.
                uow.lockOrder(cmd.orderId());
                Optional<StockReservation> opt = uow.getReservationByOrderId(cmd.orderId());
                if (opt.isEmpty() || (opt.get().status() != ReservationStatus.Reserved
                        && opt.get().status() != ReservationStatus.Released)) {
                    return Result.success();
                }
                StockReservation resv = opt.get();
                boolean wasReleased = resv.status() == ReservationStatus.Released;
                Instant now = clock.utcNow();
                List<UUID> ids = resv.lines().stream().map(StockReservation.ReservationLine::productId).distinct().sorted().toList();
                Map<UUID, StockItem> locked = uow.getByProductIdsForUpdate(ids);
                if (!resv.markCommitted(now)) {
                    return Result.success();
                }
                List<StockMovement> movements = new ArrayList<>(resv.lines().size());
                for (StockReservation.ReservationLine line : resv.lines()) {
                    StockItem item = locked.get(line.productId());
                    if (item != null) {
                        movements.add(wasReleased
                                ? item.dispatchReleased(line.quantity(), cmd.shipmentNumber(), now)
                                : item.commitDispatch(line.quantity(), cmd.shipmentNumber(), now));
                    }
                }
                uow.saveStock(locked.values(), movements);
                uow.updateReservation(resv);
                return Result.success();
            });
        }
    }

    public static final class ShipmentDispatchedIntegrationEventHandler
            implements IIntegrationEventHandler<ShipmentDispatchedIntegrationEvent> {
        private final Function<CommitDispatchedStockCommand, Result<Void>> handler;

        public ShipmentDispatchedIntegrationEventHandler(Function<CommitDispatchedStockCommand, Result<Void>> handler) {
            this.handler = handler;
        }

        @Override
        public Class<ShipmentDispatchedIntegrationEvent> eventType() {
            return ShipmentDispatchedIntegrationEvent.class;
        }

        @Override
        public void handle(ShipmentDispatchedIntegrationEvent ev) {
            Result<Void> r = handler.apply(new CommitDispatchedStockCommand(ev.orderId(), ev.shipmentNumber()));
            if (r.isFailure()) {
                throw new AppException("CommitDispatchedStockCommand", r.error());
            }
        }
    }
}
