package io.modularmonolith.modules.catalog.domain.categories;

import io.modularmonolith.common.domain.DomainError;
import java.util.UUID;

public final class CategoryErrors {
    public static final DomainError SLUG_EXISTS =
            DomainError.conflict("Catalog.CategorySlugExists", "A category with the same slug already exists.");

    private CategoryErrors() {
    }

    public static DomainError notFound(UUID id) {
        return DomainError.notFound("Catalog.CategoryNotFound", "Category '" + id + "' was not found.");
    }
}
