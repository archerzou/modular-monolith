package io.modularmonolith.modules.inventory.features;

import io.modularmonolith.common.Clock;
import io.modularmonolith.common.auth.RequirePermission;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.web.ApiResults;
import io.modularmonolith.modules.inventory.database.InventoryDb;
import io.modularmonolith.modules.inventory.domain.purchaseorders.PurchaseOrder;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;

/** The CancelPurchaseOrder use case: its request types, handler, endpoint and event handlers. */
public final class CancelPurchaseOrder {
    private CancelPurchaseOrder() {
    }

    public static record CancelPurchaseOrderHandler(Clock clock, InventoryDb uow) {
        public Result<Void> handle(UUID id) {
            return uow.inTransaction(() -> {
                var locked = uow.lock(id);
                if (locked.isEmpty()) {
                    return Result.failure(PurchaseOrder.NOT_FOUND);
                }
                PurchaseOrder order = locked.get();
                if (order.status() == PurchaseOrder.Status.Cancelled) {
                    return Result.success();
                }
                Result<PurchaseOrder> cancelled = order.cancel(clock.utcNow());
                if (cancelled.isFailure()) {
                    return Result.failure(cancelled.error());
                }
                uow.update(cancelled.value());
                return Result.success();
            });
        }
    }

    @RestController
    public static final class CancelPurchaseOrderEndpoint {
        private final CancelPurchaseOrderHandler cancelPurchaseOrder;

        public CancelPurchaseOrderEndpoint(CancelPurchaseOrderHandler cancelPurchaseOrder) {
            this.cancelPurchaseOrder = cancelPurchaseOrder;
        }

        @PostMapping("/api/inventory/purchase-orders/{id}/cancel")
        @RequirePermission("inventory:modify")
        public ResponseEntity<Object> cancel(@PathVariable UUID id) {
            return ApiResults.noContent(cancelPurchaseOrder.handle(id));
        }
    }
}
