package io.modularmonolith.modules.orders.features;

import io.modularmonolith.common.auth.AppAuthContext;
import io.modularmonolith.common.auth.IPermissionService;
import io.modularmonolith.common.auth.RequirePermission;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.web.ApiResults;
import io.modularmonolith.modules.orders.database.OrderItemRow;
import io.modularmonolith.modules.orders.database.OrderRow;
import io.modularmonolith.modules.orders.database.OrdersReadQueries;
import io.modularmonolith.modules.orders.domain.orders.OrderErrors;
import jakarta.servlet.http.HttpServletRequest;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

/** The GetOrderById use case: its request types, handler, endpoint and event handlers. */
public final class GetOrderById {
    private GetOrderById() {
    }

    public static record GetOrderByIdQuery(UUID orderId, UUID customerId) {
    }

    public static final class GetOrderByIdQueryHandler {
        private final OrdersReadQueries readQueries;

        public GetOrderByIdQueryHandler(OrdersReadQueries readQueries) {
            this.readQueries = readQueries;
        }
        public Result<OrderResponse> handle(GetOrderByIdQuery query) {
            return readQueries.findOrderById(query.orderId())
                    .filter(row -> query.customerId() == null || query.customerId().equals(row.customerId()))
                    .map(row -> Result.success(OrderResponse.fromRow(row)))
                    .orElseGet(() -> Result.failure(OrderErrors.notFound(query.orderId())));
        }
    }

    public static record OrderItemResponse(
            UUID id,
            UUID productId,
            String sku,
            String productName,
            int quantity,
            BigDecimal unitPrice,
            BigDecimal lineTotal) {

        public static OrderItemResponse fromRow(OrderItemRow row) {
            return new OrderItemResponse(
                    row.id(), row.productId(), row.sku(), row.productName(),
                    row.quantity(), row.unitPrice(), row.lineTotal());
        }
    }

    public static record OrderResponse(
            UUID id,
            String orderNumber,
            UUID customerId,
            String customerName,
            String customerEmail,
            String shippingStreet,
            String shippingCity,
            String shippingCountry,
            String shippingPostalCode,
            String currency,
            BigDecimal totalAmount,
            String status,
            String carrier,
            String trackingCode,
            String rejectionReason,
            String cancellationReason,
            Instant createdAtUtc,
            Instant updatedAtUtc,
            List<OrderItemResponse> items) {

        public static OrderResponse fromRow(OrderRow row) {
            return new OrderResponse(
                    row.id(),
                    row.orderNumber(),
                    row.customerId(),
                    row.customerName(),
                    row.customerEmail(),
                    row.shippingStreet(),
                    row.shippingCity(),
                    row.shippingCountry(),
                    row.shippingPostalCode(),
                    row.currency(),
                    row.totalAmount(),
                    row.status(),
                    row.carrier(),
                    row.trackingCode(),
                    row.rejectionReason(),
                    row.cancellationReason(),
                    row.createdAtUtc(),
                    row.updatedAtUtc(),
                    row.items().stream().map(OrderItemResponse::fromRow).toList());
        }
    }

    @RestController
    public static final class GetOrderByIdEndpoint {
        private final GetOrderByIdQueryHandler getOrderByIdHandler;

        public GetOrderByIdEndpoint(GetOrderByIdQueryHandler getOrderByIdHandler) {
            this.getOrderByIdHandler = getOrderByIdHandler;
        }

        @GetMapping("/api/orders/{id}")
        @RequirePermission("orders:read")
        public ResponseEntity<Object> get(HttpServletRequest req, @PathVariable UUID id) {
        IPermissionService.AuthenticatedUser caller = AppAuthContext.currentUser(req);
            return ApiResults.ok(getOrderByIdHandler.handle(new GetOrderByIdQuery(
                    id, caller.permissions().contains("orders:manage") ? null : caller.userId())));
        }
    }
}
