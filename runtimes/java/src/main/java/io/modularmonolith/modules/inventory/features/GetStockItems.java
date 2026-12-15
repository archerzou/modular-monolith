package io.modularmonolith.modules.inventory.features;

import io.modularmonolith.common.PagedList;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.web.ApiResults;
import io.modularmonolith.modules.inventory.database.InventoryReadQueries;
import io.modularmonolith.modules.inventory.database.StockItemRow;
import java.time.Instant;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/** The GetStockItems use case: its request types, handler, endpoint and event handlers. */
public final class GetStockItems {
    private GetStockItems() {
    }

    public static record GetStockItemsQuery(boolean lowStockOnly, Integer page, Integer pageSize) {
        public GetStockItemsQuery(boolean lowStockOnly) {
            this(lowStockOnly, null, null);
        }
    }

    public static final class GetStockItemsQueryHandler {
        private final InventoryReadQueries readQueries;

        public GetStockItemsQueryHandler(InventoryReadQueries readQueries) {
            this.readQueries = readQueries;
        }
        public Result<PagedList<StockItemResponse>> handle(GetStockItemsQuery query) {
            PagedList.Paging paging = PagedList.normalize(query.page(), query.pageSize());
            PagedList<StockItemRow> stock = readQueries.findStockItems(query.lowStockOnly(), paging);
            return Result.success(PagedList.of(
                    stock.items().stream().map(StockItemResponse::fromRow).toList(), paging, stock.totalCount()));
        }
    }

    public static record StockItemResponse(
            UUID id,
            UUID productId,
            String sku,
            String productName,
            int quantityOnHand,
            int quantityReserved,
            int availableQuantity,
            int reorderThreshold,
            boolean isLowStock,
            boolean isDiscontinued,
            Instant updatedAtUtc) {

        public static StockItemResponse fromRow(StockItemRow row) {
            return new StockItemResponse(
                    row.id(),
                    row.productId(),
                    row.sku(),
                    row.productName(),
                    row.quantityOnHand(),
                    row.quantityReserved(),
                    row.availableQuantity(),
                    row.reorderThreshold(),
                    row.isLowStock(),
                    row.isDiscontinued(),
                    row.updatedAtUtc());
        }
    }

    @RestController
    public static final class GetStockItemsEndpoint {
        private final GetStockItemsQueryHandler getStockItemsHandler;

        public GetStockItemsEndpoint(GetStockItemsQueryHandler getStockItemsHandler) {
            this.getStockItemsHandler = getStockItemsHandler;
        }

        @GetMapping("/api/inventory/stock")
        public ResponseEntity<Object> listWarehouseLevels(
                @RequestParam(name = "lowStockOnly", required = false) Boolean lowStockOnly,
                @RequestParam(required = false) Integer page,
                @RequestParam(required = false) Integer pageSize) {
            return ApiResults.ok(getStockItemsHandler.handle(
                    new GetStockItemsQuery(Boolean.TRUE.equals(lowStockOnly), page, pageSize)));
        }
    }
}
