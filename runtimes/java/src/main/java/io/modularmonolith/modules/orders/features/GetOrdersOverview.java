package io.modularmonolith.modules.orders.features;

import io.modularmonolith.common.auth.AppAuthContext;
import io.modularmonolith.common.auth.IPermissionService;
import io.modularmonolith.common.auth.RequirePermission;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.web.ApiResults;
import io.modularmonolith.modules.orders.database.OrdersOverviewRow;
import io.modularmonolith.modules.orders.database.OrdersReadQueries;
import jakarta.servlet.http.HttpServletRequest;
import java.math.BigDecimal;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

/** The GetOrdersOverview use case: its request types, handler, endpoint and event handlers. */
public final class GetOrdersOverview {
    private GetOrdersOverview() {
    }

    public static record GetOrdersOverviewQuery(UUID customerId) {
    }

    public static final class GetOrdersOverviewQueryHandler {
        private final OrdersReadQueries readQueries;

        public GetOrdersOverviewQueryHandler(OrdersReadQueries readQueries) {
            this.readQueries = readQueries;
        }
        public Result<OrdersOverviewResponse> handle(GetOrdersOverviewQuery query) {
            return Result.success(OrdersOverviewResponse.fromRow(readQueries.computeOverview(query.customerId())));
        }
    }

    public static record OrdersOverviewResponse(
            int totalOrders,
            int pendingStockCount,
            int confirmedCount,
            int shippedCount,
            int deliveredCount,
            int rejectedOrCancelledCount,
            BigDecimal confirmedRevenue) {

        public static OrdersOverviewResponse fromRow(OrdersOverviewRow row) {
            return new OrdersOverviewResponse(
                    row.totalOrders(),
                    row.pendingStockCount(),
                    row.confirmedCount(),
                    row.shippedCount(),
                    row.deliveredCount(),
                    row.rejectedOrCancelledCount(),
                    row.confirmedRevenue());
        }
    }

    @RestController
    public static final class GetOrdersOverviewEndpoint {
        private final GetOrdersOverviewQueryHandler getOverviewHandler;

        public GetOrdersOverviewEndpoint(GetOrdersOverviewQueryHandler getOverviewHandler) {
            this.getOverviewHandler = getOverviewHandler;
        }

        @GetMapping("/api/orders/overview")
        @RequirePermission("orders:read")
        public ResponseEntity<Object> overview(HttpServletRequest req) {
        IPermissionService.AuthenticatedUser caller = AppAuthContext.currentUser(req);
            return ApiResults.ok(getOverviewHandler.handle(new GetOrdersOverviewQuery(
                    caller.permissions().contains("orders:manage") ? null : caller.userId())));
        }
    }
}
