package io.modularmonolith.modules.inventory.features;

import io.modularmonolith.common.AppException;
import io.modularmonolith.common.Clock;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.eventbus.IEventBus;
import io.modularmonolith.common.eventbus.IIntegrationEventHandler;
import io.modularmonolith.common.outbox.IDomainEventHandler;
import io.modularmonolith.modules.inventory.contracts.OrderStockRejectedIntegrationEvent;
import io.modularmonolith.modules.inventory.contracts.OrderStockReservedIntegrationEvent;
import io.modularmonolith.modules.inventory.contracts.ReservedOrderLineContract;
import io.modularmonolith.modules.inventory.database.InventoryDb;
import io.modularmonolith.modules.inventory.domain.reservations.OrderStockRejectedDomainEvent;
import io.modularmonolith.modules.inventory.domain.reservations.OrderStockReservedDomainEvent;
import io.modularmonolith.modules.inventory.domain.reservations.ReservedLineSnapshot;
import io.modularmonolith.modules.inventory.domain.reservations.StockReservation;
import io.modularmonolith.modules.inventory.domain.stock.StockItem;
import io.modularmonolith.modules.inventory.domain.stock.StockMovement;
import io.modularmonolith.modules.orders.contracts.OrderPlacedIntegrationEvent;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.function.Function;

/** The ReserveOrderStock use case: its request types, handler, endpoint and event handlers. */
public final class ReserveOrderStock {
    private ReserveOrderStock() {
    }

    public static final class OrderPlacedIntegrationEventHandler
            implements IIntegrationEventHandler<OrderPlacedIntegrationEvent> {
        private final Function<ReserveOrderStockCommand, Result<Void>> handler;

        public OrderPlacedIntegrationEventHandler(Function<ReserveOrderStockCommand, Result<Void>> handler) {
            this.handler = handler;
        }

        @Override
        public Class<OrderPlacedIntegrationEvent> eventType() {
            return OrderPlacedIntegrationEvent.class;
        }

        @Override
        public void handle(OrderPlacedIntegrationEvent ev) {
            List<ReserveOrderStockLine> lines = ev.items().stream()
                    .map(i -> new ReserveOrderStockLine(i.productId(), i.sku(), i.productName(), i.quantity()))
                    .toList();
            Result<Void> r = handler.apply(new ReserveOrderStockCommand(
                    ev.orderId(), ev.customerId(), ev.orderNumber(),
                    ev.recipientName() == null ? ev.customerName() : ev.recipientName(),
                    ev.shippingStreet(), ev.shippingCity(), ev.shippingCountry(), ev.shippingPostalCode(), lines));
            if (r.isFailure()) {
                throw new AppException("ReserveOrderStockCommand", r.error());
            }
        }
    }

    public static final class OrderStockRejectedDomainEventHandler implements IDomainEventHandler<OrderStockRejectedDomainEvent> {
        private final IEventBus eventBus;

        public OrderStockRejectedDomainEventHandler(IEventBus eventBus) {
            this.eventBus = eventBus;
        }

        @Override
        public Class<OrderStockRejectedDomainEvent> eventType() {
            return OrderStockRejectedDomainEvent.class;
        }

        @Override
        public void handle(OrderStockRejectedDomainEvent ev) {
            eventBus.publish(new OrderStockRejectedIntegrationEvent(
                    ev.id(), ev.occurredOnUtc(), ev.orderId(), ev.orderNumber(), ev.reason()));
        }
    }

    public static final class OrderStockReservedDomainEventHandler implements IDomainEventHandler<OrderStockReservedDomainEvent> {
        private final IEventBus eventBus;

        public OrderStockReservedDomainEventHandler(IEventBus eventBus) {
            this.eventBus = eventBus;
        }

        @Override
        public Class<OrderStockReservedDomainEvent> eventType() {
            return OrderStockReservedDomainEvent.class;
        }

        @Override
        public void handle(OrderStockReservedDomainEvent ev) {
            List<ReservedOrderLineContract> lines = ev.reservedItems().stream()
                    .map(i -> new ReservedOrderLineContract(i.productId(), i.sku(), i.productName(), i.quantity()))
                    .toList();
            eventBus.publish(new OrderStockReservedIntegrationEvent(
                    ev.id(), ev.occurredOnUtc(), ev.orderId(), ev.customerId(), ev.orderNumber(), ev.recipientName(),
                    ev.shippingStreet(), ev.shippingCity(), ev.shippingCountry(), ev.shippingPostalCode(), lines));
        }
    }

    public static record ReserveOrderStockCommand(
            UUID orderId,
            UUID customerId,
            String orderNumber,
            String recipientName,
            String shippingStreet,
            String shippingCity,
            String shippingCountry,
            String shippingPostalCode,
            List<ReserveOrderStockLine> lines) {
    }

    public static final class ReserveOrderStockCommandHandler {
                private final Clock clock;
        private final InventoryDb uow;

        public ReserveOrderStockCommandHandler(Clock clock, InventoryDb uow) {
            this.clock = clock;
            this.uow = uow;
        }
        public Result<Void> handle(ReserveOrderStockCommand cmd) {
            return uow.inTransaction(() -> {
                uow.lockOrder(cmd.orderId());
                if (uow.isCancelled(cmd.orderId())) {
                    return Result.success();
                }
                if (uow.getReservationByOrderId(cmd.orderId()).isPresent()) {
                    return Result.success();
                }
                Instant now = clock.utcNow();
                List<UUID> sortedIds = cmd.lines().stream()
                        .map(ReserveOrderStockLine::productId).distinct().sorted().toList();
                Map<UUID, StockItem> locked = uow.getByProductIdsForUpdate(sortedIds);

                List<String> shortages = new ArrayList<>();
                for (ReserveOrderStockLine line : cmd.lines()) {
                    StockItem item = locked.get(line.productId());
                    if (item == null) {
                        shortages.add("SKU '" + line.sku() + "' has not been provisioned in warehouse inventory.");
                    } else if (item.availableQuantity() < line.quantity()) {
                        shortages.add("SKU '" + item.sku() + "' requested " + line.quantity()
                                + " but only " + item.availableQuantity() + " available.");
                    }
                }

                if (!shortages.isEmpty()) {
                    StockReservation rejected = StockReservation.createRejected(
                            cmd.orderId(), cmd.orderNumber(), cmd.recipientName(), describeShortages(shortages), now);
                    uow.insertReservation(rejected);
                    return Result.success();
                }

                List<ReservedLineSnapshot> snapshots = new ArrayList<>(cmd.lines().size());
                List<StockMovement> movements = new ArrayList<>(cmd.lines().size());
                for (ReserveOrderStockLine line : cmd.lines()) {
                    StockItem item = locked.get(line.productId());
                    Result<StockMovement> mov = item.reserve(line.quantity(), cmd.orderNumber(), now);
                    if (mov.isFailure()) {
                        return Result.failure(mov.error());
                    }
                    movements.add(mov.value());
                    snapshots.add(new ReservedLineSnapshot(line.productId(), item.sku(), item.productName(), line.quantity()));
                }
                uow.saveStock(locked.values(), movements);

                StockReservation reserved = StockReservation.createReserved(
                        cmd.orderId(), cmd.customerId(), cmd.orderNumber(), cmd.recipientName(),
                        cmd.shippingStreet(), cmd.shippingCity(), cmd.shippingCountry(), cmd.shippingPostalCode(),
                        snapshots, now);
                uow.insertReservation(reserved);
                return Result.success();
            });
        }
    }

    /** The width of {@code rejection_reason} in {@code inventory.stock_reservations} and {@code orders.orders}. */
    public static final int MAX_REJECTION_REASON_LENGTH = 1000;

    /**
     * Joins one sentence per short line. When they do not all fit in {@link #MAX_REJECTION_REASON_LENGTH}, keeps as
     * many whole sentences as fit and ends with how many lines were left out.
     */
    public static String describeShortages(List<String> shortages) {
        String reason = String.join(" ", shortages);
        if (reason.length() <= MAX_REJECTION_REASON_LENGTH) {
            return reason;
        }
        StringBuilder summary = new StringBuilder();
        int shown = 0;
        while (shown < shortages.size()) {
            String next = summary.isEmpty() ? shortages.get(shown) : " " + shortages.get(shown);
            String omittedIfStoppedHere = " " + moreLinesShort(shortages.size() - shown - 1);
            if (summary.length() + next.length() + omittedIfStoppedHere.length() > MAX_REJECTION_REASON_LENGTH) {
                break;
            }
            summary.append(next);
            shown++;
        }
        String omitted = moreLinesShort(shortages.size() - shown);
        return summary.isEmpty() ? omitted : summary.append(' ').append(omitted).toString();
    }

    private static String moreLinesShort(int count) {
        return count == 1 ? "1 more line cannot be reserved." : count + " more lines cannot be reserved.";
    }

    public static record ReserveOrderStockLine(UUID productId, String sku, String productName, int quantity) {
    }
}
