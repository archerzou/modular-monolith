package io.modularmonolith.modules.orders.features;

import io.modularmonolith.common.PagedList;
import io.modularmonolith.common.auth.AppAuthContext;
import io.modularmonolith.common.auth.IPermissionService;
import io.modularmonolith.common.auth.RequirePermission;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.web.ApiResults;
import io.modularmonolith.modules.orders.database.OrderRow;
import io.modularmonolith.modules.orders.database.OrdersReadQueries;
import io.modularmonolith.modules.orders.features.GetOrderById.OrderResponse;
import jakarta.servlet.http.HttpServletRequest;
import java.util.List;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/** The GetOrders use case: its request types, handler, endpoint and event handlers. */
public final class GetOrders {
    private GetOrders() {
    }

    public static record GetOrdersQuery(
            UUID customerId,
            String status,
            int page,
            int pageSize) {
    }

    public static final class GetOrdersQueryHandler {
        private final OrdersReadQueries readQueries;

        public GetOrdersQueryHandler(OrdersReadQueries readQueries) {
            this.readQueries = readQueries;
        }
        public Result<PagedList<OrderResponse>> handle(GetOrdersQuery q) {
            int page = Math.max(1, q.page());
            int pageSize = Math.clamp(q.pageSize(), 1, 100);
            String status = (q.status() == null || q.status().isBlank()) ? null : q.status().trim();
            PagedList<OrderRow> rows = readQueries.findOrders(q.customerId(), status, page, pageSize);
            List<OrderResponse> items = rows.items().stream().map(OrderResponse::fromRow).toList();
            return Result.success(PagedList.of(items, rows.page(), rows.pageSize(), rows.totalCount()));
        }
    }

    @RestController
    public static final class GetOrdersEndpoint {
        private final GetOrdersQueryHandler getOrdersHandler;

        public GetOrdersEndpoint(GetOrdersQueryHandler getOrdersHandler) {
            this.getOrdersHandler = getOrdersHandler;
        }

        @GetMapping("/api/orders")
        @RequirePermission("orders:read")
        public ResponseEntity<Object> list(
                HttpServletRequest req,
                @RequestParam(required = false) String mineOnly,
                @RequestParam(required = false) String status,
                @RequestParam(required = false) String page,
                @RequestParam(required = false) String pageSize) {
        IPermissionService.AuthenticatedUser caller = AppAuthContext.currentUser(req);
            boolean canManage = caller.permissions().contains("orders:manage");
            UUID filterCustomer = (Boolean.parseBoolean(mineOnly) || !canManage) ? caller.userId() : null;
            return ApiResults.ok(getOrdersHandler.handle(new GetOrdersQuery(
                    filterCustomer, status, parseIntOrDefault(page, 1), parseIntOrDefault(pageSize, 25))));
        }

        private static int parseIntOrDefault(String val, int fallback) {
            try {
                return val == null ? fallback : Integer.parseInt(val.trim());
            } catch (NumberFormatException ex) {
                return fallback;
            }
        }
    }
}
