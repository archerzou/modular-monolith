package io.modularmonolith.modules.inventory.domain.stock;

import io.modularmonolith.common.domain.Entity;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.domain.Uuids;
import java.time.Instant;
import java.util.Locale;
import java.util.UUID;

public final class StockItem extends Entity {
    public record ProvisionedStock(StockItem item, StockMovement initialMovement) {
    }

    private UUID id;
    private UUID productId;
    private String sku;
    private String productName;
    private int quantityOnHand;
    private int quantityReserved;
    private int reorderThreshold;
    private boolean discontinued;
    private Instant updatedAtUtc;

    private StockItem() {
    }

    public static ProvisionedStock provision(
            UUID productId,
            String sku,
            String productName,
            int initialQuantity,
            int reorderThreshold,
            Instant utcNow) {
        int safeInitial = Math.max(0, initialQuantity);
        StockItem item = new StockItem();
        item.id = Uuids.newUuid();
        item.productId = productId;
        item.sku = sku.trim().toUpperCase(Locale.ROOT);
        item.productName = productName.trim();
        item.quantityOnHand = safeInitial;
        item.quantityReserved = 0;
        item.reorderThreshold = Math.max(0, reorderThreshold);
        item.discontinued = false;
        item.updatedAtUtc = utcNow;

        StockMovement mov = safeInitial > 0
                ? StockMovement.create(item.id, item.productId, item.sku, StockMovementType.InitialStock,
                        safeInitial, "Opening stock", utcNow)
                : null;
        return new ProvisionedStock(item, mov);
    }

    public static StockItem rehydrate(
            UUID id,
            UUID productId,
            String sku,
            String productName,
            int quantityOnHand,
            int quantityReserved,
            int reorderThreshold,
            boolean discontinued,
            Instant updatedAtUtc) {
        StockItem item = new StockItem();
        item.id = id;
        item.productId = productId;
        item.sku = sku;
        item.productName = productName;
        item.quantityOnHand = quantityOnHand;
        item.quantityReserved = quantityReserved;
        item.reorderThreshold = reorderThreshold;
        item.discontinued = discontinued;
        item.updatedAtUtc = updatedAtUtc;
        return item;
    }

    public Result<StockMovement> restock(int quantity, String reference, Instant utcNow) {
        if (discontinued) {
            return Result.failure(InventoryErrors.DISCONTINUED_RESTOCK_FORBIDDEN);
        }
        if (quantity <= 0) {
            return Result.failure(InventoryErrors.INVALID_QUANTITY);
        }
        quantityOnHand += quantity;
        updatedAtUtc = utcNow;
        String ref = (reference == null || reference.isBlank()) ? "Manual warehouse restock" : reference.trim();
        return Result.success(StockMovement.create(id, productId, sku, StockMovementType.Restock, quantity, ref, utcNow));
    }

    public Result<StockMovement> adjust(int quantityDelta, Integer newReorderThreshold, String reason, Instant utcNow) {
        int projected = quantityOnHand + quantityDelta;
        if (projected < quantityReserved) {
            return Result.failure(InventoryErrors.NEGATIVE_ON_HAND);
        }
        quantityOnHand = projected;
        if (newReorderThreshold != null) {
            reorderThreshold = Math.max(0, newReorderThreshold);
        }
        updatedAtUtc = utcNow;
        checkLowStock(utcNow);
        String ref = (reason == null || reason.isBlank()) ? "Inventory cycle count adjustment" : reason.trim();
        return Result.success(StockMovement.create(id, productId, sku, StockMovementType.Adjustment, quantityDelta, ref, utcNow));
    }

    public Result<StockMovement> reserve(int quantity, String orderNumber, Instant utcNow) {
        if (quantity <= 0) {
            return Result.failure(InventoryErrors.INVALID_QUANTITY);
        }
        if (availableQuantity() < quantity) {
            return Result.failure(InventoryErrors.insufficientStock(sku, quantity, availableQuantity()));
        }
        quantityReserved += quantity;
        updatedAtUtc = utcNow;
        checkLowStock(utcNow);
        return Result.success(StockMovement.create(
                id, productId, sku, StockMovementType.Reserved, -quantity, "Reserved for order " + orderNumber, utcNow));
    }

    public StockMovement releaseReservation(int quantity, String orderNumber, Instant utcNow) {
        int released = Math.min(quantityReserved, Math.max(0, quantity));
        quantityReserved -= released;
        updatedAtUtc = utcNow;
        return StockMovement.create(
                id, productId, sku, StockMovementType.Released, released, "Released from cancelled order " + orderNumber, utcNow);
    }

    public StockMovement commitDispatch(int quantity, String shipmentNumber, Instant utcNow) {
        int committed = Math.min(quantityReserved, Math.max(0, quantity));
        quantityReserved -= committed;
        quantityOnHand = Math.max(0, quantityOnHand - committed);
        updatedAtUtc = utcNow;
        return StockMovement.create(
                id, productId, sku, StockMovementType.Dispatched, -committed, "Dispatched in shipment " + shipmentNumber, utcNow);
    }

    /**
     * Takes shipped units off the shelf when their reservation was already released, without touching what other
     * orders hold reserved.
     */
    public StockMovement dispatchReleased(int quantity, String shipmentNumber, Instant utcNow) {
        int dispatched = Math.max(0, Math.min(quantity, quantityOnHand));
        quantityOnHand -= dispatched;
        updatedAtUtc = utcNow;
        return StockMovement.create(
                id, productId, sku, StockMovementType.Dispatched, -dispatched,
                "Dispatched in shipment " + shipmentNumber + " after its order was cancelled", utcNow);
    }

    public void markDiscontinued(Instant utcNow) {
        discontinued = true;
        updatedAtUtc = utcNow;
    }

    private void checkLowStock(Instant utcNow) {
        if (availableQuantity() <= reorderThreshold && !discontinued) {
            raise(new LowStockDetectedDomainEvent(productId, sku, productName, availableQuantity(), reorderThreshold, utcNow));
        }
    }

    public UUID id() {
        return id;
    }

    public UUID productId() {
        return productId;
    }

    public String sku() {
        return sku;
    }

    public String productName() {
        return productName;
    }

    public int quantityOnHand() {
        return quantityOnHand;
    }

    public int quantityReserved() {
        return quantityReserved;
    }

    public int availableQuantity() {
        return quantityOnHand - quantityReserved;
    }

    public int reorderThreshold() {
        return reorderThreshold;
    }

    public boolean isDiscontinued() {
        return discontinued;
    }

    public Instant updatedAtUtc() {
        return updatedAtUtc;
    }
}
