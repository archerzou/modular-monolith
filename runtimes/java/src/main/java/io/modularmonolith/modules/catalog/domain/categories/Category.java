package io.modularmonolith.modules.catalog.domain.categories;

import io.modularmonolith.common.domain.DomainError;
import io.modularmonolith.common.domain.Entity;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.domain.Uuids;
import java.time.Instant;
import java.util.Locale;
import java.util.UUID;

public final class Category extends Entity {
    private UUID id;
    private String slug;
    private String name;
    private String description;
    private Instant createdAtUtc;

    private Category() {
    }

    public static Result<Category> create(String slug, String name, String description, Instant createdAtUtc) {
        if (slug == null || slug.isBlank() || name == null || name.isBlank()) {
            return Result.failure(DomainError.problem("Catalog.InvalidCategory", "Category slug and name are required."));
        }
        Category c = new Category();
        c.id = Uuids.newUuid();
        c.slug = slug.trim().toLowerCase(Locale.ROOT);
        c.name = name.trim();
        c.description = description != null ? description.trim() : "";
        c.createdAtUtc = createdAtUtc;
        return Result.success(c);
    }

    public static Category rehydrate(UUID id, String slug, String name, String description, Instant createdAtUtc) {
        Category c = new Category();
        c.id = id;
        c.slug = slug;
        c.name = name;
        c.description = description;
        c.createdAtUtc = createdAtUtc;
        return c;
    }

    public UUID id() {
        return id;
    }

    public String slug() {
        return slug;
    }

    public String name() {
        return name;
    }

    public String description() {
        return description;
    }

    public Instant createdAtUtc() {
        return createdAtUtc;
    }
}
