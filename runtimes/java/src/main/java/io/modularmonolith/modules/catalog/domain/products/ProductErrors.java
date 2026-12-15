package io.modularmonolith.modules.catalog.domain.products;

import io.modularmonolith.common.domain.DomainError;
import java.util.UUID;

public final class ProductErrors {
    public static final DomainError NON_POSITIVE_PRICE =
            DomainError.problem("Catalog.NonPositivePrice", "Unit price must be greater than zero.");
    public static final DomainError CANNOT_PUBLISH_DISCONTINUED =
            DomainError.problem("Catalog.CannotPublishDiscontinued", "A discontinued product cannot be republished.");
    public static final DomainError ALREADY_PUBLISHED =
            DomainError.conflict("Catalog.AlreadyPublished", "Product is already active in the catalog.");
    public static final DomainError CANNOT_MODIFY_DISCONTINUED =
            DomainError.problem("Catalog.ProductDiscontinued", "Discontinued products cannot be modified.");
    public static final DomainError NOT_ACTIVE_FOR_DISCONTINUE =
            DomainError.problem("Catalog.NotActive", "Only active or draft products can be discontinued.");

    private ProductErrors() {
    }

    public static DomainError notFound(UUID id) {
        return DomainError.notFound("Catalog.ProductNotFound", "Product '" + id + "' was not found.");
    }

    public static DomainError duplicateSku(String sku) {
        return DomainError.conflict("Catalog.DuplicateSku", "A product with SKU '" + sku + "' already exists.");
    }
}
