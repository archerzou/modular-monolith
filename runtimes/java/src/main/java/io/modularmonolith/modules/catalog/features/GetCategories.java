package io.modularmonolith.modules.catalog.features;

import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.web.ApiResults;
import io.modularmonolith.modules.catalog.database.CatalogReadQueries;
import io.modularmonolith.modules.catalog.database.CategoryRow;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

/** The GetCategories use case: its request types, handler, endpoint and event handlers. */
public final class GetCategories {
    private GetCategories() {
    }

    public static record CategoryResponse(
            UUID id,
            String slug,
            String name,
            String description,
            int productCount,
            Instant createdAtUtc) {

        public static CategoryResponse fromRow(CategoryRow row) {
            return new CategoryResponse(
                    row.id(), row.slug(), row.name(), row.description(), row.productCount(), row.createdAtUtc());
        }
    }

    public static record GetCategoriesQuery() {
    }

    public static final class GetCategoriesQueryHandler {
        private final CatalogReadQueries readQueries;

        public GetCategoriesQueryHandler(CatalogReadQueries readQueries) {
            this.readQueries = readQueries;
        }
        public Result<List<CategoryResponse>> handle(GetCategoriesQuery query) {
            return Result.success(readQueries.findAllCategories().stream().map(CategoryResponse::fromRow).toList());
        }
    }

    @RestController
    public static final class GetCategoriesEndpoint {
        private final GetCategoriesQueryHandler getCategoriesHandler;

        public GetCategoriesEndpoint(GetCategoriesQueryHandler getCategoriesHandler) {
            this.getCategoriesHandler = getCategoriesHandler;
        }

        @GetMapping("/api/catalog/categories")
        public ResponseEntity<Object> fetchCategories() {
            return ApiResults.ok(getCategoriesHandler.handle(new GetCategoriesQuery()));
        }
    }
}
