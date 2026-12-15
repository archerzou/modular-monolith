package io.modularmonolith.modules.inventory.features;

import io.modularmonolith.common.auth.RequirePermission;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.web.ApiResults;
import io.modularmonolith.modules.inventory.database.InventoryReadQueries;
import io.modularmonolith.modules.inventory.database.StockMovementRow;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/** The GetStockMovements use case: its request types, handler, endpoint and event handlers. */
public final class GetStockMovements {
    private GetStockMovements() {
    }

    public static record GetStockMovementsQuery(UUID productId, int limit) {
    }

    public static final class GetStockMovementsQueryHandler {
        private final InventoryReadQueries readQueries;

        public GetStockMovementsQueryHandler(InventoryReadQueries readQueries) {
            this.readQueries = readQueries;
        }
        public Result<List<StockMovementResponse>> handle(GetStockMovementsQuery query) {
            return Result.success(readQueries.findMovements(query.productId(), Math.clamp(query.limit(), 1, 200)).stream()
                    .map(StockMovementResponse::fromRow)
                    .toList());
        }
    }

    public static record StockMovementResponse(
            UUID id,
            UUID productId,
            String sku,
            String movementType,
            int quantityDelta,
            String reference,
            Instant occurredAtUtc) {

        public static StockMovementResponse fromRow(StockMovementRow row) {
            return new StockMovementResponse(
                    row.id(),
                    row.productId(),
                    row.sku(),
                    row.movementType(),
                    row.quantityDelta(),
                    row.reference(),
                    row.occurredAtUtc());
        }
    }

    @RestController
    public static final class GetStockMovementsEndpoint {
        private final GetStockMovementsQueryHandler getMovementsHandler;

        public GetStockMovementsEndpoint(GetStockMovementsQueryHandler getMovementsHandler) {
            this.getMovementsHandler = getMovementsHandler;
        }

        @GetMapping("/api/inventory/movements")
        @RequirePermission("inventory:read")
        public ResponseEntity<Object> listLedgerMovements(
                @RequestParam(name = "productId", required = false) UUID productId,
                @RequestParam(name = "limit", required = false) Integer limit) {
            return ApiResults.ok(getMovementsHandler.handle(new GetStockMovementsQuery(productId, limit != null ? limit : 50)));
        }
    }
}
