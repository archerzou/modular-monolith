package io.modularmonolith.modules.catalog.domain.products;

import io.modularmonolith.common.domain.Entity;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.domain.Uuids;
import java.math.BigDecimal;
import java.math.RoundingMode;
import java.time.Instant;
import java.util.Locale;
import java.util.UUID;

public final class Product extends Entity {
    private UUID id;
    private UUID categoryId;
    private String sku;
    private String name;
    private String description;
    private BigDecimal unitPrice;
    private String currency;
    private int weightGrams;
    private ProductStatus status;
    private Instant createdAtUtc;
    private Instant updatedAtUtc;

    private Product() {
    }

    public static Result<Product> createDraft(
            UUID categoryId,
            String sku,
            String name,
            String description,
            BigDecimal unitPrice,
            String currency,
            int weightGrams,
            Instant createdAtUtc) {
        if (unitPrice == null || unitPrice.compareTo(BigDecimal.ZERO) <= 0) {
            return Result.failure(ProductErrors.NON_POSITIVE_PRICE);
        }
        Product p = new Product();
        p.id = Uuids.newUuid();
        p.categoryId = categoryId;
        p.sku = sku.trim().toUpperCase(Locale.ROOT);
        p.name = name.trim();
        p.description = description != null ? description.trim() : "";
        p.unitPrice = unitPrice.setScale(2, RoundingMode.HALF_EVEN);
        p.currency = (currency == null || currency.isBlank()) ? "USD" : currency.trim().toUpperCase(Locale.ROOT);
        p.weightGrams = Math.max(1, weightGrams);
        p.status = ProductStatus.Draft;
        p.createdAtUtc = createdAtUtc;
        p.updatedAtUtc = createdAtUtc;
        return Result.success(p);
    }

    public static Product rehydrate(
            UUID id,
            UUID categoryId,
            String sku,
            String name,
            String description,
            BigDecimal unitPrice,
            String currency,
            int weightGrams,
            ProductStatus status,
            Instant createdAtUtc,
            Instant updatedAtUtc) {
        Product p = new Product();
        p.id = id;
        p.categoryId = categoryId;
        p.sku = sku;
        p.name = name;
        p.description = description;
        p.unitPrice = unitPrice;
        p.currency = currency;
        p.weightGrams = weightGrams;
        p.status = status;
        p.createdAtUtc = createdAtUtc;
        p.updatedAtUtc = updatedAtUtc;
        return p;
    }

    public Result<Void> publish(Instant utcNow) {
        if (status == ProductStatus.Discontinued) {
            return Result.failure(ProductErrors.CANNOT_PUBLISH_DISCONTINUED);
        }
        if (status == ProductStatus.Active) {
            return Result.failure(ProductErrors.ALREADY_PUBLISHED);
        }
        if (unitPrice.compareTo(BigDecimal.ZERO) <= 0) {
            return Result.failure(ProductErrors.NON_POSITIVE_PRICE);
        }
        status = ProductStatus.Active;
        updatedAtUtc = utcNow;
        raise(new ProductPublishedDomainEvent(
                id, sku, name, unitPrice, currency, utcNow));
        return Result.success();
    }

    public Result<Void> updateDetails(String newName, String newDescription, int newWeightGrams, Instant utcNow) {
        if (status == ProductStatus.Discontinued) {
            return Result.failure(ProductErrors.CANNOT_MODIFY_DISCONTINUED);
        }
        name = newName.trim();
        description = newDescription != null ? newDescription.trim() : "";
        weightGrams = Math.max(1, newWeightGrams);
        updatedAtUtc = utcNow;
        return Result.success();
    }

    public Result<Void> updatePrice(BigDecimal newUnitPrice, Instant utcNow) {
        if (status == ProductStatus.Discontinued) {
            return Result.failure(ProductErrors.CANNOT_MODIFY_DISCONTINUED);
        }
        if (newUnitPrice == null || newUnitPrice.compareTo(BigDecimal.ZERO) <= 0) {
            return Result.failure(ProductErrors.NON_POSITIVE_PRICE);
        }
        BigDecimal rounded = newUnitPrice.setScale(2, RoundingMode.HALF_EVEN);
        if (unitPrice.compareTo(rounded) == 0) {
            return Result.success();
        }
        BigDecimal previous = unitPrice;
        unitPrice = rounded;
        updatedAtUtc = utcNow;
        if (status == ProductStatus.Active) {
            raise(new ProductPriceUpdatedDomainEvent(id, sku, previous, unitPrice, currency, utcNow));
        }
        return Result.success();
    }

    public Result<Void> discontinue(Instant utcNow) {
        if (status == ProductStatus.Discontinued) {
            return Result.failure(ProductErrors.NOT_ACTIVE_FOR_DISCONTINUE);
        }
        boolean wasActive = status == ProductStatus.Active;
        status = ProductStatus.Discontinued;
        updatedAtUtc = utcNow;
        if (wasActive) {
            raise(new ProductDiscontinuedDomainEvent(id, sku, utcNow));
        }
        return Result.success();
    }

    public UUID id() {
        return id;
    }

    public UUID categoryId() {
        return categoryId;
    }

    public String sku() {
        return sku;
    }

    public String name() {
        return name;
    }

    public String description() {
        return description;
    }

    public BigDecimal unitPrice() {
        return unitPrice;
    }

    public String currency() {
        return currency;
    }

    public int weightGrams() {
        return weightGrams;
    }

    public ProductStatus status() {
        return status;
    }

    public Instant createdAtUtc() {
        return createdAtUtc;
    }

    public Instant updatedAtUtc() {
        return updatedAtUtc;
    }
}
