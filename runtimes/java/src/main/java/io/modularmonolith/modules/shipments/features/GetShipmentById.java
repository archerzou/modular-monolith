package io.modularmonolith.modules.shipments.features;

import io.modularmonolith.common.auth.AppAuthContext;
import io.modularmonolith.common.auth.IPermissionService;
import io.modularmonolith.common.auth.RequirePermission;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.web.ApiResults;
import io.modularmonolith.modules.shipments.database.ShipmentItemRow;
import io.modularmonolith.modules.shipments.database.ShipmentRow;
import io.modularmonolith.modules.shipments.database.ShipmentsReadQueries;
import io.modularmonolith.modules.shipments.domain.shipments.ShipmentErrors;
import jakarta.servlet.http.HttpServletRequest;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

/** The GetShipmentById use case: its request types, handler, endpoint and event handlers. */
public final class GetShipmentById {
    private GetShipmentById() {
    }

    public static record GetShipmentByIdQuery(UUID shipmentId, UUID customerId) {
    }

    public static final class GetShipmentByIdQueryHandler {
        private final ShipmentsReadQueries readQueries;

        public GetShipmentByIdQueryHandler(ShipmentsReadQueries readQueries) {
            this.readQueries = readQueries;
        }
        public Result<ShipmentResponse> handle(GetShipmentByIdQuery query) {
            return readQueries.findShipmentById(query.shipmentId(), query.customerId())
                    .map(row -> Result.success(ShipmentResponse.fromRow(row)))
                    .orElseGet(() -> Result.failure(ShipmentErrors.notFound(query.shipmentId())));
        }
    }

    public static record ShipmentItemResponse(
            UUID id,
            UUID productId,
            String sku,
            String productName,
            int quantity) {

        public static ShipmentItemResponse fromRow(ShipmentItemRow row) {
            return new ShipmentItemResponse(row.id(), row.productId(), row.sku(), row.productName(), row.quantity());
        }
    }

    public static record ShipmentResponse(
            UUID id,
            String shipmentNumber,
            UUID orderId,
            String orderNumber,
            String recipientName,
            String shippingStreet,
            String shippingCity,
            String shippingCountry,
            String shippingPostalCode,
            String status,
            String carrier,
            String trackingCode,
            Instant createdAtUtc,
            Instant dispatchedAtUtc,
            Instant deliveredAtUtc,
            List<ShipmentItemResponse> items) {

        public static ShipmentResponse fromRow(ShipmentRow row) {
            return new ShipmentResponse(
                    row.id(),
                    row.shipmentNumber(),
                    row.orderId(),
                    row.orderNumber(),
                    row.recipientName(),
                    row.shippingStreet(),
                    row.shippingCity(),
                    row.shippingCountry(),
                    row.shippingPostalCode(),
                    row.status(),
                    row.carrier(),
                    row.trackingCode(),
                    row.createdAtUtc(),
                    row.dispatchedAtUtc(),
                    row.deliveredAtUtc(),
                    row.items().stream().map(ShipmentItemResponse::fromRow).toList());
        }
    }

    @RestController
    public static final class GetShipmentByIdEndpoint {
        private final GetShipmentByIdQueryHandler getShipmentByIdHandler;

        public GetShipmentByIdEndpoint(GetShipmentByIdQueryHandler getShipmentByIdHandler) {
            this.getShipmentByIdHandler = getShipmentByIdHandler;
        }

        @GetMapping("/api/shipments/{id}")
        @RequirePermission("shipments:read")
        public ResponseEntity<Object> get(HttpServletRequest req, @PathVariable UUID id) {
        IPermissionService.AuthenticatedUser caller = AppAuthContext.currentUser(req);
            return ApiResults.ok(getShipmentByIdHandler.handle(new GetShipmentByIdQuery(
                    id, caller.permissions().contains("shipments:manage") ? null : caller.userId())));
        }
    }
}
