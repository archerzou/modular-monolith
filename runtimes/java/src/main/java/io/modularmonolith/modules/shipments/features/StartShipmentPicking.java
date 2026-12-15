package io.modularmonolith.modules.shipments.features;

import io.modularmonolith.common.Clock;
import io.modularmonolith.common.ValidationSupport;
import io.modularmonolith.common.auth.RequirePermission;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.domain.ValidationDomainError;
import io.modularmonolith.common.eventbus.IEventBus;
import io.modularmonolith.common.outbox.IDomainEventHandler;
import io.modularmonolith.common.web.ApiResults;
import io.modularmonolith.modules.shipments.contracts.ShipmentFulfilmentStartedIntegrationEvent;
import io.modularmonolith.modules.shipments.database.ShipmentsDb;
import io.modularmonolith.modules.shipments.domain.shipments.ShipmentFulfilmentStartedDomainEvent;
import java.util.Optional;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;

/** The StartShipmentPicking use case: its request types, handler, endpoint and event handlers. */
public final class StartShipmentPicking {
    private StartShipmentPicking() {
    }

    public static record StartShipmentPickingCommand(UUID shipmentId) {
    }

    public static final class StartShipmentPickingCommandHandler {
            private final Clock clock;
        private final ShipmentsDb uow;

        public StartShipmentPickingCommandHandler(Clock clock, ShipmentsDb uow) {
            this.clock = clock;
            this.uow = uow;
        }
        public Result<Void> handle(StartShipmentPickingCommand cmd) {
            Optional<ValidationDomainError> err = ValidationSupport.create()
                    .notEmptyUuid("ShipmentId", cmd.shipmentId()).build();
            if (err.isPresent()) {
                return Result.failure(err.get());
            }
            return uow.change(cmd.shipmentId(), s -> s.startPicking(clock.utcNow()));
        }
    }

    public static final class ShipmentFulfilmentStartedDomainEventHandler
            implements IDomainEventHandler<ShipmentFulfilmentStartedDomainEvent> {
        private final IEventBus eventBus;

        public ShipmentFulfilmentStartedDomainEventHandler(IEventBus eventBus) {
            this.eventBus = eventBus;
        }

        @Override
        public Class<ShipmentFulfilmentStartedDomainEvent> eventType() {
            return ShipmentFulfilmentStartedDomainEvent.class;
        }

        @Override
        public void handle(ShipmentFulfilmentStartedDomainEvent ev) {
            eventBus.publish(new ShipmentFulfilmentStartedIntegrationEvent(
                    ev.id(), ev.occurredOnUtc(), ev.shipmentId(), ev.shipmentNumber(), ev.orderId()));
        }
    }

    @RestController
    public static final class StartShipmentPickingEndpoint {
        private final StartShipmentPickingCommandHandler startPickingHandler;

        public StartShipmentPickingEndpoint(StartShipmentPickingCommandHandler startPickingHandler) {
            this.startPickingHandler = startPickingHandler;
        }

        @PostMapping("/api/shipments/{id}/start-picking")
        @RequirePermission("shipments:manage")
        public ResponseEntity<Object> handle(@PathVariable UUID id) {
            return ApiResults.noContent(startPickingHandler.handle(new StartShipmentPickingCommand(id)));
        }
    }
}
