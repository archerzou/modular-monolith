package io.modularmonolith.modules.shipments.features;

import io.modularmonolith.common.PagedList;
import io.modularmonolith.common.auth.AppAuthContext;
import io.modularmonolith.common.auth.IPermissionService;
import io.modularmonolith.common.auth.RequirePermission;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.web.ApiResults;
import io.modularmonolith.modules.shipments.database.ShipmentsReadQueries;
import io.modularmonolith.modules.shipments.features.GetShipmentById.ShipmentResponse;
import jakarta.servlet.http.HttpServletRequest;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/** The GetShipments use case: its request types, handler, endpoint and event handlers. */
public final class GetShipments {
    private GetShipments() {
    }

    public static record GetShipmentsQuery(String status, UUID customerId, Integer page, Integer pageSize) {
        public GetShipmentsQuery(String status, UUID customerId) {
            this(status, customerId, null, null);
        }
    }

    public static final class GetShipmentsQueryHandler {
        private final ShipmentsReadQueries readQueries;

        public GetShipmentsQueryHandler(ShipmentsReadQueries readQueries) {
            this.readQueries = readQueries;
        }
        public Result<PagedList<ShipmentResponse>> handle(GetShipmentsQuery query) {
            String clean = (query.status() == null || query.status().isBlank()) ? null : query.status().trim();
            PagedList.Paging paging = PagedList.normalize(query.page(), query.pageSize());
            int total = readQueries.countShipments(clean, query.customerId());
            return Result.success(PagedList.of(
                    readQueries.findShipments(clean, query.customerId(), paging.pageSize(), paging.offset()).stream()
                            .map(ShipmentResponse::fromRow)
                            .toList(),
                    paging,
                    total));
        }
    }

    @RestController
    public static final class GetShipmentsEndpoint {
        private final GetShipmentsQueryHandler getShipmentsHandler;

        public GetShipmentsEndpoint(GetShipmentsQueryHandler getShipmentsHandler) {
            this.getShipmentsHandler = getShipmentsHandler;
        }

        @GetMapping("/api/shipments")
        @RequirePermission("shipments:read")
        public ResponseEntity<Object> list(
                HttpServletRequest req,
                @RequestParam(required = false) String status,
                @RequestParam(required = false) Integer page,
                @RequestParam(required = false) Integer pageSize) {
            IPermissionService.AuthenticatedUser caller = AppAuthContext.currentUser(req);
            return ApiResults.ok(getShipmentsHandler.handle(new GetShipmentsQuery(
                    status, caller.permissions().contains("shipments:manage") ? null : caller.userId(), page, pageSize)));
        }
    }
}
