package io.modularmonolith.modules.catalog.features;

import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.web.ApiResults;
import io.modularmonolith.modules.catalog.database.CatalogReadQueries;
import io.modularmonolith.modules.catalog.database.ProductRow;
import io.modularmonolith.modules.catalog.domain.products.ProductErrors;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

/** The GetProductById use case: its request types, handler, endpoint and event handlers. */
public final class GetProductById {
    private GetProductById() {
    }

    public static record GetProductByIdQuery(UUID productId) {
    }

    public static final class GetProductByIdQueryHandler {
        private final CatalogReadQueries readQueries;

        public GetProductByIdQueryHandler(CatalogReadQueries readQueries) {
            this.readQueries = readQueries;
        }
        public Result<ProductResponse> handle(GetProductByIdQuery query) {
            return readQueries.findProductById(query.productId())
                    .map(row -> Result.success(ProductResponse.fromRow(row)))
                    .orElseGet(() -> Result.failure(ProductErrors.notFound(query.productId())));
        }
    }

    public static record ProductResponse(
            UUID id,
            UUID categoryId,
            String categoryName,
            String sku,
            String name,
            String description,
            BigDecimal unitPrice,
            String currency,
            int weightGrams,
            String status,
            Instant createdAtUtc,
            Instant updatedAtUtc) {

        public static ProductResponse fromRow(ProductRow row) {
            return new ProductResponse(
                    row.id(),
                    row.categoryId(),
                    row.categoryName(),
                    row.sku(),
                    row.name(),
                    row.description(),
                    row.unitPrice(),
                    row.currency(),
                    row.weightGrams(),
                    row.status(),
                    row.createdAtUtc(),
                    row.updatedAtUtc());
        }
    }

    @RestController
    public static final class GetProductByIdEndpoint {
        private final GetProductByIdQueryHandler getProductByIdHandler;

        public GetProductByIdEndpoint(GetProductByIdQueryHandler getProductByIdHandler) {
            this.getProductByIdHandler = getProductByIdHandler;
        }

        @GetMapping("/api/catalog/products/{id}")
        public ResponseEntity<Object> fetchSkuById(@PathVariable("id") UUID id) {
            return ApiResults.ok(getProductByIdHandler.handle(new GetProductByIdQuery(id)));
        }
    }
}
