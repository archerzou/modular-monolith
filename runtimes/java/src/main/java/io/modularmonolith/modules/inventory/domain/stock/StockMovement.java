package io.modularmonolith.modules.inventory.domain.stock;

import io.modularmonolith.common.domain.Entity;
import io.modularmonolith.common.domain.Uuids;
import java.time.Instant;
import java.util.UUID;

public final class StockMovement extends Entity {
    private UUID id;
    private UUID stockItemId;
    private UUID productId;
    private String sku;
    private StockMovementType movementType;
    private int quantityDelta;
    private String reference;
    private Instant occurredAtUtc;

    private StockMovement() {
    }

    static StockMovement create(
            UUID stockItemId,
            UUID productId,
            String sku,
            StockMovementType movementType,
            int quantityDelta,
            String reference,
            Instant occurredAtUtc) {
        StockMovement m = new StockMovement();
        m.id = Uuids.newUuid();
        m.stockItemId = stockItemId;
        m.productId = productId;
        m.sku = sku;
        m.movementType = movementType;
        m.quantityDelta = quantityDelta;
        m.reference = reference;
        m.occurredAtUtc = occurredAtUtc;
        return m;
    }

    public UUID id() {
        return id;
    }

    public UUID stockItemId() {
        return stockItemId;
    }

    public UUID productId() {
        return productId;
    }

    public String sku() {
        return sku;
    }

    public StockMovementType movementType() {
        return movementType;
    }

    public int quantityDelta() {
        return quantityDelta;
    }

    public String reference() {
        return reference;
    }

    public Instant occurredAtUtc() {
        return occurredAtUtc;
    }
}
