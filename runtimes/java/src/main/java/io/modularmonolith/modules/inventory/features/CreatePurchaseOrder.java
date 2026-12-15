package io.modularmonolith.modules.inventory.features;

import io.modularmonolith.common.Clock;
import io.modularmonolith.common.ValidationSupport;
import io.modularmonolith.common.auth.RequirePermission;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.web.ApiResults;
import io.modularmonolith.modules.inventory.database.InventoryDb;
import io.modularmonolith.modules.inventory.domain.purchaseorders.PurchaseOrder;
import io.modularmonolith.modules.inventory.domain.stock.InventoryErrors;
import io.modularmonolith.modules.inventory.domain.stock.StockItem;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;

/** The CreatePurchaseOrder use case: its request types, handler, endpoint and event handlers. */
public final class CreatePurchaseOrder {
    private CreatePurchaseOrder() {
    }

    public static record CreatePurchaseOrderCommand(UUID productId, String supplier, int quantity) {
    }

    public static record CreatePurchaseOrderHandler(Clock clock, InventoryDb uow) {
        public Result<UUID> handle(CreatePurchaseOrderCommand cmd) {
            String supplier = cmd.supplier() == null ? "" : cmd.supplier().strip();
            var err = ValidationSupport.create().notEmptyUuid("ProductId", cmd.productId())
                    .notBlank("Supplier", supplier).maxCodePoints("Supplier", supplier, 120)
                    .between("Quantity", cmd.quantity(), 1, 1_000_000).build();
            if (err.isPresent()) {
                return Result.failure(err.get());
            }
            return uow.inTransaction(() -> {
                StockItem item = uow.getByProductIdsForUpdate(List.of(cmd.productId())).get(cmd.productId());
                if (item == null) {
                    return Result.failure(InventoryErrors.stockItemNotFound(cmd.productId()));
                }
                if (item.isDiscontinued()) {
                    return Result.failure(PurchaseOrder.DISCONTINUED);
                }
                PurchaseOrder order = PurchaseOrder.open(item.productId(), supplier, cmd.quantity(), clock.utcNow());
                uow.insert(order);
                return Result.success(order.id());
            });
        }
    }

    @RestController
    public static final class CreatePurchaseOrderEndpoint {
        private final CreatePurchaseOrderHandler createPurchaseOrder;

        public CreatePurchaseOrderEndpoint(CreatePurchaseOrderHandler createPurchaseOrder) {
            this.createPurchaseOrder = createPurchaseOrder;
        }

        public record CreateBody(UUID productId, JsonNode supplier, JsonNode quantity) {
        }

        @PostMapping("/api/inventory/purchase-orders")
        @RequirePermission("inventory:modify")
        public ResponseEntity<Object> create(@RequestBody CreateBody body) {
            return createPurchaseOrder.handle(new CreatePurchaseOrderCommand(
                            body.productId(), PurchaseOrderPayload.text(body.supplier()), PurchaseOrderPayload.quantity(body.quantity())))
                    .match(id -> ResponseEntity.status(201).contentType(MediaType.APPLICATION_JSON)
                            .body(Map.of("purchaseOrderId", id)), ApiResults::problem);
        }
    }
}
