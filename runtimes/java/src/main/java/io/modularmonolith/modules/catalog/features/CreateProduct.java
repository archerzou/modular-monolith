package io.modularmonolith.modules.catalog.features;

import io.modularmonolith.common.Clock;
import io.modularmonolith.common.ValidationSupport;
import io.modularmonolith.common.auth.RequirePermission;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.domain.ValidationDomainError;
import io.modularmonolith.common.web.ApiResults;
import io.modularmonolith.modules.catalog.database.CatalogDb;
import io.modularmonolith.modules.catalog.domain.categories.CategoryErrors;
import io.modularmonolith.modules.catalog.domain.products.Product;
import io.modularmonolith.modules.catalog.domain.products.ProductErrors;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.regex.Pattern;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

/** The CreateProduct use case: its request types, handler, endpoint and event handlers. */
public final class CreateProduct {
    private CreateProduct() {
    }

    public static record CreateProductCommand(
            UUID categoryId,
            String sku,
            String name,
            String description,
            BigDecimal unitPrice,
            String currency,
            int weightGrams,
            boolean publishImmediately) {
    }

    public static final class CreateProductCommandHandler {
        private static final Pattern CODE_PATTERN = Pattern.compile("^[a-zA-Z0-9-]+$");

                private final Clock clock;
        private final CatalogDb uow;

        public CreateProductCommandHandler(Clock clock, CatalogDb uow) {
            this.clock = clock;
            this.uow = uow;
        }
        public Result<UUID> handle(CreateProductCommand cmd) {
            String desc = cmd.description() != null ? cmd.description() : "";
            String curr = cmd.currency() != null ? cmd.currency() : "USD";
            Optional<ValidationDomainError> err = ValidationSupport.create()
                    .notEmptyUuid("CategoryId", cmd.categoryId())
                    .notBlank("Sku", cmd.sku()).maxLength("Sku", cmd.sku(), 40)
                    .matches("Sku", cmd.sku(), CODE_PATTERN, "'Sku' must contain only letters, digits, or hyphens.")
                    .notBlank("Name", cmd.name()).maxLength("Name", cmd.name(), 200)
                    .maxLength("Description", desc, 2000)
                    .greaterThanZero("UnitPrice", cmd.unitPrice())
                    .notBlank("Currency", curr).exactLength("Currency", curr.toUpperCase(Locale.ROOT), 3)
                    .greaterThanZero("WeightGrams", cmd.weightGrams())
                    .build();
            if (err.isPresent()) {
                return Result.failure(err.get());
            }

            String normalizedSku = cmd.sku().trim().toUpperCase(Locale.ROOT);
            try {
                return create(cmd, normalizedSku, desc, curr);
            } catch (DataIntegrityViolationException e) {
                if (!CatalogDb.isUniqueViolation(e, CatalogDb.SKU_INDEX)) {
                    throw e;
                }
                // A concurrent request created a product with this SKU first.
                return Result.failure(ProductErrors.duplicateSku(normalizedSku));
            }
        }

        private Result<UUID> create(CreateProductCommand cmd, String normalizedSku, String desc, String curr) {
            return uow.inTransaction(() -> {
                if (uow.getCategoryById(cmd.categoryId()).isEmpty()) {
                    return Result.failure(CategoryErrors.notFound(cmd.categoryId()));
                }
                if (uow.existsBySku(normalizedSku)) {
                    return Result.failure(ProductErrors.duplicateSku(normalizedSku));
                }

                Instant now = clock.utcNow();
                Result<Product> draft = Product.createDraft(
                        cmd.categoryId(),
                        normalizedSku,
                        cmd.name(),
                        desc,
                        cmd.unitPrice(),
                        curr,
                        cmd.weightGrams(),
                        now);
                if (draft.isFailure()) {
                    return Result.failure(draft.error());
                }

                Product product = draft.value();
                if (cmd.publishImmediately()) {
                    Result<Void> pub = product.publish(now);
                    if (pub.isFailure()) {
                        return Result.failure(pub.error());
                    }
                }

                uow.insert(product);
                return Result.success(product.id());
            });
        }
    }

    @RestController
    public static final class CreateProductEndpoint {
        public record NewSkuPayload(
                UUID categoryId,
                String sku,
                String name,
                String description,
                BigDecimal unitPrice,
                String currency,
                int weightGrams,
                Boolean publishImmediately) {
        }

        private final CreateProductCommandHandler createProductHandler;

        public CreateProductEndpoint(CreateProductCommandHandler createProductHandler) {
            this.createProductHandler = createProductHandler;
        }

        @PostMapping("/api/catalog/products")
        @RequirePermission("catalog:modify")
        public ResponseEntity<Object> draftOrPublishSku(@RequestBody NewSkuPayload p) {
            CreateProductCommand cmd = new CreateProductCommand(
                    p.categoryId(),
                    p.sku(),
                    p.name(),
                    p.description() != null ? p.description() : "",
                    p.unitPrice(),
                    p.currency() != null ? p.currency() : "",
                    p.weightGrams(),
                    p.publishImmediately() == null || p.publishImmediately());
            return createProductHandler.handle(cmd)
                    .match(id -> ApiResults.created("/api/catalog/products/" + id, Map.of("productId", id)), ApiResults::problem);
        }
    }
}
