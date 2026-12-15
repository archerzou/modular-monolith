package io.modularmonolith.modules.catalog.features;

import io.modularmonolith.common.PagedList;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.web.ApiResults;
import io.modularmonolith.modules.catalog.database.CatalogReadQueries;
import io.modularmonolith.modules.catalog.database.ProductRow;
import io.modularmonolith.modules.catalog.features.GetProductById.ProductResponse;
import java.util.List;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/** The SearchProducts use case: its request types, handler, endpoint and event handlers. */
public final class SearchProducts {
    private SearchProducts() {
    }

    public static record SearchProductsQuery(
            String searchTerm,
            UUID categoryId,
            String status,
            int page,
            int pageSize) {
    }

    public static final class SearchProductsQueryHandler {
        private final CatalogReadQueries readQueries;

        public SearchProductsQueryHandler(CatalogReadQueries readQueries) {
            this.readQueries = readQueries;
        }
        public Result<PagedList<ProductResponse>> handle(SearchProductsQuery q) {
            int page = Math.max(1, q.page());
            int pageSize = Math.clamp(q.pageSize(), 1, 100);
            String pattern = (q.searchTerm() == null || q.searchTerm().isBlank())
                    ? null
                    : "%" + q.searchTerm().trim() + "%";
            String status = (q.status() == null || q.status().isBlank()) ? null : q.status().trim();
            PagedList<ProductRow> rows = readQueries.searchProducts(pattern, q.categoryId(), status, page, pageSize);
            List<ProductResponse> items = rows.items().stream().map(ProductResponse::fromRow).toList();
            return Result.success(PagedList.of(items, rows.page(), rows.pageSize(), rows.totalCount()));
        }
    }

    @RestController
    public static final class SearchProductsEndpoint {
        private final SearchProductsQueryHandler searchProductsHandler;

        public SearchProductsEndpoint(SearchProductsQueryHandler searchProductsHandler) {
            this.searchProductsHandler = searchProductsHandler;
        }

        @GetMapping("/api/catalog/products")
        public ResponseEntity<Object> querySkuCatalog(
                @RequestParam(name = "search", required = false) String search,
                @RequestParam(name = "categoryId", required = false) UUID categoryId,
                @RequestParam(name = "status", required = false) String status,
                @RequestParam(name = "page", required = false) Integer page,
                @RequestParam(name = "pageSize", required = false) Integer pageSize) {
            return ApiResults.ok(searchProductsHandler.handle(new SearchProductsQuery(
                    search,
                    categoryId,
                    status,
                    page != null ? page : 1,
                    pageSize != null ? pageSize : 25)));
        }
    }
}
