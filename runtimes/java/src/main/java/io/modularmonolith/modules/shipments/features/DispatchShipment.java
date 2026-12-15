package io.modularmonolith.modules.shipments.features;

import io.modularmonolith.common.Clock;
import io.modularmonolith.common.ValidationSupport;
import io.modularmonolith.common.auth.RequirePermission;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.domain.ValidationDomainError;
import io.modularmonolith.common.eventbus.IEventBus;
import io.modularmonolith.common.outbox.IDomainEventHandler;
import io.modularmonolith.common.web.ApiResults;
import io.modularmonolith.modules.shipments.contracts.ShipmentDispatchedIntegrationEvent;
import io.modularmonolith.modules.shipments.database.ShipmentsDb;
import io.modularmonolith.modules.shipments.domain.shipments.ShipmentDispatchedDomainEvent;
import java.util.Locale;
import java.util.Optional;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

/** The DispatchShipment use case: its request types, handler, endpoint and event handlers. */
public final class DispatchShipment {
    private DispatchShipment() {
    }

    public static record DispatchShipmentCommand(
            UUID shipmentId,
            String carrier,
            String trackingCode) {
    }

    public static final class DispatchShipmentCommandHandler {
            private final Clock clock;
        private final ShipmentsDb uow;

        public DispatchShipmentCommandHandler(Clock clock, ShipmentsDb uow) {
            this.clock = clock;
            this.uow = uow;
        }
        public Result<Void> handle(DispatchShipmentCommand cmd) {
            Optional<ValidationDomainError> err = ValidationSupport.create()
                    .notEmptyUuid("ShipmentId", cmd.shipmentId())
                    .notBlank("Carrier", cmd.carrier()).maxLength("Carrier", cmd.carrier(), 80)
                    // Checked as stored: upper-casing can lengthen a string ("ß" becomes "SS").
                    .maxLength("TrackingCode",
                            cmd.trackingCode() == null ? null : cmd.trackingCode().toUpperCase(Locale.ROOT), 80)
                    .build();
            if (err.isPresent()) {
                return Result.failure(err.get());
            }
            return uow.change(cmd.shipmentId(), s -> s.dispatch(cmd.carrier(), cmd.trackingCode(), clock.utcNow()));
        }
    }

    public static final class ShipmentDispatchedDomainEventHandler implements IDomainEventHandler<ShipmentDispatchedDomainEvent> {
        private final IEventBus eventBus;

        public ShipmentDispatchedDomainEventHandler(IEventBus eventBus) {
            this.eventBus = eventBus;
        }

        @Override
        public Class<ShipmentDispatchedDomainEvent> eventType() {
            return ShipmentDispatchedDomainEvent.class;
        }

        @Override
        public void handle(ShipmentDispatchedDomainEvent ev) {
            eventBus.publish(new ShipmentDispatchedIntegrationEvent(
                    ev.id(), ev.occurredOnUtc(), ev.shipmentId(), ev.shipmentNumber(),
                    ev.orderId(), ev.carrier(), ev.trackingCode()));
        }
    }

    @RestController
    public static final class DispatchShipmentEndpoint {
        public record DispatchPayload(String carrier, String trackingCode) {
        }

        private final DispatchShipmentCommandHandler dispatchHandler;

        public DispatchShipmentEndpoint(DispatchShipmentCommandHandler dispatchHandler) {
            this.dispatchHandler = dispatchHandler;
        }

        @PostMapping("/api/shipments/{id}/dispatch")
        @RequirePermission("shipments:manage")
        public ResponseEntity<Object> dispatch(@PathVariable UUID id, @RequestBody DispatchPayload body) {
            return ApiResults.noContent(dispatchHandler.handle(
                    new DispatchShipmentCommand(id, body.carrier(), body.trackingCode())));
        }
    }
}
