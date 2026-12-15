package io.modularmonolith.modules.shipments.features;

import io.modularmonolith.common.Clock;
import io.modularmonolith.common.ValidationSupport;
import io.modularmonolith.common.auth.RequirePermission;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.domain.ValidationDomainError;
import io.modularmonolith.common.eventbus.IEventBus;
import io.modularmonolith.common.outbox.IDomainEventHandler;
import io.modularmonolith.common.web.ApiResults;
import io.modularmonolith.modules.shipments.contracts.ShipmentDeliveredIntegrationEvent;
import io.modularmonolith.modules.shipments.database.ShipmentsDb;
import io.modularmonolith.modules.shipments.domain.shipments.ShipmentDeliveredDomainEvent;
import java.util.Optional;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;

/** The ConfirmShipmentDelivery use case: its request types, handler, endpoint and event handlers. */
public final class ConfirmShipmentDelivery {
    private ConfirmShipmentDelivery() {
    }

    public static record ConfirmShipmentDeliveryCommand(UUID shipmentId) {
    }

    public static final class ConfirmShipmentDeliveryCommandHandler {
            private final Clock clock;
        private final ShipmentsDb uow;

        public ConfirmShipmentDeliveryCommandHandler(Clock clock, ShipmentsDb uow) {
            this.clock = clock;
            this.uow = uow;
        }
        public Result<Void> handle(ConfirmShipmentDeliveryCommand cmd) {
            Optional<ValidationDomainError> err = ValidationSupport.create()
                    .notEmptyUuid("ShipmentId", cmd.shipmentId()).build();
            if (err.isPresent()) {
                return Result.failure(err.get());
            }
            return uow.change(cmd.shipmentId(), s -> s.confirmDelivery(clock.utcNow()));
        }
    }

    public static final class ShipmentDeliveredDomainEventHandler implements IDomainEventHandler<ShipmentDeliveredDomainEvent> {
        private final IEventBus eventBus;

        public ShipmentDeliveredDomainEventHandler(IEventBus eventBus) {
            this.eventBus = eventBus;
        }

        @Override
        public Class<ShipmentDeliveredDomainEvent> eventType() {
            return ShipmentDeliveredDomainEvent.class;
        }

        @Override
        public void handle(ShipmentDeliveredDomainEvent ev) {
            eventBus.publish(new ShipmentDeliveredIntegrationEvent(
                    ev.id(), ev.occurredOnUtc(), ev.shipmentId(), ev.shipmentNumber(),
                    ev.orderId(), ev.deliveredAtUtc()));
        }
    }

    @RestController
    public static final class ConfirmShipmentDeliveryEndpoint {
        private final ConfirmShipmentDeliveryCommandHandler confirmDeliveryHandler;

        public ConfirmShipmentDeliveryEndpoint(ConfirmShipmentDeliveryCommandHandler confirmDeliveryHandler) {
            this.confirmDeliveryHandler = confirmDeliveryHandler;
        }

        @PostMapping("/api/shipments/{id}/deliver")
        @RequirePermission("shipments:manage")
        public ResponseEntity<Object> handle(@PathVariable UUID id) {
            return ApiResults.noContent(confirmDeliveryHandler.handle(new ConfirmShipmentDeliveryCommand(id)));
        }
    }
}
