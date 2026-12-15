package io.modularmonolith.modules.inventory.features;

import io.modularmonolith.common.AppException;
import io.modularmonolith.common.Clock;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.eventbus.IIntegrationEventHandler;
import io.modularmonolith.modules.catalog.contracts.ProductDiscontinuedIntegrationEvent;
import io.modularmonolith.modules.inventory.database.InventoryDb;
import io.modularmonolith.modules.inventory.domain.stock.StockItem;
import java.util.Optional;
import java.util.UUID;
import java.util.function.Function;

/** The MarkStockDiscontinued use case: its request types, handler, endpoint and event handlers. */
public final class MarkStockDiscontinued {
    private MarkStockDiscontinued() {
    }

    public static record MarkStockDiscontinuedCommand(UUID productId) {
    }

    public static final class MarkStockDiscontinuedCommandHandler {
            private final Clock clock;
        private final InventoryDb uow;

        public MarkStockDiscontinuedCommandHandler(Clock clock, InventoryDb uow) {
            this.clock = clock;
            this.uow = uow;
        }
        public Result<Void> handle(MarkStockDiscontinuedCommand cmd) {
            return uow.inTransaction(() -> {
                uow.lockProduct(cmd.productId());
                // Recorded even without a stock item: product-published may be handled after this event.
                uow.recordDiscontinuedProduct(cmd.productId());
                Optional<StockItem> opt = uow.getByProductId(cmd.productId());
                if (opt.isEmpty()) {
                    return Result.success();
                }
                StockItem item = opt.get();
                item.markDiscontinued(clock.utcNow());
                uow.updateStockItem(item);
                return Result.success();
            });
        }
    }

    public static final class ProductDiscontinuedIntegrationEventHandler
            implements IIntegrationEventHandler<ProductDiscontinuedIntegrationEvent> {
        private final Function<MarkStockDiscontinuedCommand, Result<Void>> handler;

        public ProductDiscontinuedIntegrationEventHandler(Function<MarkStockDiscontinuedCommand, Result<Void>> handler) {
            this.handler = handler;
        }

        @Override
        public Class<ProductDiscontinuedIntegrationEvent> eventType() {
            return ProductDiscontinuedIntegrationEvent.class;
        }

        @Override
        public void handle(ProductDiscontinuedIntegrationEvent ev) {
            Result<Void> r = handler.apply(new MarkStockDiscontinuedCommand(ev.productId()));
            if (r.isFailure()) {
                throw new AppException("MarkStockDiscontinuedCommand", r.error());
            }
        }
    }
}
