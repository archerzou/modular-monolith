package io.modularmonolith.modules.inventory.domain.purchaseorders;

import io.modularmonolith.common.domain.DomainError;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.domain.Uuids;
import java.time.Instant;
import java.util.UUID;

public record PurchaseOrder(UUID id, UUID productId, String supplier, int orderedQuantity, int receivedQuantity,
                            Status status, Instant createdAtUtc, Instant updatedAtUtc) {
    public enum Status { Open, PartiallyReceived, Received, Cancelled }

    public static final DomainError NOT_FOUND =
            DomainError.notFound("Inventory.PurchaseOrderNotFound", "Purchase order was not found.");
    public static final DomainError DISCONTINUED =
            DomainError.conflict("Inventory.ProductDiscontinued", "This product is discontinued.");
    public static final DomainError REFERENCE_CONFLICT =
            DomainError.conflict("Inventory.ReceiptConflict", "This receipt reference has a different quantity.");
    public static final DomainError STOCK_LIMIT =
            DomainError.conflict("Inventory.StockCapacityExceeded", "Receipt would exceed stock capacity.");

    public static PurchaseOrder open(UUID productId, String supplier, int quantity, Instant now) {
        return new PurchaseOrder(Uuids.newUuid(), productId, supplier, quantity, 0, Status.Open, now, now);
    }

    public Result<PurchaseOrder> receive(int quantity, Instant now) {
        if (status != Status.Open && status != Status.PartiallyReceived) {
            return Result.failure(DomainError.conflict("Inventory.PurchaseOrderClosed", "The purchase order is closed."));
        }
        if (quantity <= 0 || quantity > orderedQuantity - receivedQuantity) {
            return Result.failure(DomainError.conflict("Inventory.OverReceipt", "Quantity exceeds the outstanding balance."));
        }
        int total = receivedQuantity + quantity;
        Status next = total == orderedQuantity ? Status.Received : Status.PartiallyReceived;
        return Result.success(new PurchaseOrder(id, productId, supplier, orderedQuantity, total, next, createdAtUtc, now));
    }

    public Result<PurchaseOrder> cancel(Instant now) {
        if (status == Status.Received) {
            return Result.failure(DomainError.conflict("Inventory.PurchaseOrderClosed", "All ordered units were received."));
        }
        if (status == Status.Cancelled) {
            return Result.success(this);
        }
        return Result.success(new PurchaseOrder(id, productId, supplier, orderedQuantity, receivedQuantity,
                Status.Cancelled, createdAtUtc, now));
    }
}
