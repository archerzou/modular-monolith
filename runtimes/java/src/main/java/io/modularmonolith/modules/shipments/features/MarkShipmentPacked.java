package io.modularmonolith.modules.shipments.features;

import io.modularmonolith.common.Clock;
import io.modularmonolith.common.ValidationSupport;
import io.modularmonolith.common.auth.RequirePermission;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.domain.ValidationDomainError;
import io.modularmonolith.common.web.ApiResults;
import io.modularmonolith.modules.shipments.database.ShipmentsDb;
import java.util.Optional;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;

/** The MarkShipmentPacked use case: its request types, handler, endpoint and event handlers. */
public final class MarkShipmentPacked {
    private MarkShipmentPacked() {
    }

    public static record MarkShipmentPackedCommand(UUID shipmentId) {
    }

    public static final class MarkShipmentPackedCommandHandler {
            private final Clock clock;
        private final ShipmentsDb uow;

        public MarkShipmentPackedCommandHandler(Clock clock, ShipmentsDb uow) {
            this.clock = clock;
            this.uow = uow;
        }
        public Result<Void> handle(MarkShipmentPackedCommand cmd) {
            Optional<ValidationDomainError> err = ValidationSupport.create()
                    .notEmptyUuid("ShipmentId", cmd.shipmentId()).build();
            if (err.isPresent()) {
                return Result.failure(err.get());
            }
            return uow.change(cmd.shipmentId(), s -> s.markPacked(clock.utcNow()));
        }
    }

    @RestController
    public static final class MarkShipmentPackedEndpoint {
        private final MarkShipmentPackedCommandHandler markPackedHandler;

        public MarkShipmentPackedEndpoint(MarkShipmentPackedCommandHandler markPackedHandler) {
            this.markPackedHandler = markPackedHandler;
        }

        @PostMapping("/api/shipments/{id}/pack")
        @RequirePermission("shipments:manage")
        public ResponseEntity<Object> handle(@PathVariable UUID id) {
            return ApiResults.noContent(markPackedHandler.handle(new MarkShipmentPackedCommand(id)));
        }
    }
}
